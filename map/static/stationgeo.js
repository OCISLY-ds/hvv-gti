// Geometrie fuer die Bahnhofs-3D-Ansicht (three.js): Umgebung (Strassen, Gebaeude mit Fenstern, Baeume, Gruen, Wasser) und Bahnhofsebenen
// (Bahnsteige, Gaenge, Raeume, Treppenstufen, Rolltreppen, Aufzuege, Gleise mit Schwellen und Schienen). Eingabe sind /stations/<id>.json und
// <id>.ctx.json (hvv_gti/planer/stationmap.py, stationctx.py). Lokale Meter um die Bahnhofsmitte: x Ost, z Sued (-Nord), y oben; Ebene l liegt auf y = l * LH.
import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { chains, solve, joinNeighbours, deckMesh } from "./decks.js";

export const frame = (center) => {
  const kx = 111320 * Math.cos((center[1] * Math.PI) / 180), ky = 110574;
  return { kx, ky, xz: (lon, lat) => [(lon - center[0]) * kx, -(lat - center[1]) * ky] };
};

// Sammler fuer flach schattierte Dreiecke mit Vertexfarbe und UV
export class Acc {
  constructor() { this.p = []; this.n = []; this.c = []; this.u = []; }
  get empty() { return this.p.length === 0; }
  tri(a, b, c, col, uv, want) {
    let ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-9) return;
    nx /= len; ny /= len; nz /= len;
    if (want && nx * want[0] + ny * want[1] + nz * want[2] < 0) { [b, c] = [c, b]; nx = -nx; ny = -ny; nz = -nz; if (uv) uv = [uv[0], uv[2], uv[1]]; }
    this.p.push(...a, ...b, ...c);
    this.n.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
    this.c.push(col.r, col.g, col.b, col.r, col.g, col.b, col.r, col.g, col.b);
    this.u.push(...(uv ? [...uv[0], ...uv[1], ...uv[2]] : [0, 0, 0, 0, 0, 0]));
  }
  quad(a, b, c, d, col, want, uvs) {
    this.tri(a, b, c, col, uvs && [uvs[0], uvs[1], uvs[2]], want);
    this.tri(a, c, d, col, uvs && [uvs[0], uvs[2], uvs[3]], want);
  }
  geometry() {
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(this.p, 3));
    g.setAttribute("normal", new THREE.Float32BufferAttribute(this.n, 3));
    g.setAttribute("color", new THREE.Float32BufferAttribute(this.c, 3));
    g.setAttribute("uv", new THREE.Float32BufferAttribute(this.u, 2));
    return g;
  }
}

const area2 = (r) => { let s = 0; for (let i = 0; i < r.length; i++) { const a = r[i], b = r[(i + 1) % r.length]; s += a[0] * b[1] - b[0] * a[1]; } return s; };
const open = (r) => (r.length > 1 && r[0][0] === r[r.length - 1][0] && r[0][1] === r[r.length - 1][1] ? r.slice(0, -1) : r);

// Flaeche (Ring in [x, z]) bei Hoehe y mit Normale nach oben/unten
export function cap(acc, ring, y, col, up = true) {
  const r = open(ring);
  if (r.length < 3) return;
  const tris = THREE.ShapeUtils.triangulateShape(r.map((p) => new THREE.Vector2(p[0], p[1])), []);
  const want = [0, up ? 1 : -1, 0];
  for (const [i, j, k] of tris) acc.tri([r[i][0], y, r[i][1]], [r[j][0], y, r[j][1]], [r[k][0], y, r[k][1]], col, undefined, want);
}

// Prisma: Seitenwaende (optional mit Fassaden-UV: u = Meter / uvW, v = Meter / uvH) und Deckel; wallCol/capCol: Farben
export function prism(acc, ring, y0, y1, wallCol, capCol, { uvW = 0, uvH = 0, bottom = false } = {}) {
  const r = open(ring);
  if (r.length < 3 || y1 <= y0) return;
  const sgn = area2(r) > 0 ? 1 : -1;
  let along = 0;
  for (let i = 0; i < r.length; i++) {
    const p = r[i], q = r[(i + 1) % r.length], dx = q[0] - p[0], dz = q[1] - p[1], d = Math.hypot(dx, dz);
    if (d < 0.01) continue;
    const want = [sgn * dz, 0, -sgn * dx];
    const u0 = uvW ? along / uvW : 0, u1 = uvW ? (along + d) / uvW : 0, v0 = uvH ? y0 / uvH : 0, v1 = uvH ? y1 / uvH : 0;
    acc.quad([p[0], y0, p[1]], [q[0], y0, q[1]], [q[0], y1, q[1]], [p[0], y1, p[1]], wallCol, want, uvW ? [[u0, v0], [u1, v0], [u1, v1], [u0, v1]] : undefined);
    along += d;
  }
  if (capCol) cap(acc, r, y1, capCol, true);
  if (bottom) cap(acc, r, y0, wallCol, false);
}

// Quader entlang a -> b (Mittellinie [x, z] bei y), Breite w, Hoehe von y0 bis y1
export function beam(acc, a, b, w, y0, y1, col) {
  const dx = b[0] - a[0], dz = b[1] - a[1], d = Math.hypot(dx, dz);
  if (d < 0.01) return;
  const nx = (-dz / d) * (w / 2), nz = (dx / d) * (w / 2);
  const ring = [[a[0] + nx, a[1] + nz], [b[0] + nx, b[1] + nz], [b[0] - nx, b[1] - nz], [a[0] - nx, a[1] - nz]];
  prism(acc, ring, y0, y1, col, col);
}

