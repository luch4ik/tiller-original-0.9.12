/* Tiller service worker — push only, no fetch caching (freshness beats
   an offline shell for a live control surface). */

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    /* opaque payload */
  }
  event.waitUntil(
    self.registration.showNotification(data.title || 'Tiller', {
      body: data.body || '',
      tag: data.tag || 'tiller',
      renotify: String(data.tag || '').startsWith('tiller-approval'),
      icon: '/icon.svg',
      badge: '/icon.svg',
      vibrate: String(data.tag || '').startsWith('tiller-approval') ? [60, 40, 60] : [30],
      data: { url: data.threadId ? '/?thread=' + encodeURIComponent(data.threadId) : '/', threadId: data.threadId || null },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then(async (list) => {
        const data = event.notification.data || {};
        const client = list.find(window => new URL(window.url).origin === self.location.origin);
        if (client) {
          if (data.threadId) client.postMessage({ type: 'tiller:open-thread', threadId: data.threadId });
          return client.focus();
        }
        return self.clients.openWindow(data.url || '/');
      }),
  );
});
