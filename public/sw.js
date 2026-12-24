// Service worker : permet d'enregistrer un fichier au fil de l'eau sur les navigateurs
// qui n'ont pas l'accès direct au disque (Firefox, Safari).
// La page envoie les morceaux par un MessagePort ; on les ressert comme un téléchargement
// classique sur l'adresse /dl/<id>.
const streams = new Map();

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('message', (e) => {
  const d = e.data;
  if (!d || d.type !== 'dl') return; // les "ping" ne servent qu'à garder le worker éveillé
  const port = e.ports[0];
  const stream = new ReadableStream({
    start(c) {
      port.onmessage = (ev) => {
        if (ev.data === 'end') c.close();
        else c.enqueue(new Uint8Array(ev.data));
      };
    },
  });
  streams.set(d.id, { stream, name: String(d.name), size: Number(d.size) });
  port.postMessage('ready');
});

self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (u.origin !== self.location.origin || !u.pathname.startsWith('/dl/')) return;
  const id = u.pathname.slice(4);
  const s = streams.get(id);
  if (!s) return e.respondWith(new Response('', { status: 404 }));
  streams.delete(id);
  e.respondWith(new Response(s.stream, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(s.size),
      'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(s.name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16)),
      'X-Content-Type-Options': 'nosniff',
    },
  }));
});
