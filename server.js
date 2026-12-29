// lp-p2p : sert le site statique et met les navigateurs en relation (signalisation WebRTC).
// Le serveur ne voit jamais les fichiers, seulement les infos de connexion (SDP / ICE).
//
// Un partage ("room") = un expéditeur (host) + des destinataires (guests).
// Son code est une suite de trois mots, dans la langue de l'expéditeur.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || undefined; // ex. 127.0.0.1 derrière un proxy ; sans valeur : toutes les interfaces
const TRUST_PROXY = process.env.TRUST_PROXY === '1'; // derrière un proxy : lire X-Forwarded-For
const PUB = path.join(__dirname, 'public');
const GRACE = 10 * 60 * 1000;      // délai laissé à un expéditeur déconnecté pour revenir
const MAX_GUESTS = 20;             // destinataires simultanés par partage
const MAX_HOSTED = 10;             // partages ouverts par adresse IP
const MAX_FAILS = 20;              // codes inexistants essayés par adresse IP...
const FAIL_WINDOW = 10 * 60 * 1000; // ...sur cette durée, avant blocage
const SECRET = crypto.randomBytes(32);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
};
const CSP = "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data: blob:; frame-src 'self'; object-src 'none'; base-uri 'none'";

// ---------- Mots ----------
const strip = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const norm = (s) => strip(String(s)).split(/[^a-z]+/).filter(Boolean).join('-').slice(0, 80);
const LISTS = {};
for (const [lang, file] of Object.entries({ fr: 'french', en: 'english', es: 'spanish', it: 'italian', pt: 'portuguese' })) {
  LISTS[lang] = [...new Set(require(`bip39/src/wordlists/${file}.json`).map(strip))];
}
function newCode(lang) {
  const list = LISTS[lang] || LISTS.en;
  for (;;) {
    const code = [0, 0, 0].map(() => list[crypto.randomInt(list.length)]).join('-');
    if (!rooms.has(code)) return code;
  }
}
// Jeton qui prouve qu'on est bien l'expéditeur d'un code (pour reprendre son partage après une coupure).
const tokenFor = (code) => crypto.createHmac('sha256', SECRET).update(code).digest('hex');
const sameToken = (a, b) => typeof a === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

// ---------- Site statique ----------
const server = http.createServer((req, res) => {
  let p;
  try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400); return res.end(); }
  if (p === '/') p = '/index.html';
  const f = path.join(PUB, path.normalize(p));
  if (!f.startsWith(PUB + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(f, (err, data) => {
    if (err) { res.writeHead(404); return res.end('404'); }
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream',
      'Cache-Control': path.extname(f) === '.woff2' ? 'public, max-age=31536000, immutable' : 'no-cache',
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    res.end(data);
  });
});

// ---------- Limites par adresse IP ----------
const fails = new Map();  // ip -> { n, until }
const hosted = new Map(); // ip -> nombre de partages ouverts
const ipOf = (req) => (TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '?';
function blocked(ip) {
  const f = fails.get(ip);
  if (f && f.until < Date.now()) { fails.delete(ip); return false; }
  return !!f && f.n >= MAX_FAILS;
}
function fail(ip) {
  const f = fails.get(ip);
  if (!f || f.until < Date.now()) fails.set(ip, { n: 1, until: Date.now() + FAIL_WINDOW });
  else f.n++;
}

// ---------- Signalisation ----------
const rooms = new Map(); // code -> { code, ip, host, guests: Map(id -> ws), nextId, timer }
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });
const send = (ws, m) => ws && ws.readyState === 1 && ws.send(JSON.stringify(m));

function destroy(room) {
  if (rooms.get(room.code) !== room) return;
  rooms.delete(room.code);
  clearTimeout(room.timer);
  const n = (hosted.get(room.ip) || 1) - 1;
  if (n > 0) hosted.set(room.ip, n); else hosted.delete(room.ip);
  for (const g of room.guests.values()) { send(g, { type: 'closed' }); g.room = null; g.close(); }
  if (room.host) { room.host.room = null; room.host.close(); }
}

wss.on('connection', (ws, req) => {
  const ip = ipOf(req);
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;

    switch (m.type) {
      case 'host': {
        if (ws.role) return;
        let code = typeof m.code === 'string' ? norm(m.code) : '';
        let room;
        if (code && sameToken(m.token, tokenFor(code))) {
          // L'expéditeur revient après une coupure : il reprend son partage.
          room = rooms.get(code);
        } else {
          if ((hosted.get(ip) || 0) >= MAX_HOSTED) { send(ws, { type: 'slow' }); return ws.close(); }
          code = newCode(String(m.lang || '').slice(0, 2).toLowerCase());
        }
        if (!room) {
          room = { code, ip, host: null, guests: new Map(), nextId: 1, timer: null };
          rooms.set(code, room);
          hosted.set(ip, (hosted.get(ip) || 0) + 1);
        }
        if (room.host && room.host !== ws) { room.host.room = null; room.host.close(); }
        clearTimeout(room.timer);
        room.host = ws;
        ws.role = 'host';
        ws.room = room;
        send(ws, { type: 'hosted', code, token: tokenFor(code) });
        for (const id of room.guests.keys()) send(ws, { type: 'peer', id });
        return;
      }

      case 'join': {
        if (ws.role) return;
        if (blocked(ip)) { send(ws, { type: 'slow' }); return ws.close(); }
        const room = rooms.get(norm(m.code));
        if (!room || room.guests.size >= MAX_GUESTS) {
          if (!room) fail(ip);
          send(ws, { type: 'nope' });
          return ws.close();
        }
        const id = String(room.nextId++);
        room.guests.set(id, ws);
        ws.role = 'guest';
        ws.room = room;
        ws.id = id;
        send(ws, { type: 'joined' });
        if (room.host) send(room.host, { type: 'peer', id });
        else send(ws, { type: 'wait' });
        return;
      }

      case 'signal': {
        const room = ws.room;
        if (!room) return;
        if (ws.role === 'host') send(room.guests.get(String(m.to)), { type: 'signal', data: m.data });
        else if (ws.role === 'guest') send(room.host, { type: 'signal', from: ws.id, data: m.data });
        return;
      }

      case 'close':
        if (ws.role === 'host' && ws.room) destroy(ws.room);
        return;
    }
  });

  ws.on('close', () => {
    const room = ws.room;
    if (!room) return;
    if (ws.role === 'host') {
      if (room.host !== ws) return;
      room.host = null;
      room.timer = setTimeout(() => destroy(room), GRACE);
    } else if (room.guests.get(ws.id) === ws) {
      room.guests.delete(ws.id);
      send(room.host, { type: 'peer-left', id: ws.id });
    }
  });
});

// Garde les connexions WebSocket en vie derrière les proxys, et nettoie les compteurs.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
  for (const [ip, f] of fails) if (f.until < Date.now()) fails.delete(ip);
}, 30000);

server.listen(PORT, HOST, () => console.log(`lp-p2p sur http://${HOST || 'localhost'}:${PORT}`));
