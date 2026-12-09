// Bruecken und Viadukte als durchgehende Decks: Stuecke zu Ketten verbinden, Hoehenprofil loesen, Platte, Bruestung und Pfeilerjoche bauen.
// Portiert aus Parchment (https://github.com/alexwohlbruck/parchment, web/src/lib/map-decks/decks.ts, Stand 0ed2275),
// Copyright (c) 2024 Alex Wohlbruck, Apache License 2.0 mit Commons Clause (vendor/parchment/LICENSE): nutzen ja, verkaufen nein.
// Geaendert: lokale Meter [x, z] statt Web-Mercator, ebener Boden (y = 0), Zielhoehe je Punkt statt OSM-layer (Ebene * Ebenenabstand),
// Mindesthoehe an Bahnsteigen; ohne Kacheln, Strassenkanten, Endkappen und Fugen. Damm (embankment) als Boeschung statt Pfeilern.

export const MAX_GRADE = 0.06, LAYER_CLEARANCE = 6, VERTICAL_CURVE = 90;
export const SLAB = 0.8, PARAPET = 0.9, COLUMN = 0.55, COLUMN_SIDES = 8, BENT = 11, CAP = 0.7;
export const PIER_SPACING = 28, PIER_MIN = 2.5, FOOTING = 0.5, BOX_MIN = 1, PARAPET_RUN = 15;

const near = (a, b, tol) => Math.abs(a[0] - b[0]) < tol && Math.abs(a[1] - b[1]) < tol;

// Ob zwei an rows[at] verbundene Linien dort umkehren (Weiche): dann nicht verbinden
function folds(pts, at) {
  const [a, b, c] = [pts[at - 1], pts[at], pts[at + 1]];
  if (!a || !c) return false;
  return (b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1]) < 0;
}

// Stuecke { rows: [{ p: [x, z], h: Zielhoehe, pin: Mindesthoehe, src }], width, kind } Ende an Ende zu Ketten verbinden.
// Ein Ende liegt am Boden, ausser es beruehrt ein anderes Deck oder wurde am Rand der Daten abgeschnitten (cut).
export function chains(pieces, cut, tol) {
  const open = pieces.map((p) => ({ ...p, rows: p.rows.slice() }));
  const joined = [];
  while (open.length) {
    const c = open.pop();
    for (let grew = true; grew;) {
      grew = false;
      for (let i = 0; i < open.length; i++) {
        const o = open[i];
        if (o.kind !== c.kind) continue;
        const head = c.rows[0].p, tail = c.rows[c.rows.length - 1].p, first = o.rows[0].p, last = o.rows[o.rows.length - 1].p;
        let rows = null, at = 0;
        if (near(tail, first, tol)) { rows = [...c.rows, ...o.rows.slice(1)]; at = c.rows.length - 1; }
        else if (near(tail, last, tol)) { rows = [...c.rows, ...o.rows.slice().reverse().slice(1)]; at = c.rows.length - 1; }
        else if (near(head, last, tol)) { rows = [...o.rows, ...c.rows.slice(1)]; at = o.rows.length - 1; }
        else if (near(head, first, tol)) { rows = [...o.rows.slice().reverse(), ...c.rows.slice(1)]; at = o.rows.length - 1; }
        if (rows && !folds(rows.map((r) => r.p), at)) { c.rows = rows; c.width = Math.max(c.width, o.width); open.splice(i, 1); grew = true; break; }
      }
    }
    joined.push(c);
  }
  const elsewhere = (p, self) => joined.some((o, j) => j !== self && o.rows.some((r) => near(p, r.p, tol)));
  return joined.map((c, id) => ({ ...c, points: c.rows.map((r) => r.p), grounded: [c.rows[0].p, c.rows[c.rows.length - 1].p].map((p) => !cut(p) && !elsewhere(p, id)) }));
}

