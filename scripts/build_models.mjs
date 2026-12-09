// Eigene 3D-Modelle per Skript: Baeume (nah und fern), Laterne, Bank, Ampel -> map/seed/models/<name>.glb (glTF 2.0, ohne Abhaengigkeiten).
// Jedes Modell steht in Metern auf y = 0 (Fuss), +y oben, und besteht aus Teilen nach Rolle (Materialname: bark, foliage, metal, wood, glow, ...):
// die Farben legt erst die Seite fest (Tag/Nacht, Baumtoenung je Instanz), die GLB tragen nur Platzhalterfarben fuer Betrachter.
// Aufruf: node scripts/build_models.mjs [Zielordner]   Test: node --test tests/js/models.test.js
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT = process.argv[2] || join(dirname(fileURLToPath(import.meta.url)), "..", "map", "seed", "models");

export const ROLE_COLORS = { bark: "#6b5443", foliage: "#4f9a58", metal: "#59616b", wood: "#9b6e46", glow: "#fff1c9", dark: "#2d3138", red: "#ff4640", amber: "#ffc83a", green: "#36d36f" };

// ---------- Geometrie je Rolle ----------
class Part {
  constructor() { this.p = []; this.n = []; this.i = []; }
  vert(x, y, z, nx, ny, nz) { this.p.push(x, y, z); this.n.push(nx, ny, nz); return this.p.length / 3 - 1; }
  quad(a, b, c, d) { this.i.push(a, b, c, a, c, d); }
}
const unit = (x, y, z) => { const l = Math.hypot(x, y, z) || 1; return [x / l, y / l, z / l]; };

// Rotationskoerper: Profil [[Radius, y], ...] von unten nach oben (Radius 0 = Achse, so entstehen Deckel); Kanten zwischen Profilpunkten bleiben hart,
// rund herum ist die Normale glatt (smooth) oder je Flaeche gleich (facettiert, Nadelbaeume). tilt dreht um z (Aeste), at verschiebt.
function lathe(part, profile, seg, { at = [0, 0, 0], tilt = 0, smooth = true } = {}) {
  const c = Math.cos(tilt), s = Math.sin(tilt);
  const put = (r, y, a, nr, ny, an) => {
    const ca = Math.cos(a), sa = Math.sin(a), na = Math.cos(an), nb = Math.sin(an);
    return part.vert(r * ca * c - y * s + at[0], r * ca * s + y * c + at[1], r * sa + at[2], nr * na * c - ny * s, nr * na * s + ny * c, nr * nb);
  };
  for (let j = 0; j < profile.length - 1; j++) {
    const [r0, y0] = profile[j], [r1, y1] = profile[j + 1], [nr, ny] = unit(y1 - y0, -(r1 - r0), 0);
    for (let k = 0; k < seg; k++) {
      const a0 = (k / seg) * Math.PI * 2, a1 = ((k + 1) / seg) * Math.PI * 2, am = (a0 + a1) / 2;
      const q = [put(r0, y0, a0, nr, ny, smooth ? a0 : am), put(r0, y0, a1, nr, ny, smooth ? a1 : am), put(r1, y1, a1, nr, ny, smooth ? a1 : am), put(r1, y1, a0, nr, ny, smooth ? a0 : am)];
      part.quad(q[1], q[0], q[3], q[2]);
    }
  }
}

function box(part, w, h, d, x, y, z) {
  const hx = w / 2, hy = h / 2, hz = d / 2;
  const face = (n, pts) => { const v = pts.map(([px, py, pz]) => part.vert(x + px * hx, y + py * hy, z + pz * hz, ...n)); part.quad(...v); };
  face([1, 0, 0], [[1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1]]);
  face([-1, 0, 0], [[-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1]]);
  face([0, 1, 0], [[-1, 1, 1], [1, 1, 1], [1, 1, -1], [-1, 1, -1]]);
  face([0, -1, 0], [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]]);
  face([0, 0, 1], [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]]);
  face([0, 0, -1], [[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]]);
}

