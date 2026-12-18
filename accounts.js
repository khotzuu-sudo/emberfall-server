// Account API: sign up, log in, log out, and cloud saves for heroes.
'use strict';
const crypto = require('crypto');
const store = require('./store');

const NAME_RE = /^[A-Za-z0-9_]{3,16}$/;
const SRV_RE = /^[a-z]{1,16}$/;
const MAX_BODY = 100 * 1024;
const attempts = new Map(); // ip -> [timestamps] for log-in and sign-up

let ready = !store ? (console.log('Accounts off: set DATABASE_URL to turn them on'), null)
  : store.init().then(() => console.log('Accounts ready (' + store.kind + ')'))
    .catch(e => { console.error('Account storage failed to start:', e.message); ready = null; });

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
function hashPass(pass) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(pass, salt, 32, { N: 16384, r: 8, p: 1 });
  return 's1$' + salt.toString('hex') + '$' + h.toString('hex');
}
function checkPass(pass, stored) {
  const [v, salt, hex] = String(stored).split('$'); if (v !== 's1') return false;
  const h = crypto.scryptSync(pass, Buffer.from(salt, 'hex'), 32, { N: 16384, r: 8, p: 1 });
  const want = Buffer.from(hex, 'hex'); return want.length === h.length && crypto.timingSafeEqual(h, want);
}
const DUMMY = hashPass('not-a-real-password');

function limited(ip) {
  const now = Date.now(), a = (attempts.get(ip) || []).filter(t => now - t < 10 * 60 * 1000);
  a.push(now); attempts.set(ip, a);
  if (attempts.size > 5000) for (const [k, v] of attempts) if (now - v[v.length - 1] > 600000) attempts.delete(k);
  return a.length > 20;
}
function reply(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((ok, bad) => {
    let n = 0; const parts = [];
    req.on('data', c => { n += c.length; if (n > MAX_BODY) { bad(new Error('too big')); req.destroy(); } else parts.push(c); });
    req.on('end', () => { try { ok(parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {}); } catch (e) { bad(e); } });
    req.on('error', bad);
  });
}
async function newSession(user) {
  const token = crypto.randomBytes(32).toString('hex');
  await store.addSession(sha(token), user.id);
  return token;
}
async function authed(req) {
  const m = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization || '');
  return m ? store.userBySession(sha(m[1])) : null;
}
function validSave(d) { return d && typeof d === 'object' && !Array.isArray(d) && d.v === 1 && typeof d.name === 'string'; }

module.exports = async function handle(req, res, pathname) {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-headers', 'content-type, authorization');
  res.setHeader('access-control-allow-methods', 'GET, POST, PUT, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (!ready) return reply(res, 503, { error: 'Accounts are not available on this server yet. Play as guest for now.' });
  try {
    await ready;
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

    if (req.method === 'POST' && (pathname === '/api/register' || pathname === '/api/login')) {
      if (limited(ip)) return reply(res, 429, { error: 'Too many tries. Wait a few minutes.' });
      const b = await readBody(req), name = String(b.name || '').trim(), pass = String(b.pass || '');
      if (pathname === '/api/register') {
        if (!NAME_RE.test(name)) return reply(res, 400, { error: 'Account names are 3–16 letters, numbers or _.' });
        if (pass.length < 6 || pass.length > 72) return reply(res, 400, { error: 'Passwords need 6–72 characters.' });
        const u = await store.createUser(name, hashPass(pass));
        if (!u) return reply(res, 409, { error: 'That account name is taken.' });
        return reply(res, 200, { name: u.name, token: await newSession(u), saves: {} });
      }
      const u = NAME_RE.test(name) ? await store.userByName(name) : null;
      const ok = checkPass(pass, u ? u.hash : DUMMY) && !!u;
      if (!ok) return reply(res, 401, { error: 'Wrong account name or password.' });
      return reply(res, 200, { name: u.name, token: await newSession(u), saves: await store.saves(u.id) });
    }

    const user = await authed(req);
    if (!user) return reply(res, 401, { error: 'Please log in again.' });
    if (req.method === 'GET' && pathname === '/api/me') return reply(res, 200, { name: user.name, saves: await store.saves(user.id) });
    if (req.method === 'POST' && pathname === '/api/logout') {
      await store.dropSession(sha(req.headers.authorization.slice(7))); return reply(res, 200, { ok: true });
    }
    const m = /^\/api\/save\/([a-z]{1,16})$/.exec(pathname);
    if (m && SRV_RE.test(m[1])) {
      if (req.method === 'PUT') {
        const b = await readBody(req);
        if (!validSave(b.data)) return reply(res, 400, { error: 'Bad hero data.' });
        await store.putSave(user.id, m[1], b.data); return reply(res, 200, { ok: true });
      }
      if (req.method === 'DELETE') { await store.delSave(user.id, m[1]); return reply(res, 200, { ok: true }); }
    }
    return reply(res, 404, { error: 'Not found' });
  } catch (e) {
    if (!res.headersSent) reply(res, e.message === 'too big' ? 413 : 400, { error: 'Bad request.' });
  }
};
