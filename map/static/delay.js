// HVV Verspaetungskarte: Abschnitte der S- und U-Bahn nach mittlerem Zeitgewinn (gruen) und Zeitverlust (rot).
// Daten: /api/flow/shape (Gleisabschnitte, einmal) und /api/flow (Werte je Auswahl). Rechenweg: hvv_gti/planer/flow.py.
(() => {
  "use strict";

  const MIN_N = 30; // weniger Fahrten je Abschnitt: grau und duenn (zu unsicher)
  const RANK_MIN_N = 150; // Ranglisten nur mit belastbaren Werten
  const RANK_SIZE = 8;
  const $ = (id) => document.getElementById(id);
  const store = {
    get(key, fallback) { try { return localStorage.getItem(key) ?? fallback; } catch (e) { return fallback; } },
    set(key, value) { try { localStorage.setItem(key, value); } catch (e) { /* Speicher gesperrt: Einstellung gilt nur fuer diese Sitzung */ } },
  };

  const state = { mode: "", period: "30", day: "", part: "", line: "", scale: "auto" };
  let scaleNow = 60; // Sekunden fuer volle Farbe: fest gewaehlt oder aus dem Kartenausschnitt berechnet
  let info = null;
  let shape = null; // GeoJSON der Abschnitte
  let result = null; // letzte Antwort von /api/flow
  let features = []; // Abschnitte mit Werten (Eigenschaften v, n, mean, ...)
  let map = null;
  let popup = null;
  let abort = null;
  let timer = 0;
  let places = null;
  let labels = [];

  // ---- Hilfen (rein, ohne DOM) ----
  const nf = new Intl.NumberFormat("de-DE");
  const MINUS = "−";
  function fmtSec(value, digits = 0) {
    const n = Math.abs(value).toFixed(digits).replace(".", ",");
    if (Math.abs(value) < 0.5 && digits === 0) return "0 s";
    return (value < 0 ? MINUS : "+") + n + " s";
  }
  const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
  const normalize = (mean, scale) => clamp(mean / scale, -1, 1);
  const NICE_SCALES = [10, 15, 20, 30, 45, 60, 90, 120, 180, 240];
  // Skala fuer den sichtbaren Ausschnitt: das 90. Perzentil der Betraege (einzelne Ausreisser saettigen nur, sie strecken die Skala nicht), auf einen runden Wert aufgerundet
  function autoScale(means) {
    const abs = means.map(Math.abs).sort((a, b) => a - b);
    if (!abs.length) return null;
    const p90 = abs[Math.min(abs.length - 1, Math.floor(0.9 * abs.length))];
    return NICE_SCALES.find((n) => n >= p90) || NICE_SCALES[NICE_SCALES.length - 1];
  }
  function midpoint(coords) {
    const kx = Math.cos((coords[0][1] * Math.PI) / 180);
    const d = (a, b) => Math.hypot((b[0] - a[0]) * kx, b[1] - a[1]);
    let total = 0;
    for (let i = 1; i < coords.length; i++) total += d(coords[i - 1], coords[i]);
    let run = total / 2;
    for (let i = 1; i < coords.length; i++) {
      const seg = d(coords[i - 1], coords[i]);
      if (run <= seg || i === coords.length - 1) {
        const f = seg ? Math.min(1, run / seg) : 0;
        return [coords[i - 1][0] + (coords[i][0] - coords[i - 1][0]) * f, coords[i - 1][1] + (coords[i][1] - coords[i - 1][1]) * f];
      }
      run -= seg;
    }
    return coords[0];
  }

  const isDark = () => {
    const chosen = document.documentElement.dataset.theme;
    return chosen ? chosen === "dark" : !!(window.matchMedia && matchMedia("(prefers-color-scheme: dark)").matches);
  };
  const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

  // ---- Karte ----
  function mapStyle(dark, data) {
    const L = (id, type, layer, paint, extra) => ({ id, type, source: "hh", "source-layer": layer, paint, ...extra });
    const c = dark
      ? { bg: "#1b2636", green: "#1f3a33", ind: "#212c3b", land: "#222f40", water: "#0f2a44", bld: "#26344a", road: "#33415a", rail: "#4a5a72", halo: "#0f1b1d" }
      : { bg: "#f2efe9", green: "#d3e6c3", ind: "#e4e1da", land: "#ebe8e1", water: "#a9d3f0", bld: "#dedad2", road: "#ffffff", rail: "#aab4c0", halo: "#ffffff" };
    const abs = ["abs", ["get", "v"]];
    const width = (a, b) => ["+", a, ["*", b, abs]];
    return {
      version: 8,
      sources: {
        rail: { type: "geojson", data: new URL("/tiles/rail.json", location.href).href },
        flow: { type: "geojson", data },
        hh: { type: "vector", url: "pmtiles://" + new URL("/tiles/hamburg.pmtiles", location.href).href, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' },
      },
      layers: [
        { id: "bg", type: "background", paint: { "background-color": c.bg } },
        L("landuse", "fill", "landuse", { "fill-color": ["match", ["get", "class"], ["park", "wood", "grass", "scrub", "national_park"], c.green, ["industrial", "parking"], c.ind, c.land] }),
        L("water", "fill", "water", { "fill-color": c.water }),
        L("waterway", "line", "waterway", { "line-color": c.water, "line-width": ["interpolate", ["linear"], ["zoom"], 8, 0.8, 14, 4] }),
        L("building", "fill", "building", { "fill-color": c.bld }),
        L("road", "line", "road", { "line-color": c.road, "line-width": ["interpolate", ["linear"], ["zoom"], 8, 0.5, 12, 1.2, 16, 4] }, { filter: ["!", ["in", ["get", "class"], ["literal", ["path", "major_rail", "minor_rail"]]]] }),
        { id: "rail", type: "line", source: "rail", paint: { "line-color": c.rail, "line-width": ["interpolate", ["linear"], ["zoom"], 7, 1, 12, 2, 16, 4] }, layout: { "line-join": "round" } },
        // zu wenig Fahrten: duenn, grau, gestrichelt
        { id: "flow-low", type: "line", source: "flow", filter: ["==", ["get", "ok"], 0], layout: { "line-join": "round" }, paint: { "line-color": dark ? "#8da2bb" : "#6b7a8c", "line-width": ["interpolate", ["linear"], ["zoom"], 8, 1, 14, 2.5], "line-dasharray": [2, 2], "line-offset": ["interpolate", ["linear"], ["zoom"], 8, 0.9, 12, 2.4, 16, 6] } },
        { id: "flow-casing", type: "line", source: "flow", filter: ["==", ["get", "ok"], 1], layout: { "line-cap": "butt", "line-join": "round" }, paint: { "line-color": c.halo, "line-opacity": 0.85, "line-width": ["interpolate", ["linear"], ["zoom"], 8, width(2.6, 1.5), 12, width(4.6, 3), 16, width(8, 5)], "line-offset": ["interpolate", ["linear"], ["zoom"], 8, 0.9, 12, 2.4, 16, 6] } },
        {
          id: "flow", type: "line", source: "flow", filter: ["==", ["get", "ok"], 1], layout: { "line-cap": "butt", "line-join": "round" },
          paint: {
            "line-color": ["interpolate", ["linear"], ["get", "v"], -1, css("--c-gain"), 0, css("--c-zero"), 1, css("--c-loss")],
            "line-width": ["interpolate", ["linear"], ["zoom"], 8, width(1.4, 1.5), 12, width(2.6, 3), 16, width(5, 5)],
            "line-offset": ["interpolate", ["linear"], ["zoom"], 8, 0.9, 12, 2.4, 16, 6],
          },
        },
      ],
    };
  }

  const empty = () => ({ type: "FeatureCollection", features: [] });

  function createMap() {
    maplibregl.addProtocol("pmtiles", new pmtiles.Protocol().tile);
    document.body.classList.toggle("dark", isDark());
    map = new maplibregl.Map({
      container: "map",
      style: mapStyle(isDark(), currentData()),
      center: [10.0, 53.56],
      zoom: 10.3,
      minZoom: 8,
      maxBounds: [[8.9, 53.0], [11.1, 54.1]],
      attributionControl: { compact: true },
      pitchWithRotate: false,
      dragRotate: false,
    });
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
    map.on("click", (e) => {
      const r = 10; // grosszuegige Trefferflaeche fuer Finger
      const hit = map.queryRenderedFeatures([[e.point.x - r, e.point.y - r], [e.point.x + r, e.point.y + r]], { layers: ["flow", "flow-low"] });
      if (hit.length) openPopup(hit[0].properties, e.lngLat);
    });
    for (const id of ["flow", "flow-low"]) {
      map.on("mouseenter", id, () => (map.getCanvas().style.cursor = "pointer"));
      map.on("mouseleave", id, () => (map.getCanvas().style.cursor = ""));
    }
    map.on("moveend", () => {
      labelStations();
      if (state.scale === "auto") refreshScale(false);
    });
    map.on("zoomend", labelStations);
  }

  function currentData() {
    return { type: "FeatureCollection", features };
  }
  function pushData() {
    const src = map && map.getSource("flow");
    if (src) src.setData(currentData());
    labelStations();
  }

  // ---- Auswertung auf die Abschnitte legen ----
  function applyResult() {
    const byKey = new Map(result.edges.map((e) => [e.k, e]));
    features = [];
    for (const f of shape.features) {
      const e = byKey.get(f.properties.k);
      if (!e) continue;
      features.push({
        type: "Feature",
        geometry: f.geometry,
        properties: { k: e.k, a: e.a, b: e.b, n: e.n, mean: e.mean, se: e.se, gain: e.gain, loss: e.loss, amb: e.amb ? 1 : 0, end: e.end ? 1 : 0, by: JSON.stringify(e.by), ok: e.n >= MIN_N ? 1 : 0, v: 0 },
      });
    }
    refreshScale(true);
    renderRanking();
    renderReasons(result.reasons);
    const total = result.edges.reduce((sum, e) => sum + e.n, 0);
    const days = result.days;
    setStatus(days ? `${nf.format(total)} ausgewertete Fahrtabschnitte aus ${days} ${days === 1 ? "Tag" : "Tagen"} mit Messdaten.` : "Für diese Auswahl gibt es noch keine Messdaten.");
  }

  function setStatus(text, error) {
    const el = $("status");
    el.textContent = text;
    el.classList.toggle("err", !!error);
  }

  // ---- Verspaetungsgruende (unter der Karte) ----
  const DATE_FMT = new Intl.DateTimeFormat("de-DE", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  function fmtPercent(share) { // 33 %, 9,3 %, 0,2 %: unter 10 eine Nachkommastelle
    const pct = share * 100;
    if (pct === 0) return "0 %";
    if (pct < 0.05) return "<0,1 %";
    return (pct < 9.95 ? pct.toFixed(1).replace(".", ",") : String(Math.round(pct))) + " %";
  }
  const fmtDay = (iso) => DATE_FMT.format(new Date(iso + "T00:00:00Z"));

  function renderReasons(r) {
    const box = $("reasons");
    if (!r) { box.hidden = true; return; }
    box.hidden = false;
    const list = $("reason-list"), note = $("reason-note"), source = $("reason-source");
    list.replaceChildren();
    if (!r.delayed) {
      box.hidden = true;
      return;
    }
    // Nur Gruende mit Zahlen; "Keine Angabe" steht nicht als Zeile, der Anteil steht im Text darunter
    const none = r.items.find(([name]) => name === "Keine Angabe");
    const items = r.items.filter(([name, count]) => name !== "Keine Angabe" && count > 0).map(([name, count]) => ({ name, share: count / r.delayed }));
    items.sort((a, b) => b.share - a.share);
    if (!items.length) {
      box.hidden = true;
      return;
    }
    for (const it of items) {
      const li = document.createElement("li");
      const top = document.createElement("div");
      top.className = "top";
      const nm = document.createElement("span");
      nm.className = "nm";
      nm.textContent = it.name;
      const pc = document.createElement("span");
      pc.className = "pc";
      pc.textContent = fmtPercent(it.share);
      top.append(nm, pc);
      const track = document.createElement("div");
      track.className = "track";
      track.setAttribute("aria-hidden", "true");
      const fill = document.createElement("div");
      fill.className = "fill";
      fill.style.width = Math.min(100, it.share * 100) + "%";
      track.append(fill);
      li.append(top, track);
      list.append(li);
    }
    const groups = new Map(); // Linien nach Beginn der Erfassung gruppieren: "S5, S7 (seit 28.10.), S1, U1 (seit 3.12.)"
    for (const l of r.lines) groups.set(r.since[l], [...(groups.get(r.since[l]) || []), l]);
    const covered = [...groups].sort().map(([d, ls]) => `${ls.join(", ")} (seit ${Number(d.slice(8))}.${Number(d.slice(5, 7))}.)`).join("; ");
    note.textContent = `${nf.format(r.delayed)} verspätete Halte ausgewertet. Einbezogene Linien: ${covered}.` + (none ? ` Bei ${fmtPercent(none[1] / r.delayed)} der verspäteten Halte war kein Grund bekannt.` : "");
    source.textContent = `Quelle: HVV Geofox (Störungsmeldungen), eigene Messungen und Berechnungen. Stand: ${fmtDay(r.asof)}.`;
  }

  function lineText(e) {
    const by = e.by || [];
    if (!by.length) return "";
    const first = by.slice(0, 2).map(([l, d]) => `${l} → ${d}`).join(", ");
    return by.length > 2 ? `${first} u. a.` : first;
  }

  function renderRanking() {
    const ok = result.edges.filter((e) => e.n >= RANK_MIN_N);
    const worst = [...ok].sort((a, b) => b.mean - a.mean).filter((e) => e.mean > 0).slice(0, RANK_SIZE);
    const best = [...ok].sort((a, b) => a.mean - b.mean).filter((e) => e.mean < 0).slice(0, RANK_SIZE);
    fill($("list-worst"), worst, "loss");
    fill($("list-best"), best, "gain");
  }

  function fill(list, items, kind) {
    list.replaceChildren();
    if (!items.length) {
      const li = document.createElement("li");
      li.className = "mute";
      li.textContent = "Keine belastbaren Werte.";
      list.append(li);
      return;
    }
    for (const e of items) {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      const nm = document.createElement("span");
      nm.className = "nm";
      nm.textContent = `${e.a} → ${e.b}`;
      const ln = document.createElement("span");
      ln.className = "ln";
      ln.textContent = lineText(e);
      nm.append(ln);
      const v = document.createElement("span");
      v.className = "v " + kind;
      v.textContent = fmtSec(e.mean);
      btn.append(nm, v);
      btn.addEventListener("click", () => focusEdge(e.k));
      li.append(btn);
      list.append(li);
    }
  }

  function focusEdge(key) {
    const f = features.find((x) => x.properties.k === key);
    if (!f) return;
    const at = midpoint(f.geometry.coordinates);
    if (window.matchMedia("(max-width: 759px)").matches) $("panel").classList.add("folded"), $("fold").setAttribute("aria-expanded", "false");
    map.easeTo({ center: at, zoom: Math.max(map.getZoom(), 13), duration: 500 });
    openPopup(f.properties, { lng: at[0], lat: at[1] });
  }

  function openPopup(p, lngLat) {
    if (popup) popup.remove();
    const root = document.createElement("div");
    root.className = "pop";
    const h = document.createElement("h3");
    h.textContent = `${p.a} → ${p.b}`;
    const kind = p.mean > 0 ? "loss" : p.mean < 0 ? "gain" : "";
    const big = document.createElement("div");
    big.className = "big " + kind;
    big.textContent = fmtSec(p.mean, 1) + " ";
    const small = document.createElement("small");
    small.textContent = `im Mittel (±${String(p.se).replace(".", ",")} s)`;
    big.append(small);
    const sum = document.createElement("p");
    sum.textContent = p.mean > 0 ? "Hier kommt im Schnitt Verspätung dazu." : p.mean < 0 ? "Hier holen die Züge im Schnitt auf." : "Im Schnitt keine Änderung.";
    const share = document.createElement("p");
    share.textContent = `${p.loss} % der Fahrten verlieren mindestens 1 min, ${p.gain} % holen mindestens 1 min auf.`;
    const n = document.createElement("p");
    n.className = "mu";
    n.textContent = `${nf.format(p.n)} Fahrten${p.ok ? "" : " – zu wenige für eine sichere Aussage"}`;
    root.append(h, big, sum, share, n);
    let by = [];
    try { by = JSON.parse(p.by); } catch (e) { /* ohne Aufschluesselung */ }
    if (by.length) {
      const table = document.createElement("table");
      for (const [line, dir, count, mean] of by) {
        const tr = document.createElement("tr");
        const a = document.createElement("td");
        a.textContent = `${line} → ${dir}`;
        const b = document.createElement("td");
        b.textContent = `${fmtSec(mean)} · ${nf.format(count)}`;
        tr.append(a, b);
        table.append(tr);
      }
      root.append(table);
    }
    for (const [flag, text] of [[p.end, "Wert bezieht sich auf die Ankunft am Endhalt."], [p.amb, "Ringlinie: Fahrtrichtungen lassen sich nicht sicher trennen, der Wert ist ungenauer."]]) {
      if (!flag) continue;
      const note = document.createElement("p");
      note.className = "mu";
      note.textContent = text;
      root.append(note);
    }
    popup = new maplibregl.Popup({ maxWidth: "300px", closeButton: true, focusAfterOpen: false }).setLngLat(lngLat).setDOMContent(root).addTo(map);
  }

  // ---- Beschriftung: Ortsnamen und Haltestellen ----
  const PLACE_MINZOOM = { c: 0, t: 8, a: 9, s: 10, q: 11, n: 11.8, v: 11.5, h: 13 };
  const loadPlaces = () => (places = places || fetch("/tiles/places.json").then((r) => (r.ok ? r.json() : [])).catch(() => []));

  let labelRun = 0;
  async function labelStations() {
    if (!map) return;
    const run = ++labelRun;
    const data = await loadPlaces();
    if (run !== labelRun) return; // neuere Anfrage ueberholt diese
    labels.forEach((m) => m.remove());
    labels = [];
    const zoom = map.getZoom(), b = map.getBounds(), taken = [];
    const put = (name, x, y, cls) => {
      if (!b.contains([x, y])) return;
      const p = map.project([x, y]);
      const w = name.length * 6.5 + 8, box = [p.x - w / 2, p.y - 8, p.x + w / 2, p.y + 8];
      if (taken.some((t) => box[0] < t[2] && box[2] > t[0] && box[1] < t[3] && box[3] > t[1])) return;
      taken.push(box);
      const el = document.createElement("div");
      el.className = cls;
      el.textContent = name;
      labels.push(new maplibregl.Marker({ element: el, anchor: "center", offset: cls === "stn" ? [0, -12] : [0, 0] }).setLngLat([x, y]).addTo(map));
    };
    if (zoom >= 12) { // Haltestellen: Name am Anfang des Abschnitts
      const seen = new Set();
      for (const f of features) {
        const name = f.properties.a;
        if (seen.has(name)) continue;
        seen.add(name);
        const c = f.geometry.coordinates[0];
        put(name, c[0], c[1], "stn");
        if (taken.length > 120) break;
      }
    }
    for (const [name, x, y, kind] of data) {
      if (zoom < PLACE_MINZOOM[kind] || zoom >= 12.5 && "nvh".indexOf(kind) < 0) continue;
      put(name, x, y, "place " + kind);
    }
  }

  // ---- Daten laden ----
  function query() {
    const q = new URLSearchParams({ period: state.period });
    if (state.day !== "") q.set("day", state.day);
    if (state.part !== "") q.set("part", state.part);
    if (state.line) q.set("lines", state.line);
    else if (state.mode) q.set("mode", state.mode);
    return q.toString();
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(load, 120);
  }

  async function load() {
    if (abort) abort.abort();
    abort = new AbortController();
    setStatus("Lade Auswertung …");
    try {
      if (!shape) {
        const r = await fetch("/api/flow/shape", { signal: abort.signal });
        if (!r.ok) throw new Error(r.status);
        shape = await r.json();
      }
      const r = await fetch("/api/flow?" + query(), { signal: abort.signal });
      if (!r.ok) throw new Error(r.status);
      result = await r.json();
      applyResult();
      if (!result.days) setTimeout(schedule, 30000); // Tagesdateien werden gerade gerechnet
    } catch (e) {
      if (e.name === "AbortError") return;
      setStatus("Die Auswertung ist gerade nicht erreichbar.", true);
    }
  }

  // ---- Bedienfeld ----
  function bindSegment(id, key) {
    const group = $(id);
    group.addEventListener("click", (ev) => {
      const btn = ev.target.closest("button");
      if (!btn) return;
      state[key] = btn.dataset.v;
      for (const b of group.querySelectorAll("button")) b.setAttribute("aria-pressed", String(b === btn));
      if (key === "mode") syncLines();
      schedule();
    });
  }

  function syncLines() { // die Linienauswahl zeigt nur Linien des gewaehlten Verkehrsmittels
    const select = $("f-line");
    const keep = state.line;
    select.replaceChildren(new Option("Alle Linien", ""));
    for (const line of info.lines) if (!state.mode || line[0] === state.mode) select.append(new Option(line, line));
    state.line = [...select.options].some((o) => o.value === keep) ? keep : "";
    select.value = state.line;
  }

  // Sichtbare Abschnitte (mindestens ein Punkt im Kartenausschnitt, genug Fahrten)
  function visibleMeans() {
    if (!map) return [];
    const b = map.getBounds();
    return features.filter((f) => f.properties.ok && f.geometry.coordinates.some((c) => b.contains(c))).map((f) => f.properties.mean);
  }

  // Skala setzen (fest oder aus dem Ausschnitt), Werte neu normieren, Legende nachziehen; `force`: auch ohne Aenderung neu zeichnen
  function refreshScale(force) {
    let next = Number(state.scale);
    if (state.scale === "auto") next = autoScale(visibleMeans()) || scaleNow;
    const changed = next !== scaleNow;
    scaleNow = next;
    $("t-lo").textContent = MINUS + scaleNow + " s";
    $("t-hi").textContent = "+" + scaleNow + " s";
    $("scale-hint").textContent = state.scale === "auto" ? "Die Skala passt sich dem sichtbaren Kartenausschnitt an." : "";
    if (!changed && !force) return;
    for (const f of features) f.properties.v = normalize(f.properties.mean, scaleNow);
    pushData();
  }

  function applyTheme() {
    document.body.classList.toggle("dark", isDark());
    const svg = isDark()
      ? '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8M8 0a.5.5 0 0 1 .5.5v2a.5.5 0 0 1-1 0v-2A.5.5 0 0 1 8 0m0 13a.5.5 0 0 1 .5.5v2a.5.5 0 0 1-1 0v-2A.5.5 0 0 1 8 13m8-5a.5.5 0 0 1-.5.5h-2a.5.5 0 0 1 0-1h2A.5.5 0 0 1 16 8M3 8a.5.5 0 0 1-.5.5h-2a.5.5 0 0 1 0-1h2A.5.5 0 0 1 3 8"/></svg>'
      : '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 .278a.77.77 0 0 1 .08.858 7.2 7.2 0 0 0-.878 3.46c0 4.021 3.278 7.277 7.318 7.277q.792-.001 1.533-.16a.79.79 0 0 1 .81.316.73.73 0 0 1-.031.893A8.35 8.35 0 0 1 8.344 16C3.734 16 0 12.286 0 7.71 0 4.266 2.114 1.312 5.124.06A.75.75 0 0 1 6 .278"/></svg>';
    $("theme").innerHTML = svg;
  }

  async function init() {
    const fold = $("fold");
    fold.addEventListener("click", () => {
      const folded = $("panel").classList.toggle("folded");
      fold.setAttribute("aria-expanded", String(!folded));
      fold.setAttribute("aria-label", folded ? "Bedienfeld ausklappen" : "Bedienfeld einklappen");
    });
    if (window.matchMedia("(max-width: 759px)").matches) fold.click(); // Handy: Karte zuerst
    $("theme").addEventListener("click", () => {
      const next = isDark() ? "light" : "dark";
      document.documentElement.dataset.theme = next;
      store.set("hvv.theme", next);
      applyTheme();
      map.setStyle(mapStyle(isDark(), currentData()));
    });
    applyTheme();
    bindSegment("f-mode", "mode");
    bindSegment("f-period", "period");
    bindSegment("f-day", "day");
    bindSegment("f-part", "part");
    $("f-line").addEventListener("change", (e) => { state.line = e.target.value; schedule(); });
    $("f-scale").addEventListener("change", (e) => { state.scale = e.target.value; refreshScale(true); });
    refreshScale(true);
    createMap();
    try {
      const r = await fetch("/api/flow/info");
      if (!r.ok) throw new Error(r.status);
      info = await r.json();
    } catch (e) {
      setStatus("Die Verspätungskarte ist hier nicht eingeschaltet.", true);
      return;
    }
    const part = $("f-part");
    const hours = info.partHours || [];
    for (const [value, text, range] of [["", "Alle", ""], ...info.parts.map((t, i) => [String(i), t, hours[i] || ""])]) {
      const b = document.createElement("button");
      b.type = "button";
      b.dataset.v = value;
      b.textContent = text;
      if (range) {
        const small = document.createElement("small");
        small.textContent = range;
        b.append(small);
      }
      b.setAttribute("aria-pressed", String(value === ""));
      part.append(b);
    }
    syncLines();
    load();
  }

  window.addEventListener("DOMContentLoaded", init);
  window.__delay = { fmtSec, normalize, midpoint, fmtPercent, autoScale }; // fuer Tests
})();
