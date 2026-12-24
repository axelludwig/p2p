// lp-p2p : transfert de fichiers en pair-à-pair (WebRTC DataChannel).
//
// Expéditeur ("host") : dépose des fichiers, reçoit un code en trois mots, garde l'onglet ouvert.
// Destinataire ("guest") : ouvre le lien, choisit où enregistrer, reçoit tous les fichiers.
//
// Protocole sur le canal (une connexion par destinataire) :
//   host  -> guest : {t:'list', files:[{name,size}]}
//   guest -> host  : {t:'get', sid, i, offset, len}   demande une tranche du fichier i
//   host  -> guest : les octets de la tranche, en morceaux binaires
//   guest -> host  : {t:'done', sid}
// Le destinataire tire les données tranche par tranche : c'est ce qui permet de reprendre
// après une coupure (il redemande à partir du dernier octet écrit) et de ne pas saturer la mémoire.
'use strict';

const $ = (s) => document.querySelector(s);
const CHUNK = 64 * 1024;           // taille d'un message binaire
const BLOCK = 1024 * 1024;         // lecture disque côté expéditeur
const HIGH = 8 * 1024 * 1024;      // au-delà, l'expéditeur attend que le tampon réseau se vide
const LOW = 1024 * 1024;
const WINDOW = 32 * 1024 * 1024;   // taille d'une tranche demandée par le destinataire
const STALL = 20000;               // sans données pendant ce délai, on relance la connexion
const ICE = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];

// ---------- Langue ----------
const lang = (navigator.language || 'fr').slice(0, 2).toLowerCase();
const T = {
  fr: { stop: 'Arrêter', got: 'Reçu', retry: 'Reconnexion…', closed: 'Fermé', fail: 'Connexion impossible', slow: "Trop d'essais", offline: 'Hors ligne', file: ['fichier', 'fichiers'], units: ['o', 'Ko', 'Mo', 'Go', 'To'], of: 'sur', receive: 'recevoir', mem: 'Mémoire limitée : préfère Chrome ou Edge', disk: "Erreur d'écriture", read: 'Fichier illisible' },
  en: { stop: 'Stop', got: 'Received', retry: 'Reconnecting…', closed: 'Closed', fail: "Can't connect", slow: 'Too many attempts', offline: 'Offline', file: ['file', 'files'], units: ['B', 'KB', 'MB', 'GB', 'TB'], of: 'of', receive: 'receive', mem: 'Limited memory: prefer Chrome or Edge', disk: 'Write error', read: 'Unreadable file' },
};
const t = T[lang] || T.en;
document.documentElement.lang = T[lang] ? lang : 'en';

function fmt(n) {
  let i = 0;
  while (n >= 1024 && i < t.units.length - 1) { n /= 1024; i++; }
  return new Intl.NumberFormat(lang, { maximumFractionDigits: i ? 1 : 0 }).format(n) + ' ' + t.units[i];
}
const count = (n) => `${n} ${t.file[n > 1 ? 1 : 0]}`;
const pad = (n) => String(n).padStart(2, '0');
const norm = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^a-z]+/).filter(Boolean).join('-');

// ---------- Interface ----------
const NUM = { pick: '01', share: '02', wait: '03', receive: '03', transfer: '04', done: '05', closed: '00' };
function show(id) {
  for (const s of document.querySelectorAll('section')) s.hidden = s.id !== id;
  $('#num').textContent = NUM[id];
}
function status(text = '', err = false) {
  $('#status').textContent = text;
  $('#status').classList.toggle('err', err);
}
function line(a, b) {
  const el = document.createElement('div');
  el.className = 'line';
  el.append(Object.assign(document.createElement('span'), { textContent: a }), Object.assign(document.createElement('span'), { textContent: b }));
  return el;
}
$('#stop').textContent = t.stop;
$('#accept').dataset.label = t.receive;
$('#accept').setAttribute('aria-label', t.receive);
$('#closed-t').textContent = t.closed;

$('#theme').onclick = () => {
  const next = document.documentElement.dataset.theme === 'amber' ? 'swiss' : 'amber';
  document.documentElement.dataset.theme = next;
  localStorage.setItem('theme', next);
};

