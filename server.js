'use strict';
// Web server for the poker table. Uses only what ships with Node.js.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Game } = require('./engine');

const PORT = Number(process.env.PORT || 3000);
// Only this computer can connect unless HOST is set (use 0.0.0.0 on a web host).
const HOST = process.env.HOST || '127.0.0.1';
const PAGE = fs.readFileSync(path.join(__dirname, 'index.html'));
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_ROOMS = 100;
const IDLE_MS = 6 * 3600 * 1000;

const rooms = new Map(); // code -> { game, tokens: Map(token -> playerId), streams: Map(playerId -> Set(res)), used }

function makeRoom(settings) {
  if (rooms.size >= MAX_ROOMS) throw new Error('Too many games are open. Try again later.');
  let code;
  do code = Array.from({ length: 6 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join(''); while (rooms.has(code));
  const room = { code, tokens: new Map(), streams: new Map(), used: Date.now() };
  room.game = new Game({ settings, onChange: () => broadcast(room) });
  rooms.set(code, room);
  return room;
}

function broadcast(room) {
  // Join several changes made in the same moment into one update.
  if (room.queued) return;
  room.queued = true;
  setImmediate(() => {
    room.queued = false;
    for (const [id, set] of room.streams) {
      if (!room.game.get(id)) { // removed by the host
        for (const res of set) res.end('event: removed\ndata: {}\n\n');
        room.streams.delete(id);
        continue;
      }
      const data = `data: ${JSON.stringify(room.game.view(id))}\n\n`;
      for (const res of set) res.write(data);
    }
  });
}

// Something that happens once, such as a throw. Nothing is stored.
function announce(room, event, data) {
  for (const set of room.streams.values()) for (const res of set) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function addPlayer(room, name) {
  const id = crypto.randomBytes(6).toString('hex');
  const token = crypto.randomBytes(24).toString('hex'); // secret: proves who owns the seat
  room.game.addPlayer(id, name);
  room.tokens.set(token, id);
  return { code: room.code, token };
}

function findSeat(code, token) {
  const room = rooms.get(String(code || '').toUpperCase());
  const id = room && room.tokens.get(String(token || ''));
  if (!id || !room.game.get(id)) return null;
  room.used = Date.now();
  return { room, id };
}

const attempts = new Map();
function limited(ip) {
  const n = (attempts.get(ip) || 0) + 1;
  attempts.set(ip, n);
  return n > 60;
}
setInterval(() => attempts.clear(), 60000).unref();
setInterval(() => {
  for (const [code, room] of rooms) {
    if (![...room.streams.values()].some(s => s.size) && Date.now() - room.used > IDLE_MS) {
      if (room.game.cancel) room.game.cancel();
      rooms.delete(code);
    }
  }
}, 600000).unref();
// Keeps connections alive through web-host proxies
setInterval(() => {
  for (const room of rooms.values()) for (const set of room.streams.values()) for (const res of set) res.write(': ping\n\n');
}, 15000).unref();

function handle(route, body, ip) {
  if (route === '/api/create' || route === '/api/join') {
    if (limited(ip)) throw new Error('Too many attempts. Wait a minute and try again.');
    if (route === '/api/create') {
      const room = makeRoom();
      try { return addPlayer(room, body.name); } catch (e) { rooms.delete(room.code); throw e; }
    }
    const room = rooms.get(String(body.code || '').trim().toUpperCase());
    if (!room) throw new Error('No game with that code. Check it with the host.');
    return addPlayer(room, body.name);
  }
  if (route === '/api/do') {
    const seat = findSeat(body.code, body.token);
    if (!seat) throw new Error('Your seat could not be found. Join the game again.');
    const { room, id } = seat, { game } = room;
    switch (body.op) {
      case 'act': game.act(id, body.type, body.amount, body.turn); break;
      case 'settings': game.configure(id, body.settings); break;
      case 'start': game.start(id); break;
      case 'pause': game.pause(id, body.on); break;
      case 'remove': game.removePlayer(id, body.player); break;
      case 'rebuy': game.rebuy(id, body.accept === true); break;
      case 'back': game.back(id); break;
      case 'throw': announce(room, 'throw', game.throwAt(id, body.to, body.kind, body.note)); break;
      case 'throws': game.setThrows(id, body.on === true); break;
      case 'again': game.again(id); break;
      case 'ping': break;
      default: throw new Error('Unknown request.');
    }
    return { ok: true };
  }
  return null;
}

function openStream(req, res, url) {
  const seat = findSeat(url.searchParams.get('code'), url.searchParams.get('token'));
  if (!seat) { res.writeHead(204); return res.end(); } // 204 tells the browser to stop retrying
  const { room, id } = seat;
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
  if (!room.streams.has(id)) room.streams.set(id, new Set());
  const set = room.streams.get(id);
  set.add(res);
  room.game.setConnected(id, true);
  res.write(`retry: 1500\ndata: ${JSON.stringify(room.game.view(id))}\n\n`);
  req.on('close', () => {
    set.delete(res);
    if (!set.size) room.game.setConnected(id, false);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  const json = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };

  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'",
    });
    return res.end(PAGE);
  }
  if (req.method === 'GET' && url.pathname === '/events') return openStream(req, res, url);
  if (req.method === 'GET' && url.pathname === '/health') return json(200, { ok: true });
  if (req.method === 'POST') {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', c => { raw += c; if (raw.length > 20000) req.destroy(); });
    req.on('end', () => {
      try {
        const body = JSON.parse(raw || '{}');
        if (!body || typeof body !== 'object') throw new Error('Bad request.');
        const out = handle(url.pathname, body, req.socket.remoteAddress);
        return out ? json(200, out) : json(404, { error: 'Not found' });
      } catch (e) {
        return json(400, { error: e instanceof SyntaxError ? 'Bad request.' : e.message });
      }
    });
    return;
  }
  json(404, { error: 'Not found' });
});

server.listen(PORT, HOST, () => console.log(`Poker table ready at http://localhost:${PORT}`));
