// Bahnhof in 3D (three.js): Umgebung, Ebenen, Gleise mit S-Bahn-Zuegen und der Umsteigeweg als Band mit Pfeilen.
// Fuer das Handy gebaut: der Weg ist immer sichtbar (auch durch Boeden hindurch), Ebenen ausserhalb der Route sind ausgeblendet,
// Start und Ziel sind Leuchtsaeulen, der Rundgang fliegt Schritt fuer Schritt mit und nennt jeden Abschnitt gross am oberen Rand.
// Modell: /stations/<id>.json + .ctx.json (hvv_gti/planer/stationmap.py, stationctx.py), Zug: /models/et490.glb. Geometrie: stationgeo.js.
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import * as G from "./stationgeo.js";

const $ = (id) => document.getElementById(id);
const query = new URLSearchParams(location.search);
const dark = matchMedia("(prefers-color-scheme: dark)").matches;
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => location.reload());
const still = query.has("still"); // ?still: keine Animation (Screenshots, Tests)
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches || still;
const coarse = matchMedia("(pointer: coarse)").matches;
document.documentElement.dataset.scene = dark ? "dark" : "light";

const C = dark
  ? { sky: "#10131b", slab: "#1d212b", slabSide: "#12151c", road: "#2f333e", walk: "#464b5a", mark: "#8d93a6", green: "#2b4a37", wood: "#223e2d", water: "#23405a",
      walls: ["#3b3e4c", "#343848", "#403d48", "#2f3441", "#3a4048"], roof: "#262a35", crowns: ["#2f5c3f", "#3a6b49", "#295239"], trunk: "#4a3a30",
      S: "#25a866", U: "#3a8ee6", R: "#d95a54", "?": "#7d909a", wp: "#58607a", room: "#3d5766", step: "#cf9a22", stepTop: "#f0bb3d", esc: "#d9702a", escTop: "#ff9448", lift: "#4fc3cb",
      edge: "#ffd23f", rail: "#aeb4bf", from: "#2fd27e", to: "#ff4d5e", trench: "#15171d", tunnel: "#6fb8e0", tunnelLine: "#59b6ee", openLine: "#4a4f5d",
      pole: "#7c8394", wood2: "#6b4f3a", conifers: ["#26543a", "#2d6244", "#214a33"],
      bike: "#8c4543", deck: "#555a66", dam: "#2f4a38", tiles: ["#4d3535", "#433a3a", "#3a3d45", "#4a3d36"], dome: "#3d6c5e", hall: "#566170" }
  : { sky: "#cfe3ee", slab: "#e9eeeb", slabSide: "#b9c3bf", road: "#8a919b", walk: "#d9ddd8", mark: "#f4f4ef", green: "#8cc17a", wood: "#6aa35f", water: "#8cc4e2",
      walls: ["#e7e0d4", "#ddd4c6", "#d3d9de", "#e4d0c1", "#d9d5d0"], roof: "#9ba4aa", crowns: ["#4f9a58", "#5fae62", "#3f8a4c"], trunk: "#7a6150",
      S: "#1f9a5a", U: "#2f7fd1", R: "#c4413b", "?": "#7a8c94", wp: "#aab6bd", room: "#b9c9cb", step: "#d49a1c", stepTop: "#f2b92e", esc: "#d96d1c", escTop: "#ff8a3d", lift: "#33b3bb",
      edge: "#ffcf2e", rail: "#cdd2d8", from: "#18b866", to: "#f0364a", trench: "#6e6b66", tunnel: "#2f87c4", tunnelLine: "#1f78c8", openLine: "#6f7580",
      pole: "#59616b", wood2: "#9b6e46", conifers: ["#2f7048", "#3a7f52", "#28603c"],
      bike: "#c4604f", deck: "#b7bcc0", dam: "#7fa66d", tiles: ["#b0654f", "#9a5a48", "#7d7f84", "#8a5f4f"], dome: "#79b19b", hall: "#a9b6bd" };

const MODE_NAME = { S: "S-Bahn", U: "U-Bahn", R: "Regional/Fern", "?": "Bahnsteig" };
const MODE_ORDER = { U: 0, S: 1, R: 2, "?": 3 };
const fmtLevel = (l) => String(l).replace("-", "−");
const mmss = (s) => (s >= 60 ? `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s` : `${s} s`);
const el = (tag, text, cls) => { const n = document.createElement(tag); if (text !== undefined) n.textContent = text; if (cls) n.className = cls; return n; };

// ---------- Renderer, Szene, Kamera ----------
const canvas = $("gl");
let renderer;
try { renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" }); }
catch (e) { $("note").textContent = "Dieses Gerät oder dieser Browser kann kein WebGL. Die 3D-Ansicht ist hier nicht verfügbar."; throw e; }
renderer.setPixelRatio(Math.min(devicePixelRatio || 1, coarse ? 2 : 1.5));
renderer.toneMapping = THREE.NeutralToneMapping;
renderer.shadowMap.enabled = !coarse && query.get("shadows") !== "0"; // Schatten nur am Rechner, am Handy kostet das zu viel
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
const scene = new THREE.Scene();
scene.background = new THREE.Color(C.sky);
scene.fog = new THREE.Fog(C.sky, 700, 2600);
const camera = new THREE.PerspectiveCamera(45, 1, 0.5, 6000);
camera.position.set(120, 110, 140);
scene.add(new THREE.HemisphereLight(dark ? 0x8a99d6 : 0xffffff, dark ? 0x1a1d27 : 0x9aa7a0, dark ? 1.25 : 1.35));
const sun = new THREE.DirectionalLight(dark ? 0xa9b8ff : 0xfff0da, dark ? 1.4 : 2.6);
sun.position.set(-190, 270, 130);
sun.castShadow = renderer.shadowMap.enabled;
sun.shadow.mapSize.set(2048, 2048);
Object.assign(sun.shadow.camera, { left: -260, right: 260, top: 260, bottom: -260, near: 10, far: 900 });
sun.shadow.bias = -0.0006; sun.shadow.normalBias = 0.6;
scene.add(sun, sun.target);

const controls = new OrbitControls(camera, canvas);
Object.assign(controls, { enableDamping: true, dampingFactor: 0.09, minDistance: 10, maxDistance: 900, maxPolarAngle: Math.PI * 0.49, rotateSpeed: 0.8, zoomSpeed: 0.9, screenSpacePanning: true });
controls.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };

const T = G.textures(dark);
const world = new THREE.Group(), ctxGroup = new THREE.Group(), railGroup = new THREE.Group(), stationGroup = new THREE.Group(), pathGroup = new THREE.Group(), trainGroup = new THREE.Group();
world.add(ctxGroup, railGroup, stationGroup, pathGroup, trainGroup);
scene.add(world);

// ---------- Zustand ----------
let model = null, ctx = null, f = null, LH = 5, selLevel = "route", ctxMode = "full", ctxTouched = false;
let levelGroups = new Map(), pathPts = [], cumH = [], cum3 = [], stepRanges = [], activeLevels = new Set(), trains = [], labels = [];
let walker = null, focusMesh = null, arrowTexs = [], ctxMats = [], ctxObjs = {}, trainTemplate = null, tunnelLevels = new Set();
let follow = false, followYaw = 0, userAt = 0, walkD = 0, walkHold = 0, curStep = -1, tween = null, labelFrame = 0;
const tmp = new THREE.Vector3();

function resize() {
  const box = $("stage").getBoundingClientRect();
  renderer.setSize(Math.max(1, box.width), Math.max(1, box.height), false);
  camera.aspect = box.width / Math.max(1, box.height);
  camera.updateProjectionMatrix();
}
new ResizeObserver(resize).observe($("stage"));

// ---------- Umgebung ----------
const std = (o = {}) => new THREE.MeshStandardMaterial({ roughness: 0.92, ...o });

function setCtxMode(mode) {
  ctxMode = mode;
  ctxGroup.visible = mode !== "off";
  for (const b of $("ctx").children) b.setAttribute("aria-pressed", String(b.dataset.mode === mode));
  const dim = mode === "dim";
  for (const m of ctxMats) { m.transparent = dim; m.opacity = dim ? (m.userData.dim ?? 0.3) : 1; m.depthWrite = !dim; m.needsUpdate = true; }
  if (ctxObjs.slab) ctxObjs.slab.visible = !dim; // Boden weg: der Untergrund liegt frei
  for (const o of Object.values(ctxObjs)) o.traverse?.((n) => { if (n.isMesh) n.castShadow = !dim && n.userData.shadow; });
  queueLabels();
}

// Eigene Modelle (scripts/build_models.mjs): { name: [{ role, geo }] }; fehlt eine Datei, bleibt die Umgebung ohne Baeume und Moebel
const props = {};
async function loadProps() {
  const loader = new GLTFLoader();
  await Promise.all(["tree-broad", "tree-broad-far", "tree-conifer", "tree-conifer-far", "lamp", "bench", "signal"].map(async (name) => {
    try {
      const gltf = await loader.loadAsync(`models/${name}.glb`), parts = [];
      gltf.scene.traverse((o) => o.isMesh && parts.push({ role: o.material.name, geo: o.geometry }));
      props[name] = parts;
    } catch (e) { console.warn(`Modell ${name} fehlt`, e); }
  }));
}

// Offene Gleise unter Strassenhoehe (Einschnitt) und ihre Bahnsteige: dort bekommt die Bodenplatte einen Graben. Tunnel bleiben unter der Platte.
function openCuts(st) {
  const lines = st.tracks.filter((t) => !t.tn && t.l < 0).map((t) => ({ pts: t.c, y: t.y }));
  const polys = st.floors.filter((fl) => fl.l < 0).filter((fl) => { const c = fl.ring.reduce((a, p) => [a[0] + p[0] / fl.ring.length, a[1] + p[1] / fl.ring.length], [0, 0]), t = nearestTrack(c[0], c[1], fl.l, st.tracks); return t && !t.tn; }).map((fl) => ({ ring: fl.ring, y: fl.y }));
  return { lines, polys };
}

function buildContext(st) {
  ctxGroup.clear(); ctxMats = []; ctxObjs = {};
  const gr = G.buildGround(model, f, ctx, C, openCuts(st));
  const add = (name, geo, mat, { shadow = false, receive = true } = {}) => {
    const m = new THREE.Mesh(geo, mat);
    m.receiveShadow = receive && renderer.shadowMap.enabled; m.userData.shadow = shadow; m.castShadow = shadow && renderer.shadowMap.enabled;
    ctxMats.push(mat); ctxObjs[name] = m; ctxGroup.add(m);
  };
  add("slab", gr.slab, std({ vertexColors: true }));
  add("green", gr.green, std({ vertexColors: true }));
  add("water", gr.water, std({ vertexColors: true, roughness: 0.25, metalness: 0.1 }));
  if (!ctx) return;
  const roads = G.buildRoads(ctx, f, C);
  add("walk", roads.walk, std({ vertexColors: true }));
  add("road", roads.road, std({ vertexColors: true, roughness: 0.85 }));
  add("mark", roads.mark, std({ vertexColors: true }));
  add("bike", roads.bike, std({ vertexColors: true, roughness: 0.85 }));
  add("deck", roads.deck, std({ vertexColors: true }), { shadow: true });
  add("bld", G.buildBuildings(ctx, f, C), std({ vertexColors: true, map: T.facade, emissiveMap: T.glow, emissive: 0xffffff, emissiveIntensity: dark ? 1 : 0, roughness: 0.8 }), { shadow: true });
  ctxObjs.bld.material.userData.dim = 0.1; // gedaempft: Gebaeude nur als Hauch, sonst verdecken sie den Untergrund
  for (const m of [...G.makeTrees(props, G.treePoints(ctx, f, gr.bounds), C, coarse ? 90 : 140), ...G.makeFixtures(props, ctx, f, C, dark)]) { ctxMats.push(m.material); ctxGroup.add(m); m.userData.shadow = !!m.castShadow; }
  sun.target.position.set(0, 0, 0);
}

// Bahnnetz rund um den Ausschnitt: Tunnel als blaues Band in ihrer Tiefe (Roentgenblick durch den Boden), offene Strecke grau auf dem Boden
function buildRails() {
  for (const o of [...railGroup.children]) { o.geometry.dispose(); o.material.dispose(); }
  railGroup.clear();
  if (!ctx || !ctx.rails) return;
  const r = G.buildRails(ctx.rails, f, G.boundsOf(model, f, false), LH);
  if (r.open) railGroup.add(new THREE.Mesh(r.open, new THREE.MeshBasicMaterial({ color: C.openLine, fog: true })));
  if (r.tunnel) { const m = new THREE.Mesh(r.tunnel, new THREE.MeshBasicMaterial({ color: C.tunnelLine, transparent: true, opacity: 0.7, depthTest: false, depthWrite: false })); m.renderOrder = 5; railGroup.add(m); }
}