let wake = null;
async function keepAwake(on) {
  try {
    if (on && !wake && navigator.wakeLock) wake = await navigator.wakeLock.request('screen');
    if (!on && wake) { await wake.release(); wake = null; }
  } catch { /* sans importance */ }
}
const wsUrl = () => (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host;

// =====================================================================
// Expéditeur
// =====================================================================
const host = { active: false, files: [], starts: [], total: 0, code: null, token: null, ws: null, peers: new Map(), rows: new Map() };

function startHost(fileList) {
  const seen = new Set();
  host.files = [...fileList].map((file) => {
    // deux fichiers du même nom : on renomme le second "nom (2).ext"
    let name = file.name, n = 1;
    while (seen.has(name.toLowerCase())) {
      n++;
      const dot = file.name.lastIndexOf('.');
      name = dot > 0 ? `${file.name.slice(0, dot)} (${n})${file.name.slice(dot)}` : `${file.name} (${n})`;
    }
    seen.add(name.toLowerCase());
    return { file, name, size: file.size };
  });
  if (!host.files.length) return;
  host.starts = [];
  host.total = 0;
  for (const f of host.files) { host.starts.push(host.total); host.total += f.size; }
  host.active = true;
  $('#words').replaceChildren();
  $('#link').textContent = '';
  $('#s-count').textContent = count(host.files.length);
  $('#s-size').textContent = fmt(host.total);
  show('share');
  status();
  hostConnect();
}

function hostConnect() {
  if (!host.active) return;
  const ws = (host.ws = new WebSocket(wsUrl()));
  ws.onopen = () => ws.send(JSON.stringify({ type: 'host', lang, code: host.code, token: host.token }));
  ws.onmessage = (e) => hostSignal(JSON.parse(e.data));
  ws.onclose = () => {
    if (!host.active || host.ws !== ws) return;
    status(host.code ? t.retry : t.offline, !host.code);
    setTimeout(hostConnect, 2000);
  };
}
const hsend = (m) => host.ws && host.ws.readyState === 1 && host.ws.send(JSON.stringify(m));

function hostSignal(m) {
  if (m.type === 'hosted') {
    host.code = m.code;
    host.token = m.token;
    $('#words').replaceChildren(...m.code.split('-').map((w) => Object.assign(document.createElement('span'), { textContent: w })));
    $('#link').textContent = `${location.host}/#${m.code}`;
    status();
  } else if (m.type === 'peer') {
    hostPeer(m.id);
  } else if (m.type === 'signal') {
    const p = host.peers.get(m.from);
    const d = m.data || {};
    if (d.retry) return hostPeer(m.from); // le destinataire a perdu la connexion : on en refait une
    if (!p) return;
    p.chain = p.chain.then(() => (d.sdp ? p.pc.setRemoteDescription(d.sdp) : d.ice ? p.pc.addIceCandidate(d.ice) : null)).catch(() => {});
  } else if (m.type === 'slow') {
    host.active = false;
    show('pick');
    status(t.slow, true);
  }
}

function hostPeer(id) {
  const old = host.peers.get(id);
  if (old) old.pc.close();
  const pc = new RTCPeerConnection({ iceServers: ICE });
  const dc = pc.createDataChannel('files');
  const p = { pc, dc, chain: Promise.resolve(), row: null };
  host.peers.set(id, p);
  const drop = () => {
    if (host.peers.get(id) === p) host.peers.delete(id);
    pc.close();
    if (p.row) { p.row.live = p.row.conn !== p ? p.row.live : false; renderRow(p.row); }
  };
  pc.onicecandidate = (e) => { if (e.candidate) hsend({ type: 'signal', to: id, data: { ice: e.candidate } }); };
  pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') drop(); };
  // une offre restée sans réponse (destinataire parti entre-temps) ne doit pas traîner
  setTimeout(() => { if (dc.readyState === 'connecting') drop(); }, 30000);

  dc.binaryType = 'arraybuffer';
  dc.bufferedAmountLowThreshold = LOW;
  dc.onopen = () => dc.send(JSON.stringify({ t: 'list', files: host.files.map((f) => ({ name: f.name, size: f.size })) }));
  dc.onmessage = (e) => { if (typeof e.data === 'string') hostCtrl(p, JSON.parse(e.data)); };
  dc.onclose = drop;
  p.chain = p.chain.then(async () => {
    await pc.setLocalDescription();
    hsend({ type: 'signal', to: id, data: { sdp: pc.localDescription } });
  }).catch(() => {});
}

function rowFor(sid) {
  let row = host.rows.get(sid);
  if (!row) {
    const el = document.createElement('div');
    el.className = 'line peer';
    const n = Object.assign(document.createElement('span'), { textContent: pad(host.rows.size + 1) });
    const mini = Object.assign(document.createElement('span'), { className: 'mini' });
    const fill = mini.appendChild(document.createElement('i'));
    const val = document.createElement('span');
    el.append(n, mini, val);
    $('#peers').append(el);
    row = { el, fill, val, sent: 0, done: false, live: true, conn: null };
    host.rows.set(sid, row);
  }
  return row;
}
function renderRow(row) {
  const ratio = row.done ? 1 : host.total ? Math.min(row.sent / host.total, 1) : 1;
  row.fill.style.width = ratio * 100 + '%';
  row.val.textContent = row.done ? t.got : !row.live ? '…' : Math.floor(ratio * 100) + ' %';
  keepAwake([...host.rows.values()].some((r) => r.live && !r.done));
}

function hostCtrl(p, m) {
  if (typeof m.sid !== 'string' || m.sid.length > 64) return;
  const row = (p.row = rowFor(m.sid));
  row.conn = p;
  if (m.t === 'done') {
    row.done = true;
    renderRow(row);
  } else if (m.t === 'get') {
    const f = host.files[m.i];
    if (!f || !Number.isSafeInteger(m.offset) || !Number.isSafeInteger(m.len) || m.offset < 0 || m.len <= 0 || m.offset > f.size) return;
    row.live = true;
    row.done = false;
    serve(p, row, m.i, m.offset, Math.min(f.size, m.offset + Math.min(m.len, WINDOW)));
  }
}

async function serve(p, row, i, off, end) {
  const f = host.files[i];
  const dc = p.dc;
  try {
    while (off < end) {
      const block = await f.file.slice(off, Math.min(off + BLOCK, end)).arrayBuffer();
      for (let j = 0; j < block.byteLength; j += CHUNK) {
        if (dc.readyState !== 'open') return;
        if (dc.bufferedAmount > HIGH) {
          await new Promise((r) => {
            dc.addEventListener('bufferedamountlow', r, { once: true });
            dc.addEventListener('close', r, { once: true });
          });
          if (dc.readyState !== 'open') return;
        }
        dc.send(block.slice(j, j + CHUNK));
      }
      off += block.byteLength;
      row.sent = host.starts[i] + off;
      renderRow(row);
    }
  } catch {
    status(`${t.read} : ${f.name}`, true); // fichier déplacé ou modifié depuis le dépôt
  }
}

function stopHost() {
  host.active = false;
  hsend({ type: 'close' });
  if (host.ws) host.ws.close();
  for (const p of host.peers.values()) p.pc.close();
  host.peers.clear();
  for (const row of host.rows.values()) row.el.remove();
  host.rows.clear();
  host.code = host.token = null;
  host.files = [];
  $('#file').value = '';
  keepAwake(false);
  show('pick');
  status();
}

// =====================================================================
// Destinataire
// =====================================================================
const guest = {
  code: null, sid: Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join(''),
  ws: null, pc: null, dc: null, chain: Promise.resolve(),
  files: null, total: 0, accepted: false, finished: false, closed: false, everOpen: false,
  sink: null, i: 0, off: 0, winEnd: 0, reqDc: null, received: 0, pending: Promise.resolve(),
  lastRx: 0, retrying: false, tries: 0,
};

function startGuest(code) {
  guest.code = code;
  show('wait');
  guestConnect();
  setInterval(watchdog, 5000);
}

function guestConnect() {
  if (guest.finished || guest.closed) return;
  const ws = (guest.ws = new WebSocket(wsUrl()));
  ws.onopen = () => ws.send(JSON.stringify({ type: 'join', code: guest.code }));
  ws.onmessage = (e) => guestSignal(JSON.parse(e.data));
  ws.onclose = () => {
    if (guest.ws !== ws || guest.finished || guest.closed) return;
    setTimeout(guestConnect, 2000);
  };
}
const gsend = (m) => guest.ws && guest.ws.readyState === 1 && guest.ws.send(JSON.stringify(m));
const dsend = (m) => guest.dc && guest.dc.readyState === 'open' && guest.dc.send(JSON.stringify(m));

function guestClosed(reason) {
  if (guest.finished) return;
  guest.closed = true;
  if (guest.pc) guest.pc.close();
  keepAwake(false);
  show('closed');
  status(reason || '', !!reason);
}

function guestSignal(m) {
  if (m.type === 'nope' || m.type === 'closed') return guestClosed();
  if (m.type === 'slow') return guestClosed(t.slow);
  if (m.type !== 'signal') return;
  const d = m.data || {};
  if (d.sdp) {
    // Une connexion qui marche n'est pas remplacée (cas d'une simple reconnexion au serveur).
    if (guest.dc && guest.dc.readyState === 'open') return;
    guestPeer();
    const pc = guest.pc;
    guest.chain = guest.chain.then(async () => {
      await pc.setRemoteDescription(d.sdp);
      await pc.setLocalDescription();
      gsend({ type: 'signal', data: { sdp: pc.localDescription } });
    }).catch(() => {});
  } else if (d.ice && guest.pc) {
    const pc = guest.pc;
    guest.chain = guest.chain.then(() => pc.addIceCandidate(d.ice)).catch(() => {});
  }
}

function guestPeer() {
  if (guest.pc) guest.pc.close();
  const pc = (guest.pc = new RTCPeerConnection({ iceServers: ICE }));
  guest.dc = null;
  pc.onicecandidate = (e) => { if (e.candidate) gsend({ type: 'signal', data: { ice: e.candidate } }); };
  pc.onconnectionstatechange = () => { if (pc === guest.pc && pc.connectionState === 'failed') lost(); };
  pc.ondatachannel = (e) => {
    const dc = (guest.dc = e.channel);
    dc.binaryType = 'arraybuffer';
    dc.onmessage = (ev) => {
      if (typeof ev.data === 'string') guestCtrl(JSON.parse(ev.data));
      else onChunk(ev.data, dc);
    };
    dc.onclose = () => { if (dc === guest.dc) lost(); };
  };
}

// Connexion perdue : on redemande une offre à l'expéditeur jusqu'à ce que ça reparte.
function lost() {
  if (guest.finished || guest.closed || guest.retrying) return;
  guest.retrying = true;
  $('#transfer').classList.add('stalled');
  status(t.retry);
  setTimeout(retryTick, 1500);
}
function retryTick() {
  if (guest.finished || guest.closed) return;
  if (guest.dc && guest.dc.readyState === 'open') { guest.retrying = false; return; }
  guest.tries++;
  if (!guest.everOpen && guest.tries >= 3) status(t.fail, true); // jamais réussi : réseau trop restrictif
  gsend({ type: 'signal', data: { retry: true } });
  setTimeout(retryTick, 8000);
}
function watchdog() {
  if (!guest.accepted || guest.finished || guest.closed || guest.retrying) return;
  const dc = guest.dc;
  if (dc && dc.readyState === 'open' && guest.reqDc === dc && Date.now() - guest.lastRx > STALL) {
    guest.pc.close(); // canal ouvert mais plus rien n'arrive (veille, changement de réseau)
    lost();
  }
}

function guestCtrl(m) {
  if (m.t !== 'list' || !Array.isArray(m.files)) return;
  guest.everOpen = true;
  guest.retrying = false;
  guest.tries = 0;
  $('#transfer').classList.remove('stalled');
  status();
  const files = m.files.slice(0, 10000).map((f) => ({ name: safeName(f.name), size: Number(f.size) }));
  if (files.some((f) => !Number.isSafeInteger(f.size) || f.size < 0)) return;

  if (!guest.accepted) {
    guest.files = files;
    guest.total = files.reduce((a, f) => a + f.size, 0);
    $('#r-size').textContent = fmt(guest.total);
    $('#r-files').replaceChildren(...files.map((f) => line(f.name, fmt(f.size))));
    show('receive');
    return;
  }
  // Reprise : mêmes fichiers ? Alors on redemande la suite sur le nouveau canal.
  if (files.length !== guest.files.length || files.some((f, k) => f.size !== guest.files[k].size)) return guestClosed();
  guest.pending = guest.pending.then(() => {
    if (!guest.finished && guest.i < guest.files.length && guest.reqDc !== guest.dc) request();
  });
}

// Le nom vient de l'expéditeur : on retire tout ce qui ressemble à un chemin.
function safeName(name) {
  const s = String(name).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '_').slice(0, 200).trim();
  return s || 'fichier';
}

