// 🔔 Push-only Service Worker (intentionally NO fetch listener so Firebase auth
// redirects and /api/* requests are never intercepted or stale-cached).

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json() || {};
    } catch {
      payload = { body: event.data.text() };
    }
  }
  const title = payload.title || "🏈 Pick 'Em Pro";
  const url = payload.url || '/?tab=picks';
  const options = {
    body: payload.body || "Kickoff is coming up — lock in your picks!",
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    tag: payload.tag || 'pickem-reminder',
    renotify: true,
    data: { url },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || '/?tab=picks';
  let tab = 'picks';
  try {
    const parsed = new URL(targetUrl, self.location.origin);
    tab = parsed.searchParams.get('tab') || 'picks';
  } catch { /* fall back to picks tab */ }

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if (client.url && client.url.startsWith(self.location.origin) && 'focus' in client) {
          client.postMessage({ type: 'NAVIGATE_TAB', tab });
          return client.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
      return undefined;
    })
  );
});