// Band entlang eines Linienzugs ([x, y, z]); gemittelte Querrichtung, UV: u = Laenge / uvLen, v = quer 0..1
export function ribbon(points, width, uvLen = 1, close = false) {
  const n = points.length, pos = [], uv = [], idx = [], nor = [];
  let along = 0;
  for (let i = 0; i < n; i++) {
    const a = points[Math.max(0, i - 1)], b = points[Math.min(n - 1, i + 1)];
    let dx = b[0] - a[0], dz = b[2] - a[2];
    const d = Math.hypot(dx, dz) || 1;
    dx /= d; dz /= d;
    const p = points[i];
    if (i > 0) along += Math.hypot(p[0] - points[i - 1][0], p[2] - points[i - 1][2]);
    const nx = -dz * (width / 2), nz = dx * (width / 2);
    pos.push(p[0] + nx, p[1], p[2] + nz, p[0] - nx, p[1], p[2] - nz);
    nor.push(0, 1, 0, 0, 1, 0);
    uv.push(along / uvLen, 0, along / uvLen, 1);
    if (i < n - 1) { const k = i * 2; idx.push(k, k + 2, k + 1, k + 1, k + 2, k + 3); }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute("normal", new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  return g;
}

export const hash = (a, b = 0) => { const n = Math.sin(a * 12989.8 + b * 78233.1) * 43758.5453; return n - Math.floor(n); };
const pick = (arr, h) => arr[Math.floor(h * arr.length) % arr.length];
const col = (hex) => new THREE.Color(hex);

// ---------- Texturen ----------
function canvasTex(w, h, draw, { repeat = true, anisotropy = 4, srgb = true } = {}) {
  const cv = document.createElement("canvas");
  cv.width = w; cv.height = h;
  draw(cv.getContext("2d"), w, h);
  const t = new THREE.CanvasTexture(cv);
  if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping;
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = anisotropy;
  return t;
}

export const textures = (dark) => ({
  // eine Geschossflaeche Fassade: Wand weiss (Vertexfarbe tintet), Fenster dunkel; emissive: nur die Fenster (nachts warm)
  facade: canvasTex(64, 64, (g, w, h) => {
    g.fillStyle = "#fff"; g.fillRect(0, 0, w, h);
    g.fillStyle = "#5d6b7d"; g.fillRect(10, 14, 44, 34);
    g.fillStyle = "#8696a8"; g.fillRect(10, 14, 44, 5);
    g.fillStyle = "#e9e9e9"; g.fillRect(31, 14, 2, 34);
  }),
  glow: canvasTex(64, 64, (g, w, h) => {
    g.fillStyle = "#000"; g.fillRect(0, 0, w, h);
    g.fillStyle = dark ? "#ffcf86" : "#000"; g.fillRect(10, 14, 44, 34);
  }),
  // Schotterbett mit Schwellen: u = eine Schwelle (0,65 m), v quer ueber 3,4 m
  ballast: canvasTex(32, 128, (g, w, h) => {
    g.fillStyle = dark ? "#4a4743" : "#8a857d"; g.fillRect(0, 0, w, h);
    for (let i = 0; i < 260; i++) { g.fillStyle = `rgba(${i % 2 ? "255,255,255" : "0,0,0"},${0.05 + (i % 5) * 0.015})`; g.fillRect((i * 7) % w, (i * 31) % h, 2, 2); }
    g.fillStyle = dark ? "#2d2a28" : "#5c4e42"; g.fillRect(6, 10, 14, 108);
    g.fillStyle = "rgba(255,255,255,.12)"; g.fillRect(6, 10, 14, 4);
  }, { anisotropy: 8 }),
  // Wegband: rotes Band mit weissen Pfeilen in Laufrichtung (+u)
  arrows: canvasTex(64, 64, (g, w, h) => {
    g.fillStyle = "#1f6bff"; g.fillRect(0, 0, w, h);
    g.fillStyle = "rgba(255,255,255,.96)";
    g.beginPath(); g.moveTo(14, 10); g.lineTo(38, 32); g.lineTo(14, 54); g.lineTo(24, 54); g.lineTo(48, 32); g.lineTo(24, 10); g.closePath(); g.fill();
  }, { anisotropy: 8 }),
});

// ---------- Umgebung ----------
const ROAD_W = { motorway: 9, trunk: 9, primary: 8, secondary: 7, tertiary: 6.2, unclassified: 5.4, residential: 5, living_street: 4.6, service: 3.2, pedestrian: 4, cycleway: 1.9, footway: 1.7, path: 1.4, steps: 1.8, track: 2.6 };
const WALKS = new Set(["footway", "path", "steps", "cycleway", "pedestrian"]);

// Querschnitt entlang einer Mittellinie ausziehen: pts = [[x, y, z], ...], profile = geschlossener Umriss [quer (rechts +), hoch] gegen den Uhrzeigersinn.
// Bruecken (Fahrbahn, Viadukt) und Daemme. Enden bleiben offen; die Querrichtung ist wie bei ribbon() am Punkt gemittelt.
export function sweep(acc, pts, profile, c) {
  const n = pts.length, side = pts.map((_, i) => {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(n - 1, i + 1)], dx = b[0] - a[0], dz = b[2] - a[2], d = Math.hypot(dx, dz) || 1;
    return [-dz / d, dx / d];
  });
  const at = (k, [o, h]) => [pts[k][0] + side[k][0] * o, pts[k][1] + h, pts[k][2] + side[k][1] * o];
  for (let i = 0; i < n - 1; i++) {
    for (let j = 0; j < profile.length; j++) {
      const p0 = profile[j], p1 = profile[(j + 1) % profile.length], lat = p1[1] - p0[1], up = -(p1[0] - p0[0]);
      acc.quad(at(i, p0), at(i + 1, p0), at(i + 1, p1), at(i, p1), c, [side[i][0] * lat, up, side[i][1] * lat]);
    }
  }
}
const deckProfile = (hw, depth, rail) => [[-hw, -depth], [hw, -depth], [hw, rail], [hw - 0.22, rail], [hw - 0.22, 0], [-hw + 0.22, 0], [-hw + 0.22, rail], [-hw, rail]];

// Fahrbahnpfeile (Fahrstreifen mit turn:lanes): Pfeil bei (x, z) in Fahrtrichtung (ux, uz); kinds enthaelt "T" geradeaus, "L" links, "R" rechts
function arrow(acc, x, z, ux, uz, kinds, y, c) {
  const P = (f, l) => [x + ux * f - uz * l, y, z + uz * f + ux * l];
  const bar = (f0, l0, f1, l1, hw) => { const d = Math.hypot(f1 - f0, l1 - l0), nf = (-(l1 - l0) / d) * hw, nl = ((f1 - f0) / d) * hw; acc.quad(P(f0 + nf, l0 + nl), P(f1 + nf, l1 + nl), P(f1 - nf, l1 - nl), P(f0 - nf, l0 - nl), c, [0, 1, 0]); };
  const head = (f, l, df, dl) => { const d = Math.hypot(df, dl), a = df / d, b = dl / d; acc.tri(P(f + a * 0.5, l + b * 0.5), P(f - a * 0.45 - b * 0.42, l - b * 0.45 + a * 0.42), P(f - a * 0.45 + b * 0.42, l - b * 0.45 - a * 0.42), c, undefined, [0, 1, 0]); };
  const straight = kinds.has("T"), turns = ["L", "R"].filter((k) => kinds.has(k));
  bar(-1.4, 0, turns.length && !straight ? -0.1 : 0.45, 0, 0.09);
  if (straight) head(0.45, 0, 1, 0);
  for (const k of turns) { const sg = k === "L" ? -1 : 1; bar(straight ? -0.3 : -0.1, 0, straight ? 0.5 : 0.7, sg * 0.8, 0.08); head(straight ? 0.5 : 0.7, sg * 0.8, 0.8, sg * 0.8); }
}
const laneKinds = (t) => new Set(t.split(";").map((x) => (/left/.test(x) ? "L" : /right/.test(x) ? "R" : x === "through" ? "T" : "")).filter(Boolean));

// Strassen als Quad-Streifen: Gehweg, Fahrbahn, Fahrstreifenlinien (Fahrstreifen nach `lanes`), Radfahrstreifen und Radwege (rot), Pfeile nach `turn:lanes`,
// Bruecken mit Traeger und Gelaender. Hoeher klassifizierte Strassen liegen minimal hoeher (kein Z-Fighting an Kreuzungen)
export function buildRoads(ctx, f, C) {
  const walk = new Acc(), road = new Acc(), mark = new Acc(), bike = new Acc(), deck = new Acc(), segs = [];
  const wc = col(C.walk), rc = col(C.road), mc = col(C.mark), bc = col(C.bike), dc = col(C.deck);
  const LANE = 3.0, BIKE = 1.6, TRACK = 1.8;
  for (const r of ctx.roads) {
    const isWalk = WALKS.has(r.c), base = ROAD_W[r.c] || ROAD_W[r.c.replace("_link", "")] || 3.2;
    const nf = r.tl ? r.tl.split("|").length : 0, nb = r.tb ? r.tb.split("|").length : 0;
    const n = r.ln || (r.ow ? nf || 1 : base >= 5.4 ? Math.max(2, nf + (nb || 1)) : 1); // Fahrstreifen
    const bl = r.cl === "l" ? BIKE : 0, br = r.cr === "l" ? BIKE : 0;
    const w = isWalk ? (r.c === "cycleway" ? 2 : base) : Math.min(16, Math.max(base, (r.ln || 0) * LANE + bl + br));
    const lift = Math.min(0.03, w * 0.003), lo = -w / 2 + bl, hi = w / 2 - br, lw = (hi - lo) / Math.max(n, nf + nb);
    const pts = r.g.map(([lon, lat]) => f.xz(lon, lat));
    const wl = w / 2 + 1.3 + (r.cl === "t" ? TRACK : 0), wr = w / 2 + 1.3 + (r.cr === "t" ? TRACK : 0);
    let dash = 0;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i], b = pts[i + 1], dx = b[0] - a[0], dz = b[1] - a[1], d = Math.hypot(dx, dz);
      if (d < 0.05) continue;
      const ux = dx / d, uz = dz / d, ex = ux * 0.6, ez = uz * 0.6;
      const band = (acc, o0, o1, y, c) => acc.quad([a[0] - ex - uz * o0, y, a[1] - ez + ux * o0], [b[0] + ex - uz * o0, y, b[1] + ez + ux * o0], [b[0] + ex - uz * o1, y, b[1] + ez + ux * o1], [a[0] - ex - uz * o1, y, a[1] - ez + ux * o1], c, [0, 1, 0]);
      if (isWalk) { band(r.c === "cycleway" ? bike : walk, -w / 2, w / 2, 0.06 + lift, r.c === "cycleway" ? bc : wc); continue; }
      segs.push([a, b, w, ux, uz]);
      band(walk, -wl, wr, 0.05 + lift, wc);
      band(road, -w / 2, w / 2, 0.1 + lift, rc);
      if (r.cl === "t") band(bike, -w / 2 - TRACK, -w / 2 - 0.05, 0.07 + lift, bc);
      if (r.cr === "t") band(bike, w / 2 + 0.05, w / 2 + TRACK, 0.07 + lift, bc);
      const y = 0.12 + lift;
      if (bl) { band(bike, -w / 2, lo, y - 0.005, bc); band(mark, lo - 0.06, lo + 0.06, y, mc); }
      if (br) { band(bike, hi, w / 2, y - 0.005, bc); band(mark, hi - 0.06, hi + 0.06, y, mc); }
      for (let k = 1; k < n; k++) { // gestrichelte Linien zwischen den Fahrstreifen
        const o = lo + (k * (hi - lo)) / n;
        let s = 0;
        while (s < d) { const e = Math.min(d, s + 2.2); if (((dash + s) % 6) < 2.2 && e - s > 0.3) { const nx = -uz * 0.07, nz = ux * 0.07, px = -uz * o, pz = ux * o; mark.quad([a[0] + ux * s + nx + px, y, a[1] + uz * s + nz + pz], [a[0] + ux * e + nx + px, y, a[1] + uz * e + nz + pz], [a[0] + ux * e - nx + px, y, a[1] + uz * e - nz + pz], [a[0] + ux * s - nx + px, y, a[1] + uz * s - nz + pz], mc, [0, 1, 0]); } s += 2.2; }
      }
      dash += d;
    }
    // Pfeile: vorwaerts kurz vor dem Ende des Wegs (Kreuzung), rueckwaerts kurz nach dem Anfang
    for (const [txt, forward] of [[r.tl, true], [r.tb, false]]) {
      if (!txt || isWalk || pts.length < 2) continue;
      const [p, q] = forward ? [pts[pts.length - 2], pts[pts.length - 1]] : [pts[1], pts[0]], d = Math.hypot(q[0] - p[0], q[1] - p[1]);
      if (d < 10) continue;
      const ux = (q[0] - p[0]) / d, uz = (q[1] - p[1]) / d, cx = q[0] - ux * 7, cz = q[1] - uz * 7, tokens = txt.split("|"), cnt = tokens.length;
      tokens.forEach((t, i) => {
        const kinds = laneKinds(t), o = forward ? hi - (cnt - i - 0.5) * lw : hi - nf * lw - (i + 0.5) * lw, sg = forward ? 1 : -1; // o: Seitenlage in Zeichenrichtung (rechts +), auch bei den Rueckwaertspfeilen
        if (kinds.size) arrow(mark, cx - sg * uz * o, cz + sg * ux * o, ux, uz, kinds, 0.13 + lift, mc);
      });
    }
    if (r.b) sweep(deck, pts.map((p) => [p[0], 0.04, p[1]]), deckProfile((isWalk ? w : w + 2.6) / 2 + 0.2, 1.0, 0.95), dc);
  }
  // Zebrastreifen: OSM-Uebergangspunkte auf der naechsten Strasse, Balken laengs der Fahrtrichtung nebeneinander quer ueber die Fahrbahn
  for (const [lon, lat] of ctx.crossings || []) {
    const p = f.xz(lon, lat);
    let best = null;
    for (const sg of segs) {
      const [a, b, w, ux, uz] = sg, t = Math.max(0, Math.min(1, ((p[0] - a[0]) * ux + (p[1] - a[1]) * uz) / (Math.hypot(b[0] - a[0], b[1] - a[1]) || 1))), L = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const qx = a[0] + ux * t * L, qz = a[1] + uz * t * L, d = Math.hypot(p[0] - qx, p[1] - qz);
      if (d < 5 && (!best || d < best.d)) best = { d, qx, qz, w, ux, uz };
    }
    if (!best) continue;
    const { qx, qz, w, ux, uz } = best, nx = -uz, nz = ux, y = 0.14;
    for (let o = -w / 2 + 0.6; o <= w / 2 - 0.5; o += 1.0) {
      const cx = qx + nx * o, cz = qz + nz * o;
      mark.quad([cx - ux * 1.7 - nx * 0.25, y, cz - uz * 1.7 - nz * 0.25], [cx + ux * 1.7 - nx * 0.25, y, cz + uz * 1.7 - nz * 0.25], [cx + ux * 1.7 + nx * 0.25, y, cz + uz * 1.7 + nz * 0.25], [cx - ux * 1.7 + nx * 0.25, y, cz - uz * 1.7 + nz * 0.25], mc, [0, 1, 0]);
    }
  }
  return { walk: walk.geometry(), road: road.geometry(), mark: mark.geometry(), bike: bike.geometry(), deck: deck.geometry() };
}