export function along(pts) {
  const out = [0];
  for (let i = 1; i < pts.length; i++) out.push(out[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  return out;
}

// Niedrigstes konkaves Profil auf oder ueber `lower` durch dessen ersten und letzten Wert: Kuppen, keine Senken
export function arch(d, lower) {
  const hull = [];
  for (let i = 0; i < lower.length; i++) {
    while (hull.length >= 2) {
      const a = hull[hull.length - 2], b = hull[hull.length - 1];
      if ((d[b] - d[a]) * (lower[i] - lower[a]) - (lower[b] - lower[a]) * (d[i] - d[a]) < 0) break;
      hull.pop();
    }
    hull.push(i);
  }
  let k = 0;
  return d.map((s) => {
    while (k < hull.length - 2 && d[hull[k + 1]] < s) k++;
    const a = hull[k], b = hull[Math.min(k + 1, hull.length - 1)];
    return a === b ? lower[a] : lower[a] + ((lower[b] - lower[a]) * (s - d[a])) / (d[b] - d[a] || 1);
  });
}

// Profil in Kuppen von `span` Metern ausrunden, nie unter `floor`; die Enden bleiben, eine gerade Steigung bleibt gerade
export function smooth(z, d, floor, span = VERTICAL_CURVE) {
  const n = z.length, total = d[n - 1] ?? 0;
  let lo = 0;
  return z.map((_, i) => {
    const half = Math.min(span / 2, d[i], total - d[i]);
    if (half <= 0) return z[i];
    while (d[i] - d[lo] >= half) lo++;
    let sum = 0, weight = 0;
    for (let k = lo; k < n && d[k] - d[i] < half; k++) { const w = half - Math.abs(d[k] - d[i]); sum += z[k] * w; weight += w; }
    return Math.max(sum / weight, floor[i]);
  });
}

// Deckhoehe je Punkt: Enden am Boden sitzen auf 0, die anderen bleiben oben; dazwischen ein Bogen ueber den Zielhoehen, von jedem Bodenende
// hoechstens MAX_GRADE steil. Bahnsteige (pin) halten ihre Hoehe; reicht die Strecke bis zum Bodenende dafuer nicht, wird die Rampe steiler.
export function solve(chain) {
  const rows = chain.rows, n = rows.length, d = along(chain.points), total = d[n - 1] || 1, [g0, g1] = chain.grounded;
  const lower = rows.map((r) => r.h);
  const za = g0 ? 0 : lower[0], zb = g1 ? 0 : lower[n - 1];
  lower[0] = za; lower[n - 1] = zb;
  let grade = MAX_GRADE;
  rows.forEach((r, i) => {
    if (!r.pin) return;
    if (g0) grade = Math.max(grade, r.pin / Math.max(d[i], 1));
    if (g1) grade = Math.max(grade, r.pin / Math.max(total - d[i], 1));
  });
  const tent = d.map((s) => rows.reduce((m, r, j) => (r.pin ? Math.max(m, r.pin - grade * Math.abs(s - d[j])) : m), 0));
  const z = arch(d, lower).map((v, i) => {
    if (g0) v = Math.min(v, za + grade * d[i]);
    if (g1) v = Math.min(v, zb + grade * (total - d[i]));
    return Math.max(v, za + ((zb - za) * d[i]) / total, tent[i], 0);
  });
  return { d, z: smooth(z, d, tent) };
}

export function heightAt(d, z, at) {
  if (at <= 0) return z[0];
  for (let i = 1; i < d.length; i++) if (at <= d[i]) return z[i - 1] + ((z[i] - z[i - 1]) * (at - d[i - 1])) / (d[i] - d[i - 1] || 1);
  return z[z.length - 1];
}

// Wo q neben einer Linie liegt: Abstand, Seite (links wie in deckMesh), ob neben einem Segment statt hinter einem Ende, Segment und t
function beside(pts, q) {
  let best = { distance: Infinity, left: true, alongside: false, segment: 1, t: 0 };
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], dx = b[0] - a[0], dz = b[1] - a[1];
    const raw = ((q[0] - a[0]) * dx + (q[1] - a[1]) * dz) / (dx * dx + dz * dz || 1), t = Math.max(0, Math.min(1, raw));
    const distance = Math.hypot(a[0] + dx * t - q[0], a[1] + dz * t - q[1]);
    if (distance < best.distance) best = { distance, left: (q[0] - a[0]) * -dz + (q[1] - a[1]) * dx > 0, alongside: (raw >= 0 || i > 1) && (raw <= 1 || i < pts.length - 1), segment: i, t };
  }
  return best;
}

const boxOf = (pts, m) => pts.reduce((b, p) => [Math.min(b[0], p[0] - m), Math.min(b[1], p[1] - m), Math.max(b[2], p[0] + m), Math.max(b[3], p[1] + m)], [Infinity, Infinity, -Infinity, -Infinity]);
const meets = (a, b) => a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];

