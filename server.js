// Emberfall Online game server.
// Relays each player's presence (position, look, chat, party invites) to everyone
// in the same game server ("room"), and serves the web version of the game.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const accounts = require('./accounts');

const PORT = process.env.PORT || 8080;
const PUBLIC = path.join(__dirname, 'public');
const ROOM_RE = /^srv-[a-z]{1,16}$/;
const MAX_MSG = 4096;          // bytes per message
const MAX_RATE = 40;           // messages per second per player
const MAX_PLAYERS = 500;
const FLUSH_MS = 100;          // how often peer lists are sent out

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.png': 'image/png', '.json': 'application/json', '.ico': 'image/x-icon' };

const httpServer = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname.startsWith('/api/')) return accounts(req, res, u.pathname);
  if (u.pathname === '/health') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('ok ' + clients.size); }
  if (u.pathname !== '/' && u.pathname !== '/index.html') { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found'); }
  const file = fs.existsSync(path.join(PUBLIC, 'index.html')) ? path.join(PUBLIC, 'index.html') : path.join(__dirname, 'index.html');
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server: httpServer, path: '/ws', maxPayload: MAX_MSG });
const clients = new Map();      // id -> client
const rooms = new Map();        // room name -> Set of client ids ('' = lobby, everyone)
const dirty = new Set();        // rooms whose peer list changed

function roomSet(name) { let s = rooms.get(name); if (!s) { s = new Set(); rooms.set(name, s); } return s; }
function send(c, o) { if (c.ws.readyState === 1) c.ws.send(JSON.stringify(o)); }
function cleanPresence(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const j = JSON.stringify(p);
  return j.length > 3500 ? null : JSON.parse(j);
}

wss.on('connection', ws => {
  if (clients.size >= MAX_PLAYERS) { ws.close(1013, 'Server full'); return; }
  const id = crypto.randomBytes(6).toString('hex');
  const c = { id, ws, lobby: null, rooms: new Map(), alive: true, tokens: MAX_RATE, last: Date.now() };
  clients.set(id, c);
  roomSet('').add(id); dirty.add('');
  send(c, { t: 'hello', id });

  ws.on('pong', () => { c.alive = true; });
  ws.on('message', raw => {
    const now = Date.now();
    c.tokens = Math.min(MAX_RATE, c.tokens + (now - c.last) * MAX_RATE / 1000); c.last = now;
    if (c.tokens < 1) return; c.tokens--;
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'lobby') { c.lobby = cleanPresence(m.p); dirty.add(''); }
    else if (m.t === 'join' && typeof m.room === 'string' && ROOM_RE.test(m.room)) {
      if (!c.rooms.has(m.room) && c.rooms.size >= 2) return;
      c.rooms.set(m.room, cleanPresence(m.p)); roomSet(m.room).add(id); dirty.add(m.room);
    }
    else if (m.t === 'pres' && c.rooms.has(m.room)) { c.rooms.set(m.room, cleanPresence(m.p)); dirty.add(m.room); }
    else if (m.t === 'leave' && c.rooms.has(m.room)) { c.rooms.delete(m.room); roomSet(m.room).delete(id); dirty.add(m.room); }
  });
  ws.on('close', () => {
    clients.delete(id); roomSet('').delete(id); dirty.add('');
    for (const r of c.rooms.keys()) { roomSet(r).delete(id); dirty.add(r); }
  });
});

setInterval(() => {
  for (const name of dirty) {
    const ids = rooms.get(name); if (!ids) continue;
    const peers = [];
    for (const id of ids) { const c = clients.get(id); if (c) peers.push({ id, p: name === '' ? c.lobby : c.rooms.get(name) }); }
    const msg = JSON.stringify({ t: 'peers', room: name, peers });
    for (const id of ids) { const c = clients.get(id); if (c && c.ws.readyState === 1) c.ws.send(msg); }
    if (!ids.size && name !== '') rooms.delete(name);
  }
  dirty.clear();
}, FLUSH_MS);

setInterval(() => {
  for (const c of clients.values()) { if (!c.alive) { c.ws.terminate(); continue; } c.alive = false; c.ws.ping(); }
}, 25000);

httpServer.listen(PORT, () => console.log('Emberfall server listening on port ' + PORT));
