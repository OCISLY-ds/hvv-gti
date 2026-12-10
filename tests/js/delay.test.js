"use strict";
// Ausfuehren: node --test tests/js/delay.test.js
// Prueft die reinen Hilfsfunktionen der Verspaetungskarte (map/static/delay.js, laeuft ohne DOM und ohne Karte).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const src = fs.readFileSync(path.join(__dirname, "../../map/static/delay.js"), "utf8");
const sandbox = { window: { addEventListener() {} }, localStorage: { getItem() { return null; }, setItem() {} } };
vm.runInNewContext(src, sandbox);
const { fmtSec, normalize, midpoint, fmtPercent, autoScale } = sandbox.window.__delay;

test("Sekunden mit Vorzeichen und echtem Minuszeichen", () => {
  assert.equal(fmtSec(31.4), "+31 s");
  assert.equal(fmtSec(-84.6), "−85 s");
  assert.equal(fmtSec(0.2), "0 s");
  assert.equal(fmtSec(-12.34, 1), "−12,3 s");
  assert.equal(fmtSec(52.2, 1), "+52,2 s");
});

test("Farbwert wird auf -1 bis 1 begrenzt", () => {
  assert.equal(normalize(30, 60), 0.5);
  assert.equal(normalize(-90, 60), -1);
  assert.equal(normalize(500, 120), 1);
  assert.equal(normalize(0, 60), 0);
});

test("Mitte einer Linie liegt nach Streckenlaenge in der Mitte", () => {
  const [x, y] = midpoint([[10, 53.5], [10.002, 53.5], [10.004, 53.5]]);
  assert.ok(Math.abs(x - 10.002) < 1e-9 && Math.abs(y - 53.5) < 1e-9);
  const [px, py] = midpoint([[10, 53.5], [10, 53.5]]);
  assert.deepEqual([px, py], [10, 53.5]);
});

test("Prozentangaben wie in der Vorlage: unter 10 eine Nachkommastelle", () => {
  assert.equal(fmtPercent(0.33), "33 %");
  assert.equal(fmtPercent(0.093), "9,3 %");
  assert.equal(fmtPercent(0.03), "3,0 %");
  assert.equal(fmtPercent(0.002), "0,2 %");
  assert.equal(fmtPercent(0), "0 %");
  assert.equal(fmtPercent(0.0001), "<0,1 %");
  assert.equal(fmtPercent(0.996), "100 %");
});

test("Automatische Skala: 90. Perzentil, auf runden Wert aufgerundet, Ausreisser strecken sie nicht", () => {
  assert.equal(autoScale([]), null);
  assert.equal(autoScale([3, -4, 5, -2]), 10); // Mindestskala
  assert.equal(autoScale([-84, 20, 10, 5, 12, -8, 15, 9, 7, 11]), 90); // 10 Werte: der Ausreisser ist das 90. Perzentil
  const many = Array.from({ length: 100 }, (_, i) => (i < 95 ? (i % 20) - 10 : 200));
  assert.equal(autoScale(many), 10); // wenige Ausreisser (5 %) setzen die Skala nicht
  assert.equal(autoScale([500, 400, 300]), 240); // Obergrenze
});