// ---------- Bahnhofsebenen ----------
const baseMat = (kind) => {
  if (kind === "ballast") return std({ map: T.ballast, roughness: 1 });
  if (kind === "ballastT") return std({ map: T.ballast, color: dark ? 0x9aa0b0 : 0x6f7480, roughness: 1 });
  if (kind === "tunnel") { const m = std({ vertexColors: true, transparent: true, opacity: 0.12, depthWrite: false, side: THREE.DoubleSide }); m.userData.base = { opacity: 0.12, transparent: true }; return m; }
  const m = std({ vertexColors: true, roughness: kind === "rail" ? 0.35 : 0.78, metalness: kind === "rail" ? 0.7 : 0 });
  if (kind === "room") { m.transparent = true; m.opacity = 0.2; m.depthWrite = false; }
  if (kind === "lift") { m.transparent = true; m.opacity = 0.5; m.depthWrite = false; m.emissive = new THREE.Color(C.lift); m.emissiveIntensity = 0.25; }
  if (kind === "edge") { m.emissive = new THREE.Color(C.edge); m.emissiveIntensity = 0.35; }
  m.userData.base = { opacity: m.opacity, transparent: m.transparent };
  return m;
};

function buildStation() {
  for (const { mats } of levelGroups.values()) mats.forEach((m) => m.dispose());
  outerMat?.dispose(); outerMat = null;
  stationGroup.clear(); levelGroups = new Map();
  const st = G.buildStation(model, f, LH, C, ctx && ctx.rails);
  if (st.outer) { const mat = baseMat("bridge"), mesh = new THREE.Mesh(st.outer, mat); mesh.receiveShadow = renderer.shadowMap.enabled; stationGroup.add(mesh); outerMat = mat; } // Bruecken im Bahnnetz: immer sichtbar
  for (const [lv, kinds] of st.levels) {
    const group = new THREE.Group(), mats = [];
    for (const [kind, geo] of Object.entries(kinds)) {
      const mat = baseMat(kind), mesh = new THREE.Mesh(geo, mat);
      mesh.receiveShadow = renderer.shadowMap.enabled;
      mats.push(mat); group.add(mesh);
    }
    stationGroup.add(group); levelGroups.set(lv, { group, mats });
  }
  trainTracks = st.tracks;
  tunnelLevels = new Set(st.tracks.filter((t) => t.tn).map((t) => levelKeyOf(t.l)));
  applyLevelFocus();
  return st;
}
let trainTracks = [], outerMat = null;

// Ebenen, die nicht zur Route gehoeren (oder nicht gewaehlt sind), werden fast durchsichtig
function applyLevelFocus() {
  const act = selLevel === "all" ? null : selLevel === "route" ? (activeLevels.size ? activeLevels : null) : new Set([selLevel]);
  for (const [lv, { mats }] of levelGroups) {
    const ghost = act && !act.has(lv);
    for (const m of mats) {
      const b = m.userData.base || { opacity: 1, transparent: false };
      m.transparent = ghost || b.transparent; m.opacity = ghost ? Math.min(b.opacity, 0.08) : b.opacity; m.depthWrite = !m.transparent; m.needsUpdate = true;
    }
  }
  for (const t of trains) t.root.visible = !act || act.has(t.level);
  queueLabels();
}

// ---------- Zuege ----------
// Das Modell hat nur ein Material: Farben je Vertex nach Hoehe und Normale (Fahrwerk dunkel, Dach hellgrau, Hülle rot), Teile zu einem Mesh verschmolzen
async function loadTrain() {
  try {
    const gltf = await new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).loadAsync("models/et490.glb");
    gltf.scene.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(gltf.scene), c = box.getCenter(new THREE.Vector3());
    const chassis = new THREE.Color("#2a2d34"), roof = new THREE.Color(dark ? "#8c929c" : "#d4d8dd"), body = new THREE.Color(dark ? "#b3202f" : "#d3202f"), lower = new THREE.Color(dark ? "#7d1d27" : "#a51a27");
    const parts = [];
    gltf.scene.traverse((o) => {
      if (!o.isMesh) return;
      const pos = o.geometry.getAttribute("position"), nor = o.geometry.getAttribute("normal"), n = pos.count;
      const P = new Float32Array(n * 3), N = new Float32Array(n * 3), K = new Float32Array(n * 3), v = new THREE.Vector3(), w = new THREE.Vector3(), nm = new THREE.Matrix3().getNormalMatrix(o.matrixWorld), col = new THREE.Color();
      for (let i = 0; i < n; i++) {
        v.fromBufferAttribute(pos, i).applyMatrix4(o.matrixWorld); v.x -= c.x; v.z -= c.z; v.y -= box.min.y;
        w.fromBufferAttribute(nor, i).applyMatrix3(nm).normalize();
        col.copy(v.y < 0.55 ? chassis : w.y > 0.7 && v.y > 1.9 ? roof : v.y < 1.0 ? lower : body);
        P.set([v.x, v.y, v.z], i * 3); N.set([w.x, w.y, w.z], i * 3); K.set([col.r, col.g, col.b], i * 3);
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.BufferAttribute(P, 3)); g.setAttribute("normal", new THREE.BufferAttribute(N, 3)); g.setAttribute("color", new THREE.BufferAttribute(K, 3));
      parts.push(g.toNonIndexed ? (o.geometry.index ? (g.setIndex(o.geometry.index), g.toNonIndexed()) : g) : g);
    });
    trainTemplate = { geo: mergeGeometries(parts), length: box.getSize(new THREE.Vector3()).z, mat: std({ vertexColors: true, roughness: 0.45, metalness: 0.35 }) };
  } catch (e) { trainTemplate = null; }
}