$('#accept').onclick = async () => {
  if (guest.accepted || !guest.files) return;
  try {
    guest.sink = await makeSink(guest.files);
  } catch (e) {
    if (e && e.name !== 'AbortError') status(t.disk, true);
    return;
  }
  guest.accepted = true;
  $('#t-count').textContent = `1 ${t.of} ${guest.files.length}`;
  show('transfer');
  keepAwake(true);
  clock.t = performance.now();
  guest.pending = guest.pending.then(openNext).catch(writeFailed);
};

// Ouvre le fichier courant et demande sa première tranche ; saute les fichiers vides.
async function openNext() {
  while (guest.i < guest.files.length) {
    const f = guest.files[guest.i];
    await guest.sink.open(f);
    guest.off = guest.winEnd = 0;
    progress();
    if (f.size > 0) return request();
    await guest.sink.close();
    guest.i++;
  }
  finish();
}

function request() {
  const f = guest.files[guest.i];
  const len = Math.min(WINDOW, f.size - guest.off);
  guest.winEnd = guest.off + len;
  guest.lastRx = Date.now();
  guest.reqDc = guest.dc && guest.dc.readyState === 'open' ? guest.dc : null;
  if (guest.reqDc) dsend({ t: 'get', sid: guest.sid, i: guest.i, offset: guest.off, len });
}