const PAD = [0.0075, 0.004]; // Grad West/Ost und Sued/Nord um den Ausschnitt: dort liegt nur das Bahnnetz (hvv_gti: scripts/build_stations.py, NET_PAD)
const TOP = Math.fround(-0.03); // Float32 wie das Hoehenraster, sonst schlaegt der Vergleich `y === TOP` fehl

const inRing = (p, r) => { let c = false; for (let i = 0, j = r.length - 1; i < r.length; j = i++) { if ((r[i][1] > p[1]) !== (r[j][1] > p[1]) && p[0] < ((r[j][0] - r[i][0]) * (p[1] - r[i][1])) / (r[j][1] - r[i][1]) + r[i][0]) c = !c; } return c; };

// Bodenplatte als Raster. Zellen ueber offenen Gleisen unter Strassenhoehe (Einschnitt, z. B. Hbf-Fernbahn) werden zum Graben mit Waenden und Boden,
// alles andere bleibt Boden. Tunnel liegen unter der geschlossenen Platte (der Modus `Gedaempft` blendet sie aus).
export function buildSlab(b, cuts, C, cell = 6) {
  const nx = Math.ceil((b.x1 - b.x0) / cell), nz = Math.ceil((b.z1 - b.z0) / cell), h = new Float32Array(nx * nz).fill(TOP);
  const mark = (x, z, rad, y) => {
    for (let iz = Math.max(0, Math.floor((z - rad - b.z0) / cell)); iz <= Math.min(nz - 1, Math.floor((z + rad - b.z0) / cell)); iz++)
      for (let ix = Math.max(0, Math.floor((x - rad - b.x0) / cell)); ix <= Math.min(nx - 1, Math.floor((x + rad - b.x0) / cell)); ix++) {
        if (Math.hypot(b.x0 + (ix + 0.5) * cell - x, b.z0 + (iz + 0.5) * cell - z) <= rad + cell * 0.35) h[iz * nx + ix] = Math.min(h[iz * nx + ix], y);
      }
  };
  const along = (pts, rad, y) => { for (let i = 0; i < pts.length - 1; i++) { const d = Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]), n = Math.max(1, Math.ceil(d / 2.5)); for (let k = 0; k <= n; k++) mark(pts[i][0] + ((pts[i + 1][0] - pts[i][0]) * k) / n, pts[i][1] + ((pts[i + 1][1] - pts[i][1]) * k) / n, rad, y); } };
  for (const c of cuts.lines) along(c.pts, 6, c.y - 0.6);
  for (const pl of cuts.polys) {
    const xs = pl.ring.map((p) => p[0]), zs = pl.ring.map((p) => p[1]);
    for (let z = Math.min(...zs); z <= Math.max(...zs); z += cell / 2) for (let x = Math.min(...xs); x <= Math.max(...xs); x += cell / 2) if (inRing([x, z], pl.ring)) mark(x, z, 1, pl.y - 0.6);
    along([...pl.ring, pl.ring[0]], 4, pl.y - 0.6);
  }
  const acc = new Acc(), top = col(C.slab), side = col(C.slabSide), pit = col(C.trench);
  const X = (i) => Math.min(b.x1, b.x0 + i * cell), Z = (i) => Math.min(b.z1, b.z0 + i * cell), BOTTOM = -9;
  const wall = (x0, z0, x1, z1, y0, y1, want) => acc.quad([x0, y0, z0], [x1, y0, z1], [x1, y1, z1], [x0, y1, z0], side, want);
  for (let iz = 0; iz < nz; iz++) for (let ix = 0; ix < nx; ix++) {
    const y = h[iz * nx + ix], xa = X(ix), xb = X(ix + 1), za = Z(iz), zb = Z(iz + 1);
    acc.quad([xa, y, za], [xb, y, za], [xb, y, zb], [xa, y, zb], y === TOP ? top : pit, [0, 1, 0]);
    if (ix === nx - 1) wall(xb, za, xb, zb, BOTTOM, y, [1, 0, 0]); else { const o = h[iz * nx + ix + 1]; if (o !== y) wall(xb, za, xb, zb, Math.min(o, y), Math.max(o, y), [y > o ? 1 : -1, 0, 0]); }
    if (ix === 0) wall(xa, za, xa, zb, BOTTOM, y, [-1, 0, 0]);
    if (iz === nz - 1) wall(xa, zb, xb, zb, BOTTOM, y, [0, 0, 1]); else { const o = h[(iz + 1) * nx + ix]; if (o !== y) wall(xa, zb, xb, zb, Math.min(o, y), Math.max(o, y), [0, 0, y > o ? 1 : -1]); }
    if (iz === 0) wall(xa, za, xb, za, BOTTOM, y, [0, 0, -1]);
  }
  return acc.geometry();
}