// Decks Seite an Seite als eines: wo eine Kante bis auf `gap` an ein anderes Deck gleicher Hoehe reicht, nehmen beide die hoehere Hoehe
// und verlieren die Bruestung dazwischen. Liefert je Deck [links offen[], rechts offen[]] je Punkt.
export function joinNeighbours(decks, gap = 1.5, step = 1.5) {
  const open = decks.map(({ chain }) => [chain.points.map(() => false), chain.points.map(() => false)]);
  const boxes = decks.map(({ chain }) => boxOf(chain.points, chain.width / 2 + gap));
  decks.forEach((A, a) => decks.forEach((B, b) => {
    if (a === b || A.chain.kind !== B.chain.kind || !meets(boxes[a], boxes[b])) return;
    const reach = A.chain.width / 2 + B.chain.width / 2 + gap;
    A.chain.points.forEach((p, i) => {
      const nb = beside(B.chain.points, p);
      if (!nb.alongside || nb.distance > reach) return;
      const j = nb.segment, zb = B.z[j - 1] + (B.z[j] - B.z[j - 1]) * nb.t;
      if (Math.abs(zb - A.z[i]) > step) return;
      const q0 = B.chain.points[j - 1], q1 = B.chain.points[j], q = [q0[0] + (q1[0] - q0[0]) * nb.t, q0[1] + (q1[1] - q0[1]) * nb.t];
      open[a][beside(A.chain.points, q).left ? 0 : 1][i] = true;
      A.z[i] = Math.max(A.z[i], zb);
    });
  }));
  return open;
}

// Je Segment (Index des zweiten Punkts), ob eine Seite keine Bruestung hat: wo sie geteilt ist, und an kurzen Enden neben geteilten Stuecken
export function bareSegments(shared, d) {
  const n = d.length, out = d.map((_, i) => i > 0 && !!shared[i - 1] && !!shared[i]);
  for (let i = 1; i < n;) {
    if (out[i]) { i++; continue; }
    let j = i;
    while (j < n && !out[j]) j++;
    const touches = (i > 1 && out[i - 1]) || (j < n && out[j]), atEnd = i === 1 || j === n;
    if (touches && atEnd && d[j - 1] - d[i - 1] < PARAPET_RUN) for (let k = i; k < j; k++) out[k] = true;
    i = j;
  }
  return out;
}