function onChunk(buf, dc) {
  guest.lastRx = Date.now();
  guest.pending = guest.pending.then(() => write(buf, dc)).catch(writeFailed);
}
async function write(buf, dc) {
  if (dc !== guest.reqDc || guest.finished || guest.closed) return; // restes d'un ancien canal
  const n = buf.byteLength; // à lire avant l'écriture : le tampon peut être cédé au service worker
  if (guest.off + n > guest.winEnd) return;
  await guest.sink.write(buf);
  guest.off += n;
  guest.received += n;
  progress();
  if (guest.off < guest.winEnd) return;
  if (guest.off < guest.files[guest.i].size) return request();
  await guest.sink.close();
  guest.i++;
  await openNext();
}
function writeFailed() {
  if (guest.finished || guest.closed) return;
  guestClosed(t.disk);
}

function finish() {
  guest.finished = true;
  dsend({ t: 'done', sid: guest.sid });
  keepAwake(false);
  $('#d-count').textContent = count(guest.files.length);
  $('#d-size').textContent = fmt(guest.total);
  show('done');
  status();
  setTimeout(() => { if (guest.pc) guest.pc.close(); if (guest.ws) guest.ws.close(); }, 1500);
}

const clock = { t: 0, bytes: 0, speed: 0 };
function progress() {
  const now = performance.now();
  const ratio = guest.total ? guest.received / guest.total : 1;
  $('#pct').textContent = Math.floor(ratio * 100);
  $('#fill').style.width = ratio * 100 + '%';
  $('#t-count').textContent = `${Math.min(guest.i + 1, guest.files.length)} ${t.of} ${guest.files.length}`;
  if (now - clock.t >= 700) {
    clock.speed = (guest.received - clock.bytes) / ((now - clock.t) / 1000);
    clock.t = now;
    clock.bytes = guest.received;
    $('#t-speed').textContent = fmt(clock.speed) + '/s';
  }
}