// Verbeulte Kugel (Ikosphaere) mit weichen Normalen: von jeder Seite rund, auch von oben
const noise = (x, y, z) => { const n = Math.sin(x * 12.9898 + y * 78.233 + z * 37.719) * 43758.5453; return n - Math.floor(n); };
function blob(part, [cx, cy, cz], r, { sy = 0.88, detail = 1, seed = 0 } = {}) {
  const t = (1 + Math.sqrt(5)) / 2;
  let v = [[-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]].map((p) => unit(...p));
  let f = [[0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8], [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1]];
  for (let d = 0; d < detail; d++) {
    const cache = new Map(), mid = (a, b) => { const k = a < b ? `${a}_${b}` : `${b}_${a}`; if (!cache.has(k)) { cache.set(k, v.length); v.push(unit(...v[a].map((x, i) => x + v[b][i]))); } return cache.get(k); };
    f = f.flatMap(([a, b, c]) => { const ab = mid(a, b), bc = mid(b, c), ca = mid(c, a); return [[a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]]; });
  }
  const base = part.p.length / 3, pos = v.map(([x, y, z]) => { const k = 1 + (noise(Math.round(x * 40) + seed, Math.round(y * 40), Math.round(z * 40)) - 0.5) * 0.34; return [cx + x * r * k, cy + y * r * k * sy, cz + z * r * k]; });
  const nor = pos.map(() => [0, 0, 0]);
  for (const [a, b, c] of f) {
    const pa = pos[a], pb = pos[b], pc = pos[c], ux = pb[0] - pa[0], uy = pb[1] - pa[1], uz = pb[2] - pa[2], wx = pc[0] - pa[0], wy = pc[1] - pa[1], wz = pc[2] - pa[2];
    const n = [uy * wz - uz * wy, uz * wx - ux * wz, ux * wy - uy * wx];
    for (const i of [a, b, c]) for (let k = 0; k < 3; k++) nor[i][k] += n[k];
  }
  pos.forEach((p, i) => part.vert(...p, ...unit(...nor[i])));
  for (const [a, b, c] of f) part.i.push(base + a, base + b, base + c);
}

class Model {
  constructor(name) { this.name = name; this.parts = new Map(); }
  part(role) { if (!this.parts.has(role)) this.parts.set(role, new Part()); return this.parts.get(role); }
}

// ---------- die Modelle ----------
function treeBroad(far) {
  const m = new Model(far ? "tree-broad-far" : "tree-broad"), bark = m.part("bark"), leaf = m.part("foliage");
  lathe(bark, [[0, 0], [0.22, 0], [0.13, 2.7], [0, 2.7]], far ? 5 : 7);
  if (far) { blob(leaf, [0, 3.7, 0], 1.45, { seed: 1 }); return m; }
  lathe(bark, [[0, 0], [0.09, 0], [0.05, 1.0], [0, 1.0]], 5, { at: [0.05, 2.3, 0], tilt: -0.75 }); // zwei Aststuempfe unter der Krone
  lathe(bark, [[0, 0], [0.09, 0], [0.05, 1.0], [0, 1.0]], 5, { at: [-0.05, 2.5, 0.05], tilt: 0.7 });
  for (const [r, x, y, z, seed] of [[1.15, 0, 3.9, 0, 1], [0.8, 0.65, 2.95, 0.3, 7], [0.75, -0.55, 3.05, -0.4, 13], [0.7, 0.1, 4.7, -0.35, 19], [0.62, -0.45, 4.3, 0.55, 23]]) blob(leaf, [x, y, z], r, { seed });
  return m;
}

function treeConifer(far) {
  const m = new Model(far ? "tree-conifer-far" : "tree-conifer"), bark = m.part("bark"), leaf = m.part("foliage");
  lathe(bark, [[0, 0], [0.2, 0], [0.12, 1.8], [0, 1.8]], 5);
  for (const [r, h, y] of far ? [[1.3, 3.0, 1.5], [0.8, 2.6, 3.3]] : [[1.25, 2.1, 1.5], [1.0, 1.9, 2.6], [0.75, 1.7, 3.7], [0.5, 1.5, 4.7]]) lathe(leaf, [[0, y], [r, y], [0, y + h]], far ? 7 : 10, { smooth: false });
  return m;
}

const lamp = () => {
  const m = new Model("lamp"), metal = m.part("metal");
  lathe(metal, [[0, 0], [0.14, 0], [0.14, 0.5], [0.07, 0.6], [0.07, 6.2], [0, 6.2]], 8);
  box(metal, 1.2, 0.08, 0.1, 0.55, 6.15, 0);
  box(m.part("glow"), 0.55, 0.12, 0.3, 1.0, 6.05, 0);
  return m;
};