// Punkt p auf dem naechsten Gleis (gleiche Ebene) zur Bahnsteigmitte: liefert Ankerpunkt und Fahrtrichtung
function nearestTrack(x, z, level, list = trainTracks) {
  let best = null;
  for (const t of list) {
    if (Math.abs(t.l - level) > 0.6) continue;
    for (let i = 0; i < t.c.length - 1; i++) {
      const a = t.c[i], b = t.c[i + 1], dx = b[0] - a[0], dz = b[1] - a[1], len2 = dx * dx + dz * dz;
      if (len2 < 0.01) continue;
      const u = Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / len2)), px = a[0] + dx * u, pz = a[1] + dz * u, d = Math.hypot(px - x, pz - z);
      if (!best || d < best.d) best = { d, x: px, z: pz, dx: dx / Math.sqrt(len2), dz: dz / Math.sqrt(len2), y: t.y, tn: t.tn };
    }
  }
  return best && best.d < 22 ? best : null;
}

function buildTrains() {
  trainGroup.clear(); trains = [];
  if (!trainTemplate || !model) return;
  for (const p of model.platforms) {
    if (p.mode !== "S") continue;
    const [x, z] = f.xz(p.lon, p.lat), tr = nearestTrack(x, z, p.level);
    if (!tr) continue;
    const root = new THREE.Group(), mesh = new THREE.Mesh(trainTemplate.geo, trainTemplate.mat);
    mesh.castShadow = renderer.shadowMap.enabled;
    root.add(mesh); root.rotation.y = Math.atan2(tr.dx, tr.dz); trainGroup.add(root);
    trains.push({ root, ax: tr.x, az: tr.z, dx: tr.dx, dz: tr.dz, y: tr.y + 0.2, level: levelKeyOf(p.level), phase: G.hash(x, z) * 30 });
  }
}

// Fahrplan eines Zuges: 9 s einfahren (Bremsen), 10 s Halt, 9 s ausfahren, 8 s leer
function updateTrains(time) {
  for (const t of trains) {
    const c = (time + t.phase) % 36;
    let off = 0;
    if (c < 9) off = -170 * Math.pow(1 - c / 9, 2.2);
    else if (c < 19) off = 0;
    else if (c < 28) off = 170 * Math.pow((c - 19) / 9, 2.2);
    else off = 9999;
    t.root.visible = off < 9000 && (!t.root.userData.hide);
    t.root.position.set(t.ax + t.dx * off, t.y, t.az + t.dz * off);
  }
}
const levelKeyOf = (l) => model.levels.reduce((b, v) => (Math.abs(v - l) < Math.abs(b - l) ? v : b), model.levels[0]);

// ---------- Weg ----------
function densify(g) {
  const out = [];
  for (let i = 0; i < g.length - 1; i++) {
    const a = g[i], b = g[i + 1], n = a[2] === b[2] ? 1 : 8;
    for (let j = 0; j < n; j++) out.push([a[0] + ((b[0] - a[0]) * j) / n, a[1] + ((b[1] - a[1]) * j) / n, a[2] + ((b[2] - a[2]) * j) / n]);
  }
  out.push(g[g.length - 1]);
  return out;
}

function clearPath() {
  pathGroup.clear(); pathMeshes = null; arrowTexs = []; walker = null; focusMesh = null; pathPts = []; cumH = []; cum3 = []; stepRanges = []; activeLevels = new Set(); curStep = -1;
}

function buildPath(path, from, to) {
  clearPath();
  if (!path || !path.g) { applyLevelFocus(); return; }
  const raw = densify(path.g);
  pathPts = raw.map(([lon, lat, l]) => { const [x, z] = f.xz(lon, lat); return [x, l * LH + 0.22, z]; });
  cumH = [0]; cum3 = [0];
  for (let i = 1; i < pathPts.length; i++) {
    const a = pathPts[i - 1], b = pathPts[i], h = Math.hypot(b[0] - a[0], b[2] - a[2]);
    cumH.push(cumH[i - 1] + h); cum3.push(cum3[i - 1] + Math.hypot(h, b[1] - a[1]));
  }
  activeLevels = new Set(raw.map((p) => levelKeyOf(p[2])));
  // Schritte -> Abschnitte des Weges (gleiche Weglaenge wie path.m, daher ueber die Summe der Meter zuordnen)
  stepRanges = []; let acc = 0; const sum = (path.steps || []).reduce((s, x) => s + x.m, 0) || 1, H = cumH[cumH.length - 1] || 1;
  for (const s of path.steps || []) { stepRanges.push([(acc / sum) * H, ((acc + s.m) / sum) * H]); acc += s.m; }

  const mk = (geo, opts) => { const t = T.arrows.clone(); t.needsUpdate = true; arrowTexs.push(t); const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ map: t, side: THREE.DoubleSide, fog: false, ...opts })); return m; };
  const solid = mk(new THREE.BufferGeometry(), {}), ghost = mk(new THREE.BufferGeometry(), { transparent: true, opacity: 0.42, depthTest: false, depthWrite: false });
  ghost.renderOrder = 10; pathGroup.add(solid, ghost);
  // Rahmen: hell, etwas breiter und tiefer, damit das Band auf jedem Untergrund steht
  const casing = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide, fog: false }));
  pathGroup.add(casing);
  pathMeshes = { solid, ghost, casing }; pathW = 0; updatePathWidth(true);
  focusMesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ color: 0xfff27a, transparent: true, opacity: 0.85, depthTest: false, depthWrite: false, side: THREE.DoubleSide, fog: false }));
  focusMesh.renderOrder = 9; focusMesh.visible = false; pathGroup.add(focusMesh);

  // Start und Ziel: Leuchtsaeulen (auch durch Waende sichtbar) und Rahmen am Bahnsteig
  for (const [id, color] of [[from, C.from], [to, C.to]]) {
    const p = model.platforms.find((q) => q.id === id);
    if (!p) continue;
    const [x, z] = f.xz(p.lon, p.lat), y = p.level * LH + 0.2;
    const beam = new THREE.Mesh(new THREE.CylinderGeometry(0.55, 0.55, 22, 16, 1, true), new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.4, depthTest: false, depthWrite: false, side: THREE.DoubleSide, fog: false }));
    beam.position.set(x, y + 11, z); beam.renderOrder = 8;
    const ball = new THREE.Mesh(new THREE.SphereGeometry(1.5, 20, 12), new THREE.MeshBasicMaterial({ color, depthTest: false, fog: false }));
    ball.position.set(x, y + 22.5, z); ball.renderOrder = 11;
    const ring = new THREE.Mesh(new THREE.TorusGeometry(2.6, 0.22, 8, 36).rotateX(Math.PI / 2), new THREE.MeshBasicMaterial({ color, fog: false }));
    ring.position.set(x, y + 0.1, z);
    pathGroup.add(beam, ball, ring);
  }
  // Wanderer: leuchtende Kugel mit Ring
  walker = new THREE.Group();
  const orb = new THREE.Mesh(new THREE.SphereGeometry(0.95, 20, 14), new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false, fog: false }));
  const halo = new THREE.Mesh(new THREE.TorusGeometry(1.7, 0.16, 8, 32).rotateX(Math.PI / 2), new THREE.MeshBasicMaterial({ color: 0x1f6bff, depthTest: false, transparent: true, opacity: 0.9, fog: false }));
  orb.renderOrder = halo.renderOrder = 12; orb.position.y = 1.1; halo.position.y = 0.2;
  walker.add(orb, halo); walker.userData.halo = halo; pathGroup.add(walker);
  walkD = 0; walkHold = 0;
  placeWalker(0);
  applyLevelFocus();
}