export function boundsOf(model, f, wide) {
  const [w, s, e, n] = model.bbox || [model.center[0] - 0.0055, model.center[1] - 0.003, model.center[0] + 0.0055, model.center[1] + 0.003];
  const pad = wide ? PAD : [0, 0], A = f.xz(w - pad[0], n + pad[1]), B = f.xz(e + pad[0], s - pad[1]);
  return { x0: A[0], z0: A[1], x1: B[0], z1: B[1] };
}

export function buildGround(model, f, ctx, C, cuts) {
  const inner = boundsOf(model, f, false), plate = boundsOf(model, f, !!(ctx && ctx.rails));
  const green = new Acc(), water = new Acc();
  if (ctx) {
    for (const g of ctx.green) { const r = g.g.map(([lon, lat]) => f.xz(lon, lat)); cap(green, r, g.k === "wood" ? 0.045 : 0.03, col(g.k === "wood" ? C.wood : C.green)); }
    for (const g of ctx.water) cap(water, g.g.map(([lon, lat]) => f.xz(lon, lat)), 0.02, col(C.water));
  }
  return { slab: buildSlab(plate, cuts, C, plate === inner ? 6 : 8), green: green.geometry(), water: water.geometry(), bounds: inner };
}

// Bahnnetz ausserhalb des Bahnhofsausschnitts: Tunnel als Band in ihrer Tiefe (wird durch den Boden hindurch gezeichnet), offene Strecke auf dem Boden
export function buildRails(rails, f, inner, LH) {
  const inside = (p) => p[0] > inner.x0 && p[0] < inner.x1 && p[1] > inner.z0 && p[1] < inner.z1;
  const tun = [], open = [];
  for (const r of rails) {
    if (r.b && !r.t) continue; // Bruecken baut buildStation als Deck
    let run = [];
    const flush = () => { if (run.length > 1) (r.t ? tun : open).push(ribbon(run.map((p) => [p[0], r.t ? Math.max(-4, Math.min(-1, r.l || -1)) * LH : 0.1, p[1]]), r.t ? 2.4 : 2.6, 1).toNonIndexed()); run = []; };
    for (const [lon, lat] of r.g) { const p = f.xz(lon, lat); if (inside(p)) flush(); else run.push(p); }
    flush();
  }
  return { tunnel: tun.length ? mergeGeometries(tun) : null, open: open.length ? mergeGeometries(open) : null };
}