const bench = () => {
  const m = new Model("bench"), wood = m.part("wood"), metal = m.part("metal");
  box(wood, 1.7, 0.08, 0.5, 0, 0.5, 0); box(wood, 1.7, 0.5, 0.07, 0, 0.8, -0.22);
  box(metal, 0.08, 0.5, 0.45, -0.75, 0.25, 0); box(metal, 0.08, 0.5, 0.45, 0.75, 0.25, 0);
  return m;
};

const signal = () => {
  const m = new Model("signal");
  lathe(m.part("metal"), [[0, 0], [0.09, 0], [0.06, 0.2], [0.06, 3.6], [0, 3.6]], 8);
  box(m.part("dark"), 0.3, 0.9, 0.25, 0, 3.55, 0.12);
  [["red", 3.85], ["amber", 3.55], ["green", 3.25]].forEach(([role, y]) => box(m.part(role), 0.16, 0.16, 0.05, 0, y, 0.27));
  return m;
};

export const MODELS = [treeBroad(false), treeBroad(true), treeConifer(false), treeConifer(true), lamp(), bench(), signal()];

// ---------- glTF 2.0 (GLB) schreiben ----------
export function glb(model) {
  const chunks = [], views = [], accessors = [], primitives = [], materials = [];
  const add = (bytes, target) => { const pad = (4 - (bytes.byteLength % 4)) % 4, off = chunks.reduce((s, c) => s + c.byteLength, 0); chunks.push(Buffer.concat([Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), Buffer.alloc(pad)])); views.push({ buffer: 0, byteOffset: off, byteLength: bytes.byteLength, target }); return views.length - 1; };
  let top = 0, bottom = Infinity, tris = 0;
  for (const [role, part] of model.parts) {
    const pos = Float32Array.from(part.p), nor = Float32Array.from(part.n), idx = Uint16Array.from(part.i);
    if (pos.length / 3 > 65535) throw new Error(`${model.name}/${role}: zu viele Punkte fuer 16 Bit`);
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < pos.length; i += 3) for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], pos[i + k]); max[k] = Math.max(max[k], pos[i + k]); }
    top = Math.max(top, max[1]); bottom = Math.min(bottom, min[1]); tris += idx.length / 3;
    const base = accessors.length;
    accessors.push({ bufferView: add(pos, 34962), componentType: 5126, count: pos.length / 3, type: "VEC3", min, max }, { bufferView: add(nor, 34962), componentType: 5126, count: nor.length / 3, type: "VEC3" }, { bufferView: add(idx, 34963), componentType: 5123, count: idx.length, type: "SCALAR" });
    const c = ROLE_COLORS[role].match(/\w\w/g).map((h) => parseInt(h, 16) / 255);
    materials.push({ name: role, pbrMetallicRoughness: { baseColorFactor: [...c, 1], metallicFactor: 0, roughnessFactor: 0.9 } });
    primitives.push({ attributes: { POSITION: base, NORMAL: base + 1 }, indices: base + 2, material: materials.length - 1 });
  }
  const bin = Buffer.concat(chunks);
  const json = Buffer.from(JSON.stringify({ asset: { version: "2.0", generator: "hvv-gti scripts/build_models.mjs" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: model.name, mesh: 0 }], meshes: [{ name: model.name, primitives }], materials, accessors, bufferViews: views, buffers: [{ byteLength: bin.length }], extras: { height: +top.toFixed(2), foot: +bottom.toFixed(3), triangles: tris } }));
  const jpad = Buffer.alloc((4 - (json.length % 4)) % 4, 0x20), total = 12 + 8 + json.length + jpad.length + 8 + bin.length;
  const head = Buffer.alloc(12 + 8); head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(total, 8); head.writeUInt32LE(json.length + jpad.length, 12); head.writeUInt32LE(0x4e4f534a, 16);
  const binHead = Buffer.alloc(8); binHead.writeUInt32LE(bin.length, 0); binHead.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([head, json, jpad, binHead, bin]);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  mkdirSync(OUT, { recursive: true });
  for (const m of MODELS) {
    const bytes = glb(m);
    writeFileSync(join(OUT, `${m.name}.glb`), bytes);
    console.log(`${m.name}.glb  ${bytes.length} B  ${[...m.parts].map(([r, p]) => `${r} ${p.i.length / 3}`).join(", ")} Dreiecke`);
  }
}