// Das Band waechst mit dem Kamerabstand mit, damit es aus der Ferne (Uebersicht am Handy) nicht zur Haarlinie wird
let pathMeshes = null, pathW = 0;
function updatePathWidth(force) {
  if (!pathMeshes || !pathPts.length) return;
  const w = Math.max(1.7, Math.min(9, camera.position.distanceTo(controls.target) * 0.012));
  if (!force && Math.abs(w - pathW) / pathW < 0.15) return;
  pathW = w;
  const geo = G.ribbon(pathPts, w, w * 1.15);
  pathMeshes.solid.geometry.dispose(); pathMeshes.solid.geometry = geo; pathMeshes.ghost.geometry = geo;
  pathMeshes.casing.geometry.dispose(); pathMeshes.casing.geometry = G.ribbon(pathPts.map((p) => [p[0], p[1] - 0.04, p[2]]), w * 1.5, 1);
}

function pointAt(d) {
  const total = cum3[cum3.length - 1];
  d = Math.max(0, Math.min(total, d));
  let i = 1;
  while (i < cum3.length - 1 && cum3[i] < d) i++;
  const t = (d - cum3[i - 1]) / (cum3[i] - cum3[i - 1] || 1), a = pathPts[i - 1], b = pathPts[i];
  return { x: a[0] + (b[0] - a[0]) * t, y: a[1] + (b[1] - a[1]) * t, z: a[2] + (b[2] - a[2]) * t, i, dirx: b[0] - a[0], dirz: b[2] - a[2], h: cumH[i - 1] + (cumH[i] - cumH[i - 1]) * t };
}

function stepAtH(h) {
  const k = stepRanges.findIndex(([, e]) => h <= e + 1e-6);
  return k < 0 ? stepRanges.length - 1 : k;
}

let lastDir = new THREE.Vector3(1, 0, 0);
const FOLLOW_DIST = 40, FOLLOW_POL = 0.95; // Rundgang: Abstand und Neigung der Kamera hinter dem Wanderer
function placeWalker(d) {
  if (!walker || !pathPts.length) return null;
  const p = pointAt(d);
  walker.position.set(p.x, p.y, p.z);
  if (Math.hypot(p.dirx, p.dirz) > 1e-4) lastDir.set(p.dirx, 0, p.dirz).normalize();
  const k = stepAtH(p.h);
  if (k !== curStep) setStep(k);
  return p;
}