// Kleinstes umschliessendes Rechteck (nach Flaeche) eines Rings: Mitte, lange Achse (ax, az), Halblaenge hl, Halbbreite hw
function obb(r) {
  let best = null;
  for (let i = 0; i < r.length; i++) {
    const a = r[i], b = r[(i + 1) % r.length], d = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (d < 0.1) continue;
    const ux = (b[0] - a[0]) / d, uz = (b[1] - a[1]) / d;
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const p of r) { const u = p[0] * ux + p[1] * uz, v = -p[0] * uz + p[1] * ux; u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v); }
    if (!best || (u1 - u0) * (v1 - v0) < best.area) best = { area: (u1 - u0) * (v1 - v0), ux, uz, u0, u1, v0, v1 };
  }
  const { ux, uz, u0, u1, v0, v1 } = best, cu = (u0 + u1) / 2, cv = (v0 + v1) / 2, o = { area: best.area, cx: cu * ux - cv * uz, cz: cu * uz + cv * ux, ax: ux, az: uz, hl: (u1 - u0) / 2, hw: (v1 - v0) / 2 };
  if (o.hw > o.hl) { [o.hl, o.hw] = [o.hw, o.hl]; o.ax = -uz; o.az = ux; }
  return o;
}

// Flaeche (Ring in [x, z]) mit Hoehe je Punkt (yf) statt fester Hoehe: Pultdach
function capY(acc, ring, yf, c) {
  const tris = THREE.ShapeUtils.triangulateShape(ring.map((p) => new THREE.Vector2(p[0], p[1])), []);
  for (const [i, j, k] of tris) acc.tri([ring[i][0], yf(ring[i]), ring[i][1]], [ring[j][0], yf(ring[j]), ring[j][1]], [ring[k][0], yf(ring[k]), ring[k][1]], c, undefined, [0, 1, 0]);
}

const COMPASS_DIR = (deg) => [Math.sin((deg * Math.PI) / 180), -Math.cos((deg * Math.PI) / 180)];
const nearOnSegment = (p, [A, B]) => { const dx = B[0] - A[0], dz = B[1] - A[1], l2 = dx * dx + dz * dz, t = l2 < 1e-6 ? 0 : Math.max(0, Math.min(1, ((p[0] - A[0]) * dx + (p[1] - A[1]) * dz) / l2)); return [A[0] + dx * t, A[1] + dz * t]; };

// Dach auf Wandhoehe top: rs gabled/hipped (First ueber der Mitte der langen Achse), pyramidal, frustum, dome (Ringe zur Mitte hin), round (Tonne), skillion (Pult).
// Nur bei annaehernd rechteckigem Grundriss (Flaeche / Umschlag-Rechteck), sonst bleibt das Dach flach: shortcut: kein Dachskelett fuer L- und U-Formen.
// Liefert false, wenn der Grundriss dafuer nicht taugt (der Aufrufer baut dann ein flaches Dach).
function pitchedRoof(acc, ring, top, b, wall, C, hh) {
  const o = obb(ring), ratio = Math.abs(area2(ring) / 2) / o.area, span = 2 * o.hw, shape = b.rs;
  const needs = { gabled: 0.75, hipped: 0.75, round: 0.75, pyramidal: 0.5, frustum: 0.5, dome: 0.5, skillion: 0 }[shape];
  if (needs === undefined || ratio < needs || ring.length > 60) return false;
  const dflt = { gabled: o.hw * 0.75, hipped: o.hw * 0.7, pyramidal: o.hw, frustum: 2, dome: o.hw * 0.85, round: o.hw * 0.4, skillion: span * 0.12 }[shape];
  const rh = b.rh ?? Math.min(Math.max(dflt, 1.2), shape === "dome" ? 14 : 8), t0 = b.hx ? Math.max(top - rh, 2.5 + (b.m || 0)) : top, roofCol = col(shape === "dome" ? C.dome : shape === "round" ? C.hall : pick(C.tiles, hh)), wallCol = wall;
  if (t0 !== top) return pitchedRoof(acc, ring, t0, { ...b, hx: 0, rh }, wall, C, hh); // `height` enthaelt das Dach: Wand endet entsprechend frueher
  const c = [o.cx, o.cz], n = ring.length, out = (p, q) => { const mx = (p[0] + q[0]) / 2 - c[0], mz = (p[1] + q[1]) / 2 - c[1], l = Math.hypot(mx, mz) || 1; return [mx / l, mz / l]; };
  prism(acc, ring, b.m || 0, top, wall, null, { uvW: 3.2, uvH: 3.2 });
  if (shape === "gabled" || shape === "hipped") {
    let { ax, az, hl, hw } = o;
    if (b.ro) { [ax, az] = [-az, ax]; [hl, hw] = [hw, hl]; } // roof:orientation=across: First quer zur langen Seite
    const r = shape === "hipped" ? Math.max(0, hl - hw) : hl, ridge = [[c[0] - ax * r, c[1] - az * r], [c[0] + ax * r, c[1] + az * r]];
    for (let i = 0; i < n; i++) {
      const p = ring[i], q = ring[(i + 1) % n], P = nearOnSegment(p, ridge), Q = nearOnSegment(q, ridge), [ox, oz] = out(p, q), gable = shape === "gabled" && Math.hypot(P[0] - Q[0], P[1] - Q[1]) < 0.05;
      if (Math.hypot(P[0] - Q[0], P[1] - Q[1]) < 0.05) acc.tri([p[0], top, p[1]], [q[0], top, q[1]], [P[0], top + rh, P[1]], gable ? wallCol : roofCol, undefined, [ox, gable ? 0 : 0.6, oz]);
      else acc.quad([p[0], top, p[1]], [q[0], top, q[1]], [Q[0], top + rh, Q[1]], [P[0], top + rh, P[1]], roofCol, [ox, 0.6, oz]);
    }
  } else if (shape === "pyramidal" || shape === "frustum" || shape === "dome") {
    const prof = shape === "pyramidal" ? [[1, 0], [0, 1]] : shape === "frustum" ? [[1, 0], [0.4, 1]] : [0, 1, 2, 3, 4].map((k) => [Math.cos((k / 4) * Math.PI / 2), Math.sin((k / 4) * Math.PI / 2)]);
    const at = (p, [sc, up]) => [c[0] + (p[0] - c[0]) * sc, top + rh * up, c[1] + (p[1] - c[1]) * sc];
    for (let s = 0; s < prof.length - 1; s++) for (let i = 0; i < n; i++) {
      const p = ring[i], q = ring[(i + 1) % n], [ox, oz] = out(p, q);
      acc.quad(at(p, prof[s]), at(q, prof[s]), at(q, prof[s + 1]), at(p, prof[s + 1]), roofCol, [ox, 0.6, oz]);
    }
    if (shape === "frustum") cap(acc, ring.map((p) => [c[0] + (p[0] - c[0]) * 0.4, c[1] + (p[1] - c[1]) * 0.4]), top + rh, roofCol);
  } else if (shape === "round") { // Tonnendach (Bahnsteighallen): Halbkreis-aehnlicher Querschnitt entlang der langen Achse
    const { ax, az, hl, hw } = b.ro ? { ax: -o.az, az: o.ax, hl: o.hw, hw: o.hl } : o, vx = -az, vz = ax, N = 7;
    const P = (k, e) => { const d = -hw + (2 * hw * k) / N; return [c[0] + ax * hl * e + vx * d, top + rh * Math.sqrt(Math.max(0, 1 - (d / hw) ** 2)), c[1] + az * hl * e + vz * d]; };
    for (let k = 0; k < N; k++) {
      acc.quad(P(k, -1), P(k, 1), P(k + 1, 1), P(k + 1, -1), roofCol, [0, 1, 0]);
      for (const e of [-1, 1]) acc.tri([c[0] + ax * hl * e, top, c[1] + az * hl * e], P(k, e), P(k + 1, e), wallCol, undefined, [ax * e, 0, az * e]);
    }
  } else { // skillion
    const [dx, dz] = b.rd != null ? COMPASS_DIR(b.rd) : [-o.az * (hh < 0.5 ? 1 : -1), o.ax * (hh < 0.5 ? 1 : -1)], proj = (p) => p[0] * dx + p[1] * dz, ps = ring.map(proj), p0 = Math.min(...ps), p1 = Math.max(...ps);
    const yf = (p) => top + rh * (1 - (proj(p) - p0) / Math.max(0.1, p1 - p0));
    capY(acc, ring, yf, roofCol);
    for (let i = 0; i < n; i++) { const p = ring[i], q = ring[(i + 1) % n], [ox, oz] = out(p, q); acc.quad([p[0], top, p[1]], [q[0], top, q[1]], [q[0], yf(q), q[1]], [p[0], yf(p), p[1]], wallCol, [ox, 0, oz]); }
  }
  return true;
}

