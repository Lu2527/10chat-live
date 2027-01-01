self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data.json(); } catch { /* 沒有內容時用預設文字 */ }
  e.waitUntil(self.registration.showNotification(d.title || '10chat', {
    body: d.body || '你有新訊息', tag: d.tag || 'msg', renotify: true,
    icon: '/icon-192.png', badge: '/badge.png', data: { url: d.url || '/' },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data.url, self.location.origin);
  e.waitUntil((async () => {
    const tabs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const tab = tabs.find((t) => new URL(t.url).pathname === url.pathname);
    if (!tab) return self.clients.openWindow(url.href);
    if (url.hash) tab.postMessage({ hash: url.hash });
    return tab.focus();
  })());
});