// Dreiecke eines geloesten Decks in acc (stationgeo.Acc): Fahrflaeche, Platte, Bruestungen und Pfeilerjoche aus runden Stuetzen unter
// einem Querbalken (eine Stuetze je BENT Meter Breite); ein Damm bekommt Boeschungen bis zum Boden statt Platte und Pfeilern.
export function deckMesh(acc, chain, z, colors, open = [[], []]) {
  const pts = chain.points, n = pts.length, hw = chain.width / 2, d = along(pts), tangents = [];
  const sides = pts.map((p, i) => {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(n - 1, i + 1)];
    let tx = b[0] - a[0], tz = b[1] - a[1];
    const len = Math.hypot(tx, tz) || 1;
    tx /= len; tz /= len; tangents.push([tx, tz]);
    const nx = -tz, nz = tx;
    let m = 1;
    if (i > 0 && i < n - 1) { // Gehrung, gedeckelt, damit eine Kehre keinen Stachel bildet
      const l = Math.hypot(p[0] - a[0], p[1] - a[1]) || 1, ux = (p[0] - a[0]) / l, uz = (p[1] - a[1]) / l;
      m = 1 / Math.max(0.5, Math.abs(nx * -uz + nz * ux));
    }
    const at = (by) => [p[0] + nx * by * m, p[1] + nz * by * m];
    return { left: at(hw), right: at(-hw), n: [nx, nz] };
  });
  const P = (q, y) => [q[0], y, q[1]];
  const bare = [0, 1].map((s) => bareSegments(open[s], d));
  const dam = chain.kind === "dam";
  for (let i = 1; i < n; i++) {
    const s0 = sides[i - 1], s1 = sides[i], z0 = z[i - 1], z1 = z[i], up = [0, 1, 0];
    acc.quad(P(s0.left, z0), P(s0.right, z0), P(s1.right, z1), P(s1.left, z1), colors.surface, up);
    if (z0 < BOX_MIN && z1 < BOX_MIN) continue; // am Boden ist es nur Fahrweg
    const out = (s, k) => [s.n[0] * k, 0, s.n[1] * k];
    if (dam) {
      for (const [side, k] of [["left", 1], ["right", -1]]) {
        const f0 = [s0[side][0] + s0.n[0] * k * 1.5 * z0, s0[side][1] + s0.n[1] * k * 1.5 * z0], f1 = [s1[side][0] + s1.n[0] * k * 1.5 * z1, s1[side][1] + s1.n[1] * k * 1.5 * z1];
        acc.quad(P(s0[side], z0), P(s1[side], z1), P(f1, 0), P(f0, 0), colors.dam, [s0.n[0] * k, 1, s0.n[1] * k]);
      }
      continue;
    }
    acc.quad(P(s0.left, z0), P(s1.left, z1), P(s1.left, z1 - SLAB), P(s0.left, z0 - SLAB), colors.concrete, out(s0, 1));
    acc.quad(P(s0.right, z0), P(s1.right, z1), P(s1.right, z1 - SLAB), P(s0.right, z0 - SLAB), colors.concrete, out(s0, -1));
    acc.quad(P(s0.left, z0 - SLAB), P(s1.left, z1 - SLAB), P(s1.right, z1 - SLAB), P(s0.right, z0 - SLAB), colors.concrete, [0, -1, 0]);
    for (const [side, k, si] of [["left", 1, 0], ["right", -1, 1]]) { // Bruestung 0,3 m stark
      if (bare[si][i]) continue;
      const a0 = s0[side], a1 = s1[side], i0 = [a0[0] - s0.n[0] * k * 0.3, a0[1] - s0.n[1] * k * 0.3], i1 = [a1[0] - s1.n[0] * k * 0.3, a1[1] - s1.n[1] * k * 0.3];
      acc.quad(P(a0, z0), P(a1, z1), P(a1, z1 + PARAPET), P(a0, z0 + PARAPET), colors.parapet, out(s0, k));
      acc.quad(P(i0, z0), P(i1, z1), P(i1, z1 + PARAPET), P(i0, z0 + PARAPET), colors.parapet, out(s0, -k));
      acc.quad(P(a0, z0 + PARAPET), P(a1, z1 + PARAPET), P(i1, z1 + PARAPET), P(i0, z0 + PARAPET), colors.parapet, up);
    }
  }
  if (dam) return;
  const total = d[n - 1];
  for (let at = PIER_SPACING / 2; at < total; at += PIER_SPACING) {
    const top = heightAt(d, z, at) - SLAB, bottom = -FOOTING;
    if (top - bottom < PIER_MIN + FOOTING) continue;
    let k = 1;
    while (k < n - 1 && d[k] < at) k++;
    const t = (at - d[k - 1]) / (d[k] - d[k - 1] || 1), [tx, tz] = tangents[k];
    const cx = pts[k - 1][0] + (pts[k][0] - pts[k - 1][0]) * t, cz = pts[k - 1][1] + (pts[k][1] - pts[k - 1][1]) * t;
    const across = (m) => [cx - tz * m, cz + tx * m];
    const columns = Math.max(1, Math.round(chain.width / BENT)), reach = Math.max(0, hw - COLUMN * 2);
    for (let c = 0; c < columns; c++) {
      const [px, pz] = across(columns > 1 ? -reach + (2 * reach * c) / (columns - 1) : 0);
      for (let e = 0; e < COLUMN_SIDES; e++) {
        const a0 = (e / COLUMN_SIDES) * 2 * Math.PI, a1 = ((e + 1) / COLUMN_SIDES) * 2 * Math.PI, am = (a0 + a1) / 2;
        const [ax, az, bx, bz] = [Math.cos(a0), Math.sin(a0), Math.cos(a1), Math.sin(a1)].map((v) => v * COLUMN);
        acc.quad([px + ax, bottom, pz + az], [px + bx, bottom, pz + bz], [px + bx, top, pz + bz], [px + ax, top, pz + az], colors.concrete, [Math.cos(am), 0, Math.sin(am)]);
      }
    }
    const half = Math.max(COLUMN, hw - 0.4), fx = tx * (CAP / 2), fz = tz * (CAP / 2), e0 = across(-half), e1 = across(half);
    const corners = [[e0[0] - fx, e0[1] - fz], [e1[0] - fx, e1[1] - fz], [e1[0] + fx, e1[1] + fz], [e0[0] + fx, e0[1] + fz]];
    const mid = [(e0[0] + e1[0]) / 2, (e0[1] + e1[1]) / 2];
    for (let c = 0; c < 4; c++) {
      const a = corners[c], b = corners[(c + 1) % 4], ox = (a[0] + b[0]) / 2 - mid[0], oz = (a[1] + b[1]) / 2 - mid[1];
      acc.quad(P(a, top - CAP), P(b, top - CAP), P(b, top), P(a, top), colors.concrete, [ox, 0, oz]);
    }
    acc.quad(P(corners[0], top - CAP), P(corners[1], top - CAP), P(corners[2], top - CAP), P(corners[3], top - CAP), colors.concrete, [0, -1, 0]);
  }
}