export function buildBuildings(ctx, f, C) {
  const acc = new Acc();
  for (const b of ctx.buildings) {
    const ring = open(b.g.map(([lon, lat]) => f.xz(lon, lat)));
    const h = Math.max(3, b.h || 8), m = b.m || 0, hh = hash(ring[0][0], ring[0][1]);
    const wall = col(pick(C.walls, hh)).multiplyScalar(0.92 + 0.16 * hash(hh, 3));
    if (b.rs && ring.length >= 3 && pitchedRoof(acc, ring, h, { ...b, m }, wall, C, hh)) continue;
    // Fassade nur wenn das Gebaeude hoch genug fuer ein Fenstergeschoss ist; Dach etwas abgesetzt
    prism(acc, ring, m, h, wall, col(C.roof), { uvW: 3.2, uvH: 3.2 });
  }
  return acc.geometry();
}

// Baumpunkte: aus OSM plus ein lockerer Bestand in Waldflaechen ([x, z] oder [x, z, 1] fuer Nadelbaeume); die Modelle setzt makeTrees()
export function treePoints(ctx, f, bounds) {
  const out = ctx.trees.map(([lon, lat, needle]) => (needle ? [...f.xz(lon, lat), 1] : f.xz(lon, lat)));
  const inside = (p, r) => { let c = false; for (let i = 0, j = r.length - 1; i < r.length; j = i++) { if ((r[i][1] > p[1]) !== (r[j][1] > p[1]) && p[0] < ((r[j][0] - r[i][0]) * (p[1] - r[i][1])) / (r[j][1] - r[i][1]) + r[i][0]) c = !c; } return c; };
  let extra = 0;
  for (const g of ctx.green) {
    if (extra > 900) break;
    const r = g.g.map(([lon, lat]) => f.xz(lon, lat)), xs = r.map((p) => p[0]), zs = r.map((p) => p[1]);
    const step = g.k === "wood" ? 7 : 11;
    for (let x = Math.min(...xs); x < Math.max(...xs); x += step) for (let z = Math.min(...zs); z < Math.max(...zs); z += step) {
      const p = [x + (hash(x, z) - 0.5) * step * 0.8, z + (hash(z, x) - 0.5) * step * 0.8];
      if (hash(x * 3, z * 5) < (g.k === "wood" ? 0.8 : 0.25) && inside(p, r)) { out.push(g.k === "wood" && hash(x, z * 9) < 0.3 ? [...p, 1] : p); extra++; }
    }
  }
  return out;
}

// ---------- Modelle (scripts/build_models.mjs) ----------
// Die GLB tragen je Rolle ein Material (bark, foliage, metal, wood, glow, ...) mit Platzhalterfarbe; Farben und Licht kommen von hier
const ROLE_MAT = {
  bark: (C) => new THREE.MeshStandardMaterial({ color: C.trunk, roughness: 0.9 }),
  foliage: () => new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.85 }), // Farbe je Instanz
  metal: (C) => new THREE.MeshStandardMaterial({ color: C.pole, roughness: 0.6, metalness: 0.3 }),
  wood: (C) => new THREE.MeshStandardMaterial({ color: C.wood2, roughness: 0.8 }),
  dark: () => new THREE.MeshStandardMaterial({ color: 0x2d3138, roughness: 0.7 }),
  glow: (C, dark) => new THREE.MeshBasicMaterial({ color: dark ? 0xffd9a0 : 0xf2efe6, fog: false }),
  red: () => new THREE.MeshBasicMaterial({ color: 0xff4640 }), amber: () => new THREE.MeshBasicMaterial({ color: 0xffc83a }), green: () => new THREE.MeshBasicMaterial({ color: 0x36d36f }),
};

// props: { "tree-broad": [{ role, geo }, ...], ... } (station.js laedt die GLB). Instanzen von Modell `name` an list = [[x, z, ...], ...]; fn(p) -> { yaw, scale: [x, y, z], tint? }
function instances(props, name, list, fn, C, dark) {
  const parts = props[name], out = [], m = new THREE.Matrix4(), q = new THREE.Quaternion(), pos = new THREE.Vector3(), sc = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0);
  if (!parts || !list.length) return out;
  for (const { role, geo } of parts) {
    const mesh = new THREE.InstancedMesh(geo, (ROLE_MAT[role] || ROLE_MAT.metal)(C, dark), list.length);
    list.forEach((p, i) => {
      const o = fn(p);
      q.setFromAxisAngle(up, o.yaw); pos.set(p[0], 0.03, p[1]); sc.set(...o.scale); m.compose(pos, q, sc);
      mesh.setMatrixAt(i, m);
      if (role === "foliage" && o.tint) mesh.setColorAt(i, o.tint);
    });
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.castShadow = role === "foliage" || role === "bark";
    out.push(mesh);
  }
  return out;
}

