"use strict";
// Ausfuehren: node --test tests/js/models.test.js
// Prueft die Modelle aus scripts/build_models.mjs: gueltiger GLB-Kopf, Fuss auf y = 0, jedes Dreieck zeigt in Richtung seiner Normalen (richtige Umlaufrichtung).
const test = require("node:test");
const assert = require("node:assert/strict");

function parse(buf) {
  assert.equal(buf.readUInt32LE(0), 0x46546c67);
  assert.equal(buf.readUInt32LE(8), buf.length);
  const jl = buf.readUInt32LE(12), json = JSON.parse(buf.subarray(20, 20 + jl).toString()), bin = buf.subarray(20 + jl + 8);
  const view = (i, T) => { const a = json.accessors[i], v = json.bufferViews[a.bufferView]; return new T(bin.buffer.slice(bin.byteOffset + v.byteOffset, bin.byteOffset + v.byteOffset + v.byteLength)); };
  return { json, view };
}

test("jedes Modell ist ein gueltiges glTF mit Fuss auf y = 0 und nach aussen zeigenden Dreiecken", async () => {
  const { MODELS, glb } = await import("../../scripts/build_models.mjs");
  assert.ok(MODELS.length >= 7);
  for (const m of MODELS) {
    const { json, view } = parse(glb(m));
    assert.ok(Math.abs(json.extras.foot) < 0.01 && json.extras.height > 0.5, m.name);
    for (const p of json.meshes[0].primitives) {
      assert.ok(json.materials[p.material].name, `${m.name}: Material ohne Rolle`);
      const pos = view(p.attributes.POSITION, Float32Array), nor = view(p.attributes.NORMAL, Float32Array), idx = view(p.indices, Uint16Array);
      assert.ok(Math.max(...idx) < pos.length / 3);
      for (let t = 0; t < idx.length; t += 3) {
        const [a, b, c] = [idx[t], idx[t + 1], idx[t + 2]], P = (i) => [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]];
        const [pa, pb, pc] = [P(a), P(b), P(c)], u = pb.map((x, k) => x - pa[k]), w = pc.map((x, k) => x - pa[k]);
        const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
        if (Math.hypot(...n) < 1e-9) continue; // entartetes Dreieck (Spitze eines Kegels)
        const vn = [0, 1, 2].map((k) => nor[a * 3 + k] + nor[b * 3 + k] + nor[c * 3 + k]);
        assert.ok(n[0] * vn[0] + n[1] * vn[1] + n[2] * vn[2] > 0, `${m.name}: Dreieck ${t / 3} zeigt nach innen`);
      }
    }
  }
});
