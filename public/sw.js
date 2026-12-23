// Minimal network-passthrough service worker so PWA install & share_target work cleanly
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', () => {
  // Always let the network handle requests so Next.js chunks and auth stay fresh
});
