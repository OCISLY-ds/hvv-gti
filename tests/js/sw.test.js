"use strict";
// Ausfuehren: node --test tests/js/sw.test.js
// Laedt sw.js (Push fuer die gemerkte Reise) ohne Browser und prueft, was bei Push und Antippen passiert.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function load() {
  const handlers = {}, shown = [], opened = [];
  const tab = { focus: () => Promise.resolve("fokussiert") };
  const self = {
    addEventListener: (type, fn) => (handlers[type] = fn),
    registration: { showNotification: (title, options) => (shown.push([title, options]), Promise.resolve()) },
    clients: { matchAll: () => Promise.resolve(self.tabs), openWindow: (url) => (opened.push(url), Promise.resolve()) },
    tabs: [],
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../../map/static/sw.js"), "utf8"), { self, JSON });
  const event = (extra) => { const e = { waited: null, waitUntil(p) { e.waited = p; }, ...extra }; return e; };
  return { handlers, shown, opened, self, tab, event };
}

test("a push shows title and text, one notification replaces the previous one", async () => {
  const { handlers, shown, event } = load();
  const e = event({ data: { json: () => ({ title: "Fahrt fällt aus", body: "Die S7 fällt aus." }) } });
  handlers.push(e);
  await e.waited;
  assert.deepEqual([shown[0][0], shown[0][1].body, shown[0][1].tag], ["Fahrt fällt aus", "Die S7 fällt aus.", "hvv-saved"]);
});

test("a push without readable data still shows a notification (browsers require one)", async () => {
  const { handlers, shown, event } = load();
  for (const data of [null, { json: () => { throw new SyntaxError("kein JSON"); } }]) {
    const e = event({ data });
    handlers.push(e);
    await e.waited;
  }
  assert.deepEqual(shown.map(([title]) => title), ["HVV", "HVV"]);
});

test("tapping the notification focuses the open page or opens the app", async () => {
  const open = load();
  open.self.tabs = [open.tab];
  const closed = { closed: false, close() { this.closed = true; } };
  const e = open.event({ notification: closed });
  open.handlers.notificationclick(e);
  assert.equal(await e.waited, "fokussiert");
  assert.ok(closed.closed);
  const none = load();
  const e2 = none.event({ notification: closed });
  none.handlers.notificationclick(e2);
  await e2.waited;
  assert.deepEqual(none.opened, ["/"]);
});
