// AbelhaCall Repórter: guarda os arquivos do app para abrir rápido (o vídeo ao vivo sempre vai direto ao estúdio)
const CACHE = 'abelhacall-v2';
const ARQS = ['/convidado.js', '/convidado.css', '/logo.svg', '/icone-192.png', '/icone-512.png', '/fonts/barlow-latin-500-normal.woff2', '/fonts/barlow-latin-600-normal.woff2', '/fonts/barlow-latin-700-normal.woff2', '/fonts/barlow-condensed-latin-700-normal.woff2'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ARQS)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/ws')) return;
  // primeiro a internet (sempre a versão nova); sem internet, o que está guardado
  e.respondWith(fetch(e.request).then((r) => { if (r.ok && (ARQS.includes(u.pathname) || u.pathname.startsWith('/r/'))) { const c = r.clone(); caches.open(CACHE).then((x) => x.put(e.request, c)); } return r; }).catch(() => caches.match(e.request)));
});

// avisos da produção chegando com o app em segundo plano ou a tela bloqueada
self.addEventListener('push', (e) => {
  let d = {}; try { d = e.data ? e.data.json() : {}; } catch { d = { corpo: e.data && e.data.text() }; }
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((lista) => {
    // se o app está aberto na frente, a mensagem já aparece na tela: não duplica
    if (lista.some((c) => c.visibilityState === 'visible')) return;
    return self.registration.showNotification(d.titulo || 'AbelhaCall · Produção', {
      body: d.corpo || '', icon: '/icone-192.png', badge: '/icone-192.png', tag: d.tag || 'abelhacall', renotify: true,
      vibrate: [200, 100, 200], data: { url: d.url || '/' }
    });
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((lista) => {
    const aberto = lista.find((c) => c.url.includes(url)) || lista[0];
    return aberto ? aberto.focus() : self.clients.openWindow(url);
  }));
});