// ---------- Kamera ----------
function flyTo(target, dist, az, pol, ms = 900) {
  const off = camera.position.clone().sub(controls.target), sph = new THREE.Spherical().setFromVector3(off);
  const to = { az: az ?? sph.theta, pol: pol ?? sph.phi, dist };
  let d = to.az - sph.theta; d = ((d + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI; to.az = sph.theta + d;
  tween = { t0: performance.now(), ms: reduced ? 0 : ms, from: { target: controls.target.clone(), az: sph.theta, pol: sph.phi, dist: sph.radius }, to: { target: target.clone(), ...to } };
  if (reduced) tickTween(performance.now());
}

function tickTween(now) {
  if (!tween) return;
  const k = tween.ms ? Math.min(1, (now - tween.t0) / tween.ms) : 1, e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
  controls.target.lerpVectors(tween.from.target, tween.to.target, e);
  const sph = new THREE.Spherical(tween.from.dist + (tween.to.dist - tween.from.dist) * e, tween.from.pol + (tween.to.pol - tween.from.pol) * e, tween.from.az + (tween.to.az - tween.from.az) * e);
  camera.position.copy(controls.target).add(tmp.setFromSpherical(sph));
  if (k >= 1) tween = null;
}

function frameBox(box, { az, pol = 0.9, pad = 1.35, minDist = 40 } = {}) {
  const c = box.getCenter(new THREE.Vector3()), s = box.getSize(new THREE.Vector3());
  const fov = (camera.fov * Math.PI) / 180, aspect = camera.aspect;
  const need = Math.max(s.x, s.z) * 0.55 / Math.tan((Math.min(fov, 2 * Math.atan(Math.tan(fov / 2) * aspect))) / 2) + s.y * 0.8;
  const dist = Math.max(minDist, need * pad);
  if (az === undefined) az = s.x >= s.z ? 0.35 : Math.PI / 2 + 0.35; // quer zur laengeren Ausdehnung schauen
  flyTo(c, dist, az, pol);
}

function overview() {
  follow = false; controls.enablePan = true; syncTourButton();
  const box = new THREE.Box3();
  if (pathPts.length) { for (const p of pathPts) box.expandByPoint(tmp.set(p[0], p[1], p[2])); box.expandByVector(new THREE.Vector3(14, 4, 14)); }
  else if (model) { const [w, s, e, n] = model.bbox || []; const a = f.xz(w, n), b = f.xz(e, s); box.set(new THREE.Vector3(a[0] * 0.5, -8, a[1] * 0.5), new THREE.Vector3(b[0] * 0.5, 8, b[1] * 0.5)); }
  if (box.isEmpty()) return;
  frameBox(box, { az: pathPts.length ? principalAz() : undefined, pol: 0.95 });
}
// Kamerawinkel quer zur Strecke a -> b (der Weg verlaeuft dann von links nach rechts), um add Bogenmass gedreht fuer den 3D-Eindruck
function sideAz(a, b, add = 0.5) {
  const dx = b[0] - a[0], dz = b[2] - a[2], nx = dx >= 0 ? -dz : dz, nz = dx >= 0 ? dx : -dx;
  return Math.atan2(nx, nz) + add;
}
function principalAz() { return sideAz(pathPts[0], pathPts[pathPts.length - 1], 0.45); }

// ---------- Rundgang ----------
function startTour() {
  if (!pathPts.length) return;
  follow = true; controls.enablePan = false; walkD = 0; walkHold = 0; userAt = 0; syncTourButton();
  const p = pointAt(0), behind = lastDir.clone().multiplyScalar(-1);
  flyTo(new THREE.Vector3(p.x, p.y, p.z), FOLLOW_DIST, Math.atan2(behind.x, behind.z), FOLLOW_POL, 700);
  $("sheet").dataset.open = "false";
}
function syncTourButton() {
  $("app").dataset.tour = String(follow);
  $("tour").setAttribute("aria-pressed", String(follow));
  $("tour").querySelector("span").textContent = follow ? "Rundgang beenden" : "Rundgang ▶";
}

function focusStep(k) {
  if (!pathPts.length || !stepRanges[k]) return;
  follow = false; controls.enablePan = true; syncTourButton(); setStep(k);
  const [h0, h1] = stepRanges[k], pts = [];
  for (let i = 0; i < pathPts.length; i++) if (cumH[i] >= h0 - 0.5 && cumH[i] <= h1 + 0.5) pts.push(pathPts[i]);
  const box = new THREE.Box3();
  for (const p of (pts.length ? pts : pathPts)) box.expandByPoint(tmp.set(p[0], p[1], p[2]));
  box.expandByVector(new THREE.Vector3(8, 3, 8));
  const a = pts[0] || pathPts[0], b = pts[pts.length - 1] || a;
  frameBox(box, { az: sideAz(a, b, 0.6), pol: 0.85, pad: 1.2, minDist: 28 });
  walkD = cum3[pathPts.indexOf(a)] || 0; walkHold = 1.5;
  if (focusMesh) {
    if (pts.length > 1) { focusMesh.geometry.dispose(); focusMesh.geometry = G.ribbon(pts.map((p) => [p[0], p[1] - 0.06, p[2]]), 3.6, 1); focusMesh.visible = true; } else focusMesh.visible = false;
  }
  $("sheet").dataset.open = "false";
}

// ---------- Beschriftung ----------
function buildLabels() {
  const box = $("labels"); box.replaceChildren(); labels = [];
  const add = (node, o) => { box.append(node); labels.push({ node, ...o }); };
  const from = $("from").value, to = $("to").value;
  for (const p of model.platforms) {
    const flag = p.id === from ? "from" : p.id === to ? "to" : "";
    const n = el("div", undefined, `lbl plat m-${p.mode}${flag ? " flag " + flag : ""}`);
    if (flag) n.append(el("small", flag === "from" ? "START" : "ZIEL"));
    n.append(el("span", p.label.split(" · ").pop()));
    const [x, z] = f.xz(p.lon, p.lat);
    add(n, { kind: "plat", prio: flag ? -1 : 0, pos: new THREE.Vector3(x, p.level * LH + 3.2, z), lvl: levelKeyOf(p.level) });
  }
  for (const e of model.entrances) {
    const text = e.name || (e.ref && e.ref.length <= 4 ? e.ref : "");
    if (!text) continue;
    const n = el("div", undefined, "lbl ent"); n.append(el("i"), el("span", text));
    const [x, z] = f.xz(e.lon, e.lat);
    add(n, { kind: "ent", prio: 2, pos: new THREE.Vector3(x, 2, z), lvl: 0, maxDist: 170 });
  }
  for (const l of labels) { l.w = l.node.offsetWidth; l.h = l.node.offsetHeight; }
  labels.sort((a, b) => a.prio - b.prio);
  queueLabels();
}
let labelQueued = false;
function queueLabels() { labelQueued = true; }

function placeLabels() {
  labelQueued = false;
  const w = renderer.domElement.clientWidth, h = renderer.domElement.clientHeight, placed = [], act = selLevel === "all" ? null : selLevel === "route" ? (activeLevels.size ? activeLevels : null) : new Set([selLevel]);
  for (const l of labels) {
    let show = true;
    if (l.kind === "plat" && act && !act.has(l.lvl) && l.prio > 0) show = false;
    if (l.kind === "plat" && ctxMode === "full" && l.lvl < 0 && l.prio > 0 && camera.position.y > 0) show = !act || act.has(l.lvl) ? l.prio < 1 : false;
    if (show && l.kind === "ent" && (ctxMode === "off" || camera.position.distanceTo(l.pos) > l.maxDist)) show = false;
    let sx = 0, sy = 0;
    if (show) {
      tmp.copy(l.pos).project(camera);
      sx = (tmp.x * 0.5 + 0.5) * w; sy = (-tmp.y * 0.5 + 0.5) * h;
      if (tmp.z > 1 || sx < -60 || sx > w + 60 || sy < -30 || sy > h + 30) show = false;
    }
    if (show) {
      const ww = l.w + 8, hh = l.h + 4, r = [sx - ww / 2, sy - hh / 2, sx + ww / 2, sy + hh / 2];
      if (l.prio >= 0 && placed.some((q) => r[0] < q[2] && r[2] > q[0] && r[1] < q[3] && r[3] > q[1])) show = false; else placed.push(r);
    }
    if (!show) { if (l.shown !== false) { l.node.style.display = "none"; l.shown = false; } continue; }
    l.shown = true; l.node.style.display = "";
    l.node.style.transform = `translate(${sx.toFixed(1)}px, ${sy.toFixed(1)}px) translate(-50%, -100%)`;
  }
}

// ---------- Oberflaeche ----------
const platformText = (p) => `${MODE_NAME[p.mode] || "Bahnsteig"} · ${p.label} (Ebene ${fmtLevel(p.level)})`;
const SVG = "http://www.w3.org/2000/svg";
function icon(t, up) {
  const s = document.createElementNS(SVG, "svg");
  s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("aria-hidden", "true");
  const path = (d, extra) => { const p = document.createElementNS(SVG, "path"); p.setAttribute("d", d); if (extra) for (const [k, v] of Object.entries(extra)) p.setAttribute(k, v); s.append(p); };
  const flip = up ? "" : "translate(0 24) scale(1 -1)";
  const g = document.createElementNS(SVG, "g"); g.setAttribute("transform", flip); s.append(g);
  const add = (d, extra) => { const p = document.createElementNS(SVG, "path"); p.setAttribute("d", d); if (extra) for (const [k, v] of Object.entries(extra)) p.setAttribute(k, v); g.append(p); };
  if (t === "walk") { s.removeChild(g); path("M4 12h13M12 6l6 6-6 6", { fill: "none", stroke: "currentColor", "stroke-width": "2.6", "stroke-linecap": "round", "stroke-linejoin": "round" }); }
  else if (t === "stairs") add("M3 20h5v-5h5v-5h5V5h3", { fill: "none", stroke: "currentColor", "stroke-width": "2.4", "stroke-linejoin": "round", "stroke-linecap": "round" });
  else if (t === "escalator") { add("M3 20h4l9-10h5", { fill: "none", stroke: "currentColor", "stroke-width": "2.4", "stroke-linejoin": "round", "stroke-linecap": "round" }); add("M13 20l6-6", { fill: "none", stroke: "currentColor", "stroke-width": "2.4", "stroke-linecap": "round", "stroke-dasharray": "1 3.4" }); }
  else { add("M6 3h12v18H6z", { fill: "none", stroke: "currentColor", "stroke-width": "2.2", "stroke-linejoin": "round" }); add("M9 12l3-3 3 3", { fill: "none", stroke: "currentColor", "stroke-width": "2.2", "stroke-linecap": "round", "stroke-linejoin": "round" }); add("M9 17l3-3 3 3", { fill: "none", stroke: "currentColor", "stroke-width": "2.2", "stroke-linecap": "round", "stroke-linejoin": "round" }); }
  return s;
}
const stepText = (s) => {
  const up = s.b > s.a;
  return { walk: `${s.m} m gehen`, stairs: `Treppe ${up ? "hinauf" : "hinunter"}`, escalator: `Rolltreppe ${up ? "hinauf" : "hinunter"}`, lift: `Aufzug ${up ? "hinauf" : "hinunter"}` }[s.t] || s.t;
};

let curPath = null;
function setStep(k) {
  curStep = k;
  const list = $("way").querySelector("ol");
  if (list) for (const [i, li] of [...list.children].entries()) { li.dataset.cur = String(i === k); if (i === k && follow) li.scrollIntoView({ block: "nearest", behavior: reduced ? "auto" : "smooth" }); }
  const s = curPath && curPath.steps && curPath.steps[k], b = $("banner");
  if (!s) { b.hidden = true; return; }
  b.hidden = false; b.dataset.t = s.t;
  b.replaceChildren(el("div", undefined, "ico"), el("div", undefined, "txt"));
  b.firstChild.append(icon(s.t, s.b > s.a));
  b.lastChild.append(el("b", stepText(s)), el("small", s.t === "walk" ? `Schritt ${k + 1} von ${curPath.steps.length}` : `Ebene ${fmtLevel(s.a)} → ${fmtLevel(s.b)} · Schritt ${k + 1} von ${curPath.steps.length}`));
}

function renderWay() {
  const box = $("way"); box.replaceChildren();
  const from = $("from").value, to = $("to").value;
  curPath = model.paths.find((p) => p.from === from && p.to === to) || null;
  $("banner").hidden = true; follow = false; controls.enablePan = true; syncTourButton();
  if (model.platforms.length < 2) { box.append(el("p", "Für diesen Bahnhof liefert OpenStreetMap keine Bahnsteige, deshalb gibt es hier keinen Umsteigeweg.", "src")); buildPath(null); buildLabels(); overview(); return; }
  if (from === to) { box.append(el("p", "Bitte zwei verschiedene Bahnsteige wählen.", "src")); buildPath(null); buildLabels(); return; }
  if (!curPath) { box.append(el("p", "Für diesen Umstieg gibt es keine Daten.", "src")); buildPath(null); buildLabels(); return; }
  const levels = curPath.steps ? new Set(curPath.steps.flatMap((s) => [s.a, s.b])).size : 0;
  const sum = el("div", undefined, "sum");
  sum.append(el("b", mmss(curPath.s)), el("span", `${curPath.m} m${levels > 1 ? ` · ${levels} Ebenen` : ""}`));
  box.append(sum, el("p", curPath.src === "graph" ? "Auf dem Wegenetz aus OpenStreetMap berechnet." : "Geschätzt (Luftlinie): in den Kartendaten fehlt ein durchgehender Weg.", "src"));
  if (curPath.steps) {
    const ol = el("ol");
    curPath.steps.forEach((s, i) => {
      const up = s.b > s.a, li = el("li"), btn = el("button"), ic = el("i", undefined, `ic t-${s.t}`);
      btn.type = "button"; ic.append(icon(s.t, up));
      btn.append(ic, el("span", stepText(s), "tx"), el("span", s.t === "walk" ? "" : `Ebene ${fmtLevel(s.a)} → ${fmtLevel(s.b)}`, "lv"));
      btn.addEventListener("click", () => focusStep(i));
      li.append(btn); ol.append(li);
    });
    box.append(ol);
  }
  buildPath(curPath, from, to);
  buildLabels();
  // Vorgabe: Boden ausblenden, wenn die Route durch einen Tunnel fuehrt oder tief liegt; offene Einschnitte (Graben) sieht man bei vollem Boden
  if (!ctxTouched) setCtxMode([...activeLevels].some((l) => l < 0 && (tunnelLevels.has(l) || l < -1)) ? "dim" : "full");
  fillLevels();
  if (!query.has("noflight")) overview();
  if (curPath.steps) setStep(0);
}

function fillSelects() {
  const sorted = [...model.platforms].sort((a, b) => (MODE_ORDER[a.mode] ?? 9) - (MODE_ORDER[b.mode] ?? 9) || a.level - b.level || a.label.localeCompare(b.label));
  for (const id of ["from", "to"]) { const sel = $(id); sel.replaceChildren(...sorted.map((p) => { const o = el("option", platformText(p)); o.value = p.id; return o; })); }
  const best = model.paths.filter((p) => p.src === "graph" && p.s <= 300).sort((a, b) => b.s - a.s)[0];
  if (best) { $("from").value = best.from; $("to").value = best.to; }
  else if (sorted.length > 1) { $("from").value = sorted[0].id; $("to").value = sorted[1].id; }
  const known = (id) => model.platforms.some((p) => p.id === id);
  if (query.get("id") === model.id && known(query.get("from")) && known(query.get("to"))) { $("from").value = query.get("from"); $("to").value = query.get("to"); }
}

function fillLevels() {
  const box = $("levels"); box.replaceChildren();
  const mk = (label, value) => {
    const b = el("button", label); b.type = "button"; b.setAttribute("aria-pressed", String(selLevel === value));
    b.addEventListener("click", () => { selLevel = value; for (const c of box.children) c.setAttribute("aria-pressed", String(c === b)); applyLevelFocus(); });
    box.append(b);
  };
  mk("Route", "route"); mk("Alle", "all");
  for (const l of [...model.levels].reverse()) mk(fmtLevel(l), l);
}

async function load(id) {
  for (const b of $("stations").children) b.setAttribute("aria-selected", String(b.dataset.id === id));
  $("note").textContent = "Lade …";
  const [res, cres] = await Promise.all([fetch(`stations/${encodeURIComponent(id)}.json`), fetch(`stations/${encodeURIComponent(id)}.ctx.json`)]);
  if (!res.ok) { $("note").textContent = "Dieser Bahnhof ist nicht verfügbar."; return; }
  model = await res.json(); ctx = cres.ok ? await cres.json() : null;
  f = G.frame(model.center);
  $("title").textContent = model.name;
  selLevel = "route"; ctxTouched = false;
  fillSelects();
  const st = buildStation();
  buildContext(st);
  buildRails();
  buildTrains();
  renderWay();
  $("note").textContent = `Kartendaten: OpenStreetMap-Mitwirkende (ODbL). ${model.stats.graph_paths} von ${model.stats.graph_paths + model.stats.estimated_paths} Umstiegen sind auf dem Wegenetz berechnet, der Rest ist geschätzt. Lücken in OpenStreetMap (fehlende Bahnsteige, Treppen oder Aufzüge) erscheinen hier als Lücken.`;
}

// ---------- Schleife ----------
const clock = new THREE.Clock();
let simTime = 0;
function frame() {
  requestAnimationFrame(frame);
  const dt = Math.min(0.1, clock.getDelta()), now = performance.now();
  if (!reduced) simTime += dt;
  updateTrains(still ? 9.5 : simTime);
  for (const t of arrowTexs) if (!reduced) t.offset.x -= dt * 0.9;
  if (walker && pathPts.length && !reduced) {
    const total = cum3[cum3.length - 1];
    if (walkHold > 0) walkHold -= dt; else { walkD += dt * 12; if (walkD > total + 12) { walkD = 0; walkHold = 0.6; } }
    const p = placeWalker(Math.min(walkD, total));
    const pulse = 1 + Math.sin(simTime * 5) * 0.12; walker.userData.halo.scale.setScalar(pulse);
    if (follow && p) {
      const goal = tmp.set(p.x, p.y, p.z), delta = goal.clone().sub(controls.target).multiplyScalar(Math.min(1, dt * 5));
      controls.target.add(delta); camera.position.add(delta);
      if (now - userAt > 2200) { // sanft hinter den Wanderer drehen, solange niemand die Kamera bewegt
        const off = camera.position.clone().sub(controls.target), sph = new THREE.Spherical().setFromVector3(off);
        let want = Math.atan2(-lastDir.x, -lastDir.z) , d = want - sph.theta; d = ((d + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
        sph.theta += d * Math.min(1, dt * 1.2); sph.phi += (FOLLOW_POL - sph.phi) * Math.min(1, dt); sph.radius += (FOLLOW_DIST - sph.radius) * Math.min(1, dt * 0.8);
        camera.position.copy(controls.target).add(tmp.setFromSpherical(sph));
      }
    }
  }
  tickTween(now);
  controls.update();
  updatePathWidth(false);
  renderer.render(scene, camera);
  if ((labelQueued || ++labelFrame % 2 === 0) && model) placeLabels();
}

async function start() {
  const index = await (await fetch("stations/index.json")).json();
  for (const s of index) {
    const b = el("button", s.name); b.type = "button"; b.dataset.id = s.id; b.setAttribute("role", "tab");
    b.addEventListener("click", () => load(s.id)); $("stations").append(b);
  }
  controls.addEventListener("start", () => { userAt = performance.now(); tween = null; });
  $("gap").addEventListener("change", (e) => { LH = Number(e.target.value); const st = buildStation(); buildContext(st); setCtxMode(ctxMode); buildRails(); buildTrains(); if (curPath) { buildPath(curPath, $("from").value, $("to").value); buildLabels(); } });
  for (const b of $("ctx").children) b.addEventListener("click", () => { ctxTouched = true; setCtxMode(b.dataset.mode); });
  $("from").addEventListener("change", renderWay); $("to").addEventListener("change", renderWay);
  $("swap").addEventListener("click", () => { const a = $("from").value; $("from").value = $("to").value; $("to").value = a; renderWay(); });
  $("tour").addEventListener("click", () => (follow ? overview() : startTour()));
  $("overview").addEventListener("click", overview);
  $("grab").addEventListener("click", () => { const s = $("sheet"); s.dataset.open = String(s.dataset.open !== "true"); });
  await loadProps(); // Zug (loadTrain) vorerst abgeschaltet
  const wanted = query.get("id");
  await load(index.some((s) => s.id === wanted) ? wanted : index[0].id);
  resize();
  if (query.has("t") && walker) { walkD = Number(query.get("t")) * cum3[cum3.length - 1]; placeWalker(walkD); }
  if (query.get("tour") === "1") startTour();
  requestAnimationFrame(frame);
}
start().catch((e) => { $("note").textContent = `Fehler beim Laden: ${e.message}`; console.error(e); });
window.addEventListener("error", (e) => { $("note").textContent = `Fehler: ${e.message}`; });
window.__station = { camera, controls, scene, get model() { return model; }, setStep: focusStep, overview, startTour, setLevel(v) { selLevel = v; applyLevelFocus(); }, setCtx: (m) => { ctxTouched = true; setCtxMode(m); } }; // fuer Tests
