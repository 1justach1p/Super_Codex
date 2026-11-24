// Minimal service worker: makes the app installable. Everything is fetched from the
// network, because the UI must always reflect the live state on the host.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
