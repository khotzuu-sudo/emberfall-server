// Account storage. Uses Postgres (Neon) when DATABASE_URL is set,
// otherwise an in-memory store for local testing (lost on restart).
'use strict';

function memStore() {
  const users = new Map(), sessions = new Map(), saves = new Map(); let nextId = 1;
  return {
    kind: 'memory',
    async init() {},
    async createUser(name, hash) {
      const l = name.toLowerCase(); if ([...users.values()].some(u => u.lname === l)) return null;
      const u = { id: nextId++, name, lname: l, hash }; users.set(u.id, u); return u;
    },
    async userByName(name) { const l = name.toLowerCase(); return [...users.values()].find(u => u.lname === l) || null; },
    async addSession(th, uid) { sessions.set(th, { uid, created: Date.now() }); },
    async dropSession(th) { sessions.delete(th); },
    async userBySession(th) { const s = sessions.get(th); return s ? users.get(s.uid) || null : null; },
    async saves(uid) { const o = {}; for (const [k, v] of saves) { const [u, srv] = k.split('|'); if (+u === uid) o[srv] = v; } return o; },
    async putSave(uid, srv, data) { saves.set(uid + '|' + srv, data); },
    async delSave(uid, srv) { saves.delete(uid + '|' + srv); },
  };
}

function pgStore(url) {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: url, ssl: { rejectUnauthorized: false }, max: 5, idleTimeoutMillis: 30000 });
  const q = (sql, args) => pool.query(sql, args);
  return {
    kind: 'postgres',
    async init() {
      await q(`CREATE TABLE IF NOT EXISTS ef_users(id SERIAL PRIMARY KEY, name TEXT NOT NULL, lname TEXT UNIQUE NOT NULL, hash TEXT NOT NULL, created TIMESTAMPTZ NOT NULL DEFAULT now())`);
      await q(`CREATE TABLE IF NOT EXISTS ef_sessions(token_hash TEXT PRIMARY KEY, user_id INT NOT NULL REFERENCES ef_users(id) ON DELETE CASCADE, created TIMESTAMPTZ NOT NULL DEFAULT now())`);
      await q(`CREATE TABLE IF NOT EXISTS ef_saves(user_id INT NOT NULL REFERENCES ef_users(id) ON DELETE CASCADE, srv TEXT NOT NULL, data JSONB NOT NULL, updated TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY(user_id, srv))`);
    },
    async createUser(name, hash) {
      const r = await q(`INSERT INTO ef_users(name, lname, hash) VALUES($1, $2, $3) ON CONFLICT (lname) DO NOTHING RETURNING id, name, hash`, [name, name.toLowerCase(), hash]);
      return r.rows[0] || null;
    },
    async userByName(name) { const r = await q(`SELECT id, name, hash FROM ef_users WHERE lname = $1`, [name.toLowerCase()]); return r.rows[0] || null; },
    async addSession(th, uid) { await q(`INSERT INTO ef_sessions(token_hash, user_id) VALUES($1, $2)`, [th, uid]); },
    async dropSession(th) { await q(`DELETE FROM ef_sessions WHERE token_hash = $1`, [th]); },
    async userBySession(th) {
      const r = await q(`SELECT u.id, u.name FROM ef_sessions s JOIN ef_users u ON u.id = s.user_id WHERE s.token_hash = $1 AND s.created > now() - interval '180 days'`, [th]);
      return r.rows[0] || null;
    },
    async saves(uid) { const r = await q(`SELECT srv, data FROM ef_saves WHERE user_id = $1`, [uid]); const o = {}; for (const x of r.rows) o[x.srv] = x.data; return o; },
    async putSave(uid, srv, data) { await q(`INSERT INTO ef_saves(user_id, srv, data, updated) VALUES($1, $2, $3, now()) ON CONFLICT (user_id, srv) DO UPDATE SET data = EXCLUDED.data, updated = now()`, [uid, srv, data]); },
    async delSave(uid, srv) { await q(`DELETE FROM ef_saves WHERE user_id = $1 AND srv = $2`, [uid, srv]); },
  };
}

// On Render (RENDER is set) a database is required: memory accounts would vanish when the server sleeps.
module.exports = process.env.DATABASE_URL ? pgStore(process.env.DATABASE_URL) : process.env.RENDER ? null : memStore();
