// AbelhaCall Repórter: guarda os arquivos do app para abrir rápido (o vídeo ao vivo sempre vai direto ao estúdio)
const CACHE = 'abelhacall-v1';
const ARQS = ['/convidado.js', '/convidado.css', '/logo.svg', '/icone-192.png', '/icone-512.png', '/fonts/barlow-latin-500-normal.woff2', '/fonts/barlow-latin-600-normal.woff2', '/fonts/barlow-latin-700-normal.woff2', '/fonts/barlow-condensed-latin-700-normal.woff2'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ARQS)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/ws')) return;
  // primeiro a internet (sempre a versão nova); sem internet, o que está guardado
  e.respondWith(fetch(e.request).then((r) => { if (r.ok && (ARQS.includes(u.pathname) || u.pathname.startsWith('/r/'))) { const c = r.clone(); caches.open(CACHE).then((x) => x.put(e.request, c)); } return r; }).catch(() => caches.match(e.request)));
});