// ---------- Où écrire les fichiers reçus ----------
// Chaque "sink" expose open(fichier), write(octets), close().
async function makeSink(files) {
  // 1. Chrome / Edge : écriture directe sur le disque, sans limite de taille.
  if (window.showDirectoryPicker && files.length > 1) {
    const dir = await window.showDirectoryPicker({ mode: 'readwrite' });
    let w;
    return {
      open: async (f) => { w = await (await dir.getFileHandle(f.name, { create: true })).createWritable(); },
      write: (b) => w.write(b),
      close: () => w.close(),
    };
  }
  if (window.showSaveFilePicker && files.length === 1) {
    const handle = await window.showSaveFilePicker({ suggestedName: files[0].name });
    let w;
    return {
      open: async () => { w = await handle.createWritable(); },
      write: (b) => w.write(b),
      close: () => w.close(),
    };
  }
  // 2. Firefox / Safari : téléchargement au fil de l'eau via le service worker.
  try {
    return await swSink();
  } catch { /* indisponible (navigation privée, http) : on se rabat sur la mémoire */ }
  // 3. En dernier recours : tout en mémoire, puis téléchargement à la fin de chaque fichier.
  if (guest.total > 1.5e9) status(t.mem, true);
  let parts, cur;
  return {
    open: async (f) => { parts = []; cur = f; },
    write: async (b) => { parts.push(b); },
    close: async () => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob(parts));
      a.download = cur.name;
      parts = null;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    },
  };
}