// Baeume: nah (ca. 400 Dreiecke) bis farAt Meter von der Bahnhofsmitte, darueber hinaus die Fernstufe (ca. 100)
export function makeTrees(props, points, C, farAt = 140) {
  const out = [], tint = new THREE.Color();
  const kinds = { "tree-broad": [], "tree-broad-far": [], "tree-conifer": [], "tree-conifer-far": [] };
  for (const p of points) kinds[`tree-${p[2] ? "conifer" : "broad"}${Math.hypot(p[0], p[1]) > farAt ? "-far" : ""}`].push(p);
  for (const [name, list] of Object.entries(kinds)) {
    const palette = name.includes("conifer") ? C.conifers || C.crowns : C.crowns;
    out.push(...instances(props, name, list, ([x, z]) => {
      const h = hash(x, z), s = 1.4 + h * 1.5;
      return { yaw: h * 6.28, scale: [s * (0.85 + h * 0.4), s * (0.9 + hash(h, 2) * 0.3), s * (0.85 + hash(h, 1) * 0.4)], tint: tint.set(pick(palette, hash(x, 7))).offsetHSL((hash(z, 3) - 0.5) * 0.03, 0, (hash(z, 11) - 0.5) * 0.09) };
    }, C, false));
  }
  return out;
}

// Strassenmoebel aus OSM-Punkten: Laternen (leuchtender Kopf), Baenke, Ampeln
export function makeFixtures(props, ctx, f, C, dark) {
  const out = [];
  for (const [kind, name] of [["lamps", "lamp"], ["benches", "bench"], ["signals", "signal"]]) {
    out.push(...instances(props, name, (ctx[kind] || []).map(([lon, lat]) => f.xz(lon, lat)), ([x, z]) => ({ yaw: hash(x, z) * 6.28, scale: [1, 1, 1] }), C, dark));
  }
  return out;
}

// ---------- Bahnhofsebenen ----------
// Gleis: Das OSM-Modell liefert je Gleis einen Streifenring (Hinweg + Rueckweg); die Mittellinie ist der Mittelpunkt gegenueberliegender Punkte
function centerline(ring) {
  const r = open(ring), n = r.length, out = [];
  if (n < 4) return r;
  for (let i = 0; i < n / 2; i++) { const a = r[i], b = r[n - 1 - i]; out.push([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]); }
  return out;
}

// Teile eines Linienzugs ausserhalb des Rechtecks b, genau an dessen Rand abgeschnitten (Liang-Barsky)
function outside(pts, b) {
  const runs = [], isIn = (p) => p[0] > b.x0 && p[0] < b.x1 && p[1] > b.z0 && p[1] < b.z1;
  let run = [];
  pts.forEach((p, i) => {
    if (i > 0) {
      const a = pts[i - 1], dx = p[0] - a[0], dz = p[1] - a[1];
      let t0 = 0, t1 = 1;
      for (const [q, r] of [[-dx, a[0] - b.x0], [dx, b.x1 - a[0]], [-dz, a[1] - b.z0], [dz, b.z1 - a[1]]]) {
        if (q === 0) { if (r < 0) t1 = -1; continue; }
        if (q < 0) t0 = Math.max(t0, r / q); else t1 = Math.min(t1, r / q);
      }
      if (t0 < t1) {
        if (t0 > 0) run.push([a[0] + dx * t0, a[1] + dz * t0]);
        if (run.length > 1) runs.push(run);
        run = t1 < 1 ? [[a[0] + dx * t1, a[1] + dz * t1]] : [];
      }
    }
    if (!isIn(p)) run.push(p);
  });
  if (run.length > 1) runs.push(run);
  return runs;
}

