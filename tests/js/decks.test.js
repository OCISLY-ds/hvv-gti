"use strict";
// Ausfuehren: node --test tests/js/decks.test.js
// Prueft map/static/decks.js (Bruecken nach Parchment): Stuecke verbinden, Rampen zum Boden, Bahnsteighoehe gehalten, Pfeiler im Mesh.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const load = () => import(pathToFileURL(path.join(__dirname, "../../map/static/decks.js")).href);
const line = (x0, x1, h, pin = 0) => { const rows = []; for (let x = x0; x <= x1; x += 10) rows.push({ p: [x, 0], h, pin }); return { kind: "rail", width: 4.6, rows }; };

test("zwei Stuecke werden zu einer Kette, freie Enden liegen am Boden", async () => {
  const { chains } = await load();
  const c = chains([line(0, 100, 10), line(100, 300, 10)], () => false, 2.5);
  assert.equal(c.length, 1);
  assert.equal(c[0].points.length, 31);
  assert.deepEqual(c[0].grounded, [true, true]);
});

test("Rampe: Enden auf 0, nie steiler als MAX_GRADE, Mitte auf Zielhoehe", async () => {
  const { chains, solve, MAX_GRADE } = await load();
  const { d, z } = solve(chains([line(0, 600, 10)], () => false, 2.5)[0]);
  assert.equal(z[0], 0);
  assert.equal(z[z.length - 1], 0);
  assert.ok(Math.abs(z[30] - 10) < 0.01, `Mitte ${z[30]}`);
  for (let i = 1; i < z.length; i++) assert.ok(Math.abs(z[i] - z[i - 1]) / (d[i] - d[i - 1]) <= MAX_GRADE + 1e-9);
});

test("am Bahnsteig haelt das Deck seine Hoehe, auch wenn die Rampe dafuer steiler wird", async () => {
  const { chains, solve } = await load();
  const p = line(0, 100, 10);
  for (const r of p.rows) if (r.p[0] >= 40 && r.p[0] <= 60) r.pin = 10;
  const { z } = solve(chains([p], () => false, 2.5)[0]);
  assert.equal(z[0], 0);
  for (const i of [4, 5, 6]) assert.ok(z[i] >= 10 - 1e-9, `Punkt ${i}: ${z[i]}`);
});

test("abgeschnittenes Ende bleibt oben, Mesh hat Pfeiler", async () => {
  const { chains, solve, deckMesh } = await load();
  const c = chains([line(0, 200, 10)], (p) => p[0] > 150, 2.5)[0];
  assert.deepEqual(c.grounded, [true, false]);
  const { z } = solve(c);
  assert.ok(z[z.length - 1] >= 10);
  const quads = [];
  deckMesh({ quad: (...a) => quads.push(a) }, c, z, { surface: 1, concrete: 2, parapet: 3, dam: 4 });
  const columns = quads.filter((q) => q[4] === 2 && q[5][1] === 0 && Math.abs(q[0][1] - q[2][1]) > 2); // senkrechte Betonflaechen hoeher als 2 m
  assert.ok(columns.length >= 8, `${columns.length} Stuetzenflaechen`);
});