async function swSink() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) throw new Error('no sw');
  await navigator.serviceWorker.register('sw.js');
  await navigator.serviceWorker.ready;
  if (!navigator.serviceWorker.controller) {
    await new Promise((resolve, reject) => {
      navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
      setTimeout(reject, 4000, new Error('no controller'));
    });
  }
  // un service worker inactif est arrêté par le navigateur : on le tient éveillé
  setInterval(() => { const c = navigator.serviceWorker.controller; if (c) c.postMessage('ping'); }, 15000);
  let port;
  return {
    open: (f) => new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      const ch = new MessageChannel();
      port = ch.port1;
      port.onmessage = () => {
        const frame = document.createElement('iframe');
        frame.hidden = true;
        frame.src = 'dl/' + id;
        document.body.append(frame);
        resolve();
      };
      setTimeout(reject, 5000, new Error('sw timeout'));
      navigator.serviceWorker.controller.postMessage({ type: 'dl', id, name: f.name, size: f.size }, [ch.port2]);
    }),
    write: async (b) => port.postMessage(b, [b]),
    close: async () => port.postMessage('end'),
  };
}

// =====================================================================
// Démarrage
// =====================================================================
$('#file').onchange = (e) => startHost(e.target.files);
const drop = $('#drop');
drop.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('#file').click(); } };
window.addEventListener('dragover', (e) => { e.preventDefault(); if (!host.active && !guest.code) drop.classList.add('over'); });
window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) drop.classList.remove('over'); });
window.addEventListener('drop', (e) => {
  e.preventDefault();
  drop.classList.remove('over');
  if (host.active || guest.code) return;
  // les dossiers ne sont pas pris en charge : on ne garde que les fichiers
  const items = [...(e.dataTransfer.items || [])];
  const files = [...e.dataTransfer.files].filter((f, k) => {
    const entry = items[k] && items[k].webkitGetAsEntry && items[k].webkitGetAsEntry();
    return !entry || entry.isFile;
  });
  startHost(files);
});

$('#stop').onclick = stopHost;
const COPY_ICO = $('#copy-ico').innerHTML;
$('#copy').onclick = async () => {
  if (!host.code) return;
  const url = `${location.origin}${location.pathname}#${host.code}`;
  try { await navigator.clipboard.writeText(url); } catch { window.prompt('', url); return; }
  $('#copy-ico').innerHTML = '<path d="M4 12.5l5 5L20 6.5"/>';
  setTimeout(() => { $('#copy-ico').innerHTML = COPY_ICO; }, 1500);
};

$('#codeform').onsubmit = (e) => {
  e.preventDefault();
  const code = norm($('#code').value);
  if (code) location.hash = code;
};
window.addEventListener('hashchange', () => location.reload());

// Fermer l'onglet ferme le partage tout de suite, sans attendre le délai du serveur.
window.addEventListener('pagehide', () => { if (host.active) hsend({ type: 'close' }); });
window.addEventListener('beforeunload', (e) => {
  if (host.active || (guest.accepted && !guest.finished && !guest.closed)) e.preventDefault();
});

window.lp = { host, guest }; // pratique pour déboguer depuis la console

let initial = '';
try { initial = norm(decodeURIComponent(location.hash.slice(1))); } catch { /* lien mal formé */ }
if (initial) startGuest(initial);
else show('pick');
