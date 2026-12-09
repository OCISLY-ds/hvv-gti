"use strict";
// Service Worker nur fuer Push (hvv_gti/planer/push.py): zeigt Verspaetung, Ausfall, verpassten Anschluss und die Erinnerungen an Abfahrt, Umstieg und Ankunft der gemerkten Reise auch bei geschlossener App.
self.addEventListener("push", (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) { /* Text ohne JSON: Standardtitel */ }
  // tag: eine neue Meldung derselben Art (Verspaetung/Ausfall oder Erinnerung) ersetzt die alte, statt sich zu stapeln; beide Arten stehen nebeneinander
  event.waitUntil(self.registration.showNotification(data.title || "HVV", { body: data.body || "", tag: data.tag || "hvv-saved", renotify: true, icon: "icon-192.png" }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((tabs) => (tabs.length ? tabs[0].focus() : self.clients.openWindow("/"))));
});
