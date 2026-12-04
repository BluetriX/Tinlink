// Service worker of the Tinlink web client. It only exists so that
// notifications work where the page itself may not create them (Chrome on
// Android). It caches nothing and does not touch requests.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

// A click on a notification focuses Tinlink and opens the channel.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const channelId = event.notification.data?.channelId;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const client = windows[0];
    if (!client) {
      await self.clients.openWindow("./");
      return;
    }
    if (channelId) client.postMessage({ type: "open-channel", channelId });
    await client.focus();
  })());
});