export function buildStation(model, f, LH, C, rails) {
  const groups = new Map(); // Ebenenschluessel -> {kind -> Acc}
  const levels = model.levels;
  const key = (l) => levels.reduce((best, v) => (Math.abs(v - l) < Math.abs(best - l) ? v : best), levels[0]);
  const at = (l) => { const k = key(l); if (!groups.has(k)) groups.set(k, {}); return groups.get(k); };
  const get = (g, kind) => g[kind] || (g[kind] = new Acc());
  const cMode = { S: col(C.S), U: col(C.U), R: col(C.R), "?": col(C["?"]) };
  const tracks = [], floors = [], elevated = [];
  for (const ft of model.features.features) {
    const p = ft.properties, k = p.k, l = p.l ?? 0, ring = ft.geometry.coordinates[0].map(([lon, lat]) => f.xz(lon, lat)), y = l * LH, g = at(l);
    if (k === "floor") {
      prism(get(g, "floor:" + (p.m || "?")), ring, y - 0.7, y + 0.15, cMode[p.m] || cMode["?"], cMode[p.m] || cMode["?"]);
      floors.push({ ring: open(ring), l, y });
      if (y >= 1.5) elevated.push({ ring, l, y }); // Bahnsteig in der Luft: Traeger und Stuetzen darunter
      // gelbe Bahnsteigkante entlang des Umrisses (Sicherheitslinie)
      const e = get(g, "edge"), r = open(ring);
      for (let i = 0; i < r.length; i++) beam(e, r[i], r[(i + 1) % r.length], 0.38, y + 0.15, y + 0.19, col(C.edge));
    } else if (k === "walk") {
      prism(get(g, "walk"), ring, y - 0.3, y, col(C.wp), col(C.wp));
      if (p.br && y >= 1.5) { // Fussgaengerbruecke: Traeger und Gelaender rundum, ohne Stuetzen (sie quert meist Strasse oder Gleise)
        const r = open(ring), bg = get(g, "bridge"), dc = col(C.deck);
        prism(bg, r, y - 1.0, y - 0.3, dc, dc);
        for (let i = 0; i < r.length; i++) beam(bg, r[i], r[(i + 1) % r.length], 0.12, y, y + 0.95, dc);
      }
    }
    else if (k === "room") prism(get(g, "room"), ring, y, y + 2.6, col(C.room), col(C.room));
    else if (k === "step") prism(get(g, "step"), ring, y - 0.35, y, col(C.step), col(C.stepTop));
    else if (k === "esc") prism(get(g, "esc"), ring, y - 0.35, y, col(C.esc), col(C.escTop));
    else if (k === "lift") prism(get(g, "lift"), ring, y, p.h != null ? Math.max(y + 2.4, p.h * LH + 2.4) : y + 2.6, col(C.lift), col(C.lift));
    else if (k === "track") {
      const c = centerline(ring);
      if (c.length > 1) tracks.push({ l, y, c, tn: !!p.tn, br: p.br, em: p.em });
    }
  }
  // Hochbahn nach Parchment (decks.js): offene Gleise in der Luft und ihre Bruecken im Bahnnetz ausserhalb werden zu durchgehenden Decks
  // mit Rampen zum Boden, Bruestung und Pfeilerjochen (Damm bei embankment=yes). Am Bahnsteig bleibt das Deck auf Ebenenhoehe.
  const inner = boundsOf(model, f, false), wide = boundsOf(model, f, true), pieces = [], outer = new Acc();
  const high = floors.filter((fl) => fl.y >= 1.5);
  const ringDist = (p, r) => Math.min(...r.map((a, i) => { const q = nearOnSegment(p, [a, r[(i + 1) % r.length]]); return Math.hypot(q[0] - p[0], q[1] - p[1]); }));
  tracks.forEach((t, ti) => {
    if (t.tn || t.y < 1.5) return;
    const lv = key(t.l), fl = high.filter((x) => key(x.l) === lv), pin = (p) => (fl.some((x) => inRing(p, x.ring) || ringDist(p, x.ring) < 5) ? t.y : 0);
    pieces.push({ kind: t.em && !t.br ? "dam" : "rail", width: 4.6, rows: t.c.map((p, i) => ({ p, h: t.y, pin: pin(p), src: [ti, i], lv })) });
  });
  for (const r of rails || []) {
    if (!r.b || r.t) continue;
    for (const run of outside(r.g.map(([lon, lat]) => f.xz(lon, lat)), inner)) pieces.push({ kind: "rail", width: 4.6, rows: run.map((p) => ({ p, h: Math.max(1, r.l || 0) * LH, pin: 0 })) });
  }
  const cut = (p) => p[0] < wide.x0 + 20 || p[0] > wide.x1 - 20 || p[1] < wide.z0 + 20 || p[1] > wide.z1 - 20; // dort enden die Daten, nicht die Bruecke
  const decks = chains(pieces, cut, 2.5).map((chain) => ({ chain, ...solve(chain) })), opens = joinNeighbours(decks), trackZ = new Map();
  const deckCols = { surface: col(C.openLine), concrete: col(C.deck), parapet: col(C.deck).offsetHSL(0, 0, 0.06), dam: col(C.dam) };
  decks.forEach(({ chain, z }, i) => {
    const lvs = chain.rows.filter((r) => r.src).map((r) => r.lv);
    deckMesh(lvs.length ? get(at(Math.max(...lvs)), "bridge") : outer, chain, z, deckCols, opens[i]);
    chain.rows.forEach((r, j) => { if (r.src) (trackZ.get(r.src[0]) || trackZ.set(r.src[0], []).get(r.src[0]))[r.src[1]] = z[j]; });
  });
  // Gleise: Schotterband mit Schwellen-Textur und zwei Schienen, auf Decks in deren Hoehe
  const out = new Map();
  const trackGeo = new Map();
  const tunnelCol = col(C.tunnel), railCol = col(C.rail);
  tracks.forEach((t, ti) => {
    const g = at(t.l);
    const rails = get(g, "rail");
    if (t.tn) { // Tunnelroehre: zwei Waende und eine Decke um das Gleis (durchscheinend), damit man Tunnel von offener Strecke unterscheidet
      const sh = get(g, "tunnel");
      for (let i = 0; i < t.c.length - 1; i++) {
        const a = t.c[i], b = t.c[i + 1], dx = b[0] - a[0], dz = b[1] - a[1], d = Math.hypot(dx, dz);
        if (d < 0.05) continue;
        const nx = (-dz / d) * 3.1, nz = (dx / d) * 3.1, y0 = t.y, y1 = t.y + 5.4;
        sh.quad([a[0] + nx, y0, a[1] + nz], [b[0] + nx, y0, b[1] + nz], [b[0] + nx, y1, b[1] + nz], [a[0] + nx, y1, a[1] + nz], tunnelCol);
        sh.quad([a[0] - nx, y0, a[1] - nz], [b[0] - nx, y0, b[1] - nz], [b[0] - nx, y1, b[1] - nz], [a[0] - nx, y1, a[1] - nz], tunnelCol);
        sh.quad([a[0] + nx, y1, a[1] + nz], [b[0] + nx, y1, b[1] + nz], [b[0] - nx, y1, b[1] - nz], [a[0] - nx, y1, a[1] - nz], tunnelCol);
      }
    }
    const zs = trackZ.get(ti) || [];
    // An einer Verbindungsstelle faellt ein Punkt weg (er liegt auf dem Nachbarstueck): Hoehe vom naechsten Punkt
    const ys = t.c.map((_, i) => { for (let k = 0; k < t.c.length; k++) for (const j of [i - k, i + k]) if (zs[j] !== undefined) return zs[j]; return t.y; });
    const pts = t.c.map((p, i) => [p[0], ys[i], p[1]]);
    for (const s of [-0.72, 0.72]) sweep(rails, pts, [[s - 0.045, 0.02], [s + 0.045, 0.02], [s + 0.045, 0.2], [s - 0.045, 0.2]], railCol);
    const lk = key(t.l) + (t.tn ? "|T" : "|O");
    if (!trackGeo.has(lk)) trackGeo.set(lk, []);
    trackGeo.get(lk).push(ribbon(pts.map((p) => [p[0], p[1] + 0.02, p[2]]), 3.4, 0.65));
  });
  const deckCol = col(C.deck);
  for (const { ring, l, y } of elevated) {
    const r = open(ring), acc = get(at(l), "bridge"), xs = r.map((p) => p[0]), zs = r.map((p) => p[1]);
    prism(acc, r, y - 1.5, y - 0.7, deckCol, deckCol);
    let n = 0;
    for (let z = Math.min(...zs) + 3; z < Math.max(...zs) && n < 200; z += 9) for (let x = Math.min(...xs) + 3; x < Math.max(...xs) && n < 200; x += 9) {
      if (!inRing([x, z], r)) continue;
      n++; prism(acc, [[x - 0.4, z - 0.4], [x + 0.4, z - 0.4], [x + 0.4, z + 0.4], [x - 0.4, z + 0.4]], -0.2, y - 1.5, deckCol, deckCol);
    }
  }
  for (const [k, g] of groups) {
    const kinds = {};
    for (const [kind, acc] of Object.entries(g)) if (!acc.empty) kinds[kind] = acc.geometry();
    for (const [suffix, kind] of [["|O", "ballast"], ["|T", "ballastT"]]) { const tg = trackGeo.get(k + suffix); if (tg) kinds[kind] = mergeGeometries(tg.map((x) => x.toNonIndexed())); }
    out.set(k, kinds);
  }
  return { levels: out, tracks, floors, outer: outer.empty ? null : outer.geometry() };
}
