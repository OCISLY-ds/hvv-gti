"use strict";
// Routenplaner fuers Handy: Start/Ziel als Haltestelle, Adresse, Sehenswuerdigkeit oder aktueller Standort, Verbindungen mit
// Echtzeit und gemessener Zuverlaessigkeit. Laeuft ohne Karte und ohne Bibliotheken.
(function (root) {
  const $ = (id) => document.getElementById(id);
  const node = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const hhmm = (ts) => new Date(ts * 1000).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
  const num = (v) => String(v).replace(".", ",");
  // Dauer: 81 min -> "1h 21 min", 120 min -> "2h"
  const dur = (min) => {
    const m = Math.round(min);
    if (m < 60) return `${m} min`;
    return m % 60 ? `${Math.floor(m / 60)}h ${m % 60} min` : `${m / 60}h`;
  };
  const pct = (v) => `${num(v)} %`;
  const tone = (v) => (v >= 90 ? "good" : v >= 75 ? "mid" : "bad");

  const store = {
    get(key) { try { return localStorage.getItem(key); } catch (e) { return null; } },
    set(key, value) { try { localStorage.setItem(key, value); } catch (e) { /* ohne Speicher geht alles weiter */ } },
  };

  async function getJson(url, signal) {
    let response;
    try {
      response = await fetch(url, { cache: "no-store", signal });
    } catch (e) {
      if (e && e.name === "AbortError") throw e;
      throw new Error("Keine Verbindung zum Server. Bitte Netz prüfen und erneut versuchen.");
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Fehler ${response.status}`);
    return data;
  }

  async function postJson(url, body) {
    let response;
    try {
      response = await fetch(url, { method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    } catch (e) {
      throw new Error("Keine Verbindung zum Server. Bitte Netz prüfen und erneut versuchen.");
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Fehler ${response.status}`);
    return data;
  }

  // ---- Symbole (feste Zeichenketten, keine Daten) ----

  const svg = (inner, fill) => `<svg viewBox="0 0 24 24" fill="${fill || "none"}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${inner}</svg>`;
  const ICONS = {
    locate: svg('<circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="7.5"/><path d="M12 2.5v2.5M12 19v2.5M2.5 12H5M19 12h2.5"/>'),
    clear: svg('<circle cx="12" cy="12" r="9.5" fill="currentColor" stroke="none" opacity=".16"/><path d="M8.6 8.6l6.8 6.8M15.4 8.6l-6.8 6.8"/>'),
    swap: svg('<path d="M8 20V5M8 5L4.5 8.5M8 5l3.5 3.5M16 4v15M16 19l-3.5-3.5M16 19l3.5-3.5"/>'),
    station: svg('<rect x="5.5" y="3.5" width="13" height="13" rx="3.5"/><path d="M5.5 11h13M8.5 20.5L10 16.5M15.5 20.5L14 16.5"/><circle cx="9" cy="13.6" r=".6" fill="currentColor"/><circle cx="15" cy="13.6" r=".6" fill="currentColor"/>'),
    address: svg('<path d="M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 0 1 13 0c0 5.4-6.5 11-6.5 11z"/><circle cx="12" cy="10" r="2.3"/>'),
    poi: svg('<path d="M12 3.6l2.6 5.3 5.8.8-4.2 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.2-4.1 5.8-.8z"/>'),
    recent: svg('<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>'),
    bus: svg('<rect x="4.5" y="3.5" width="15" height="14" rx="3"/><path d="M4.5 10.5h15M7.5 20.5v-3M16.5 20.5v-3"/><circle cx="8.3" cy="14" r=".9" fill="currentColor" stroke="none"/><circle cx="15.7" cy="14" r=".9" fill="currentColor" stroke="none"/>'),
    sbahn: svg('<circle cx="12" cy="12" r="8.6"/><path d="M15.2 9.3c-.6-1-1.7-1.5-3.1-1.5-1.7 0-2.8.8-2.8 2 0 3.1 6 1.4 6 4.4 0 1.3-1.3 2.1-3 2.1-1.4 0-2.5-.5-3.2-1.6"/>'),
    ubahn: svg('<rect x="3.6" y="3.6" width="16.8" height="16.8" rx="3.8"/><path d="M8.6 7.8v5.2a3.4 3.4 0 0 0 6.8 0V7.8"/>'),
    train: svg('<path d="M9.5 2.8h5M12 2.8v2"/><rect x="5.5" y="4.8" width="13" height="12.7" rx="3"/><path d="M5.5 11.2h13M8.3 21l1.6-3.5M15.7 21l-1.6-3.5"/><circle cx="9" cy="14.3" r=".8" fill="currentColor" stroke="none"/><circle cx="15" cy="14.3" r=".8" fill="currentColor" stroke="none"/>'),
    ship: svg('<path d="M4 15.5l1.8 3.7h12.4l1.8-3.7zM7.5 15V9.5h9V15M12 9.5V5.5M9.5 5.5h5"/>'),
    stay: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M8 15A7 7 0 1 1 8 1a7 7 0 0 1 0 14m0 1A8 8 0 1 0 8 0a8 8 0 0 0 0 16"/><path d="m10.97 4.97-.02.022-3.473 4.425-2.093-2.094a.75.75 0 0 0-1.06 1.06L6.97 11.03a.75.75 0 0 0 1.079-.02l3.992-4.99a.75.75 0 0 0-1.071-1.05"/></svg>',
    refresh: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path fill-rule="evenodd" d="M8 3a5 5 0 1 0 4.546 2.914.5.5 0 0 1 .908-.417A6 6 0 1 1 8 2z"/><path d="M8 4.466V.534a.25.25 0 0 1 .41-.192l2.36 1.966c.12.1.12.284 0 .384L8.41 4.658A.25.25 0 0 1 8 4.466"/></svg>',
    chevron: svg('<path d="M5.5 9l6.5 6.5L18.5 9"/>'),
    up: svg('<path d="M12 19V5M5.5 11.5L12 5l6.5 6.5"/>'),
    down: svg('<path d="M12 5v14M5.5 12.5L12 19l6.5-6.5"/>'),
    walk: svg('<circle cx="13" cy="4.6" r="1.8" fill="currentColor"/><path d="M9.5 21.5l1.7-6.3-2.3-2.2v-4l-1.8 2.2M13 8.5l1.7 3.2 3 .8M11.2 15.2l3.5 1.6.9 4.7M8.9 9.1l3.6-1.4c.4-.1.9.1 1 .5"/>'),
    swapStop: svg('<path d="M7 7h12M7 7l3-3M7 7l3 3M17 17H5m12 0l-3-3m3 3l-3 3"/>'),
    // Funksymbol fuer Echtzeit: Punkt und zwei Bogen, die nacheinander aufleuchten (CSS .live)
    live: '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false"><g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path class="w1" d="M3 8.2a4.8 4.8 0 0 1 4.8 4.8"/><path class="w2" d="M3 3.2A9.8 9.8 0 0 1 12.8 13"/></g><circle cx="3.6" cy="12.4" r="1.7" fill="currentColor"/></svg>',
  };
  // Verkehrsmittel-Logos im Filter: gruener S-Kreis, blaues U, rotes Bus- und graues Regionalzug-Schild (Farben wie lineColor)
  const logo = (color, shape, inner) => `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">${shape.replace("/>", ` fill="${color}"/>`)}<g fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${inner}</g></svg>`;
  const BOX = '<rect x="1" y="1" width="22" height="22" rx="5"/>';
  Object.assign(ICONS, {
    star: ICONS.poi,
    starFill: svg(ICONS.poi.match(/<path[^>]*\/>/)[0], "currentColor"),
    logoS: logo("#2ca147", '<circle cx="12" cy="12" r="11"/>', '<path stroke-width="2.4" d="M15.2 9.3c-.6-1-1.7-1.5-3.1-1.5-1.7 0-2.8.8-2.8 2 0 3.1 6 1.4 6 4.4 0 1.3-1.3 2.1-3 2.1-1.4 0-2.5-.5-3.2-1.6"/>'),
    logoU: logo("#1a6fb5", BOX, '<path stroke-width="2.4" d="M8.4 6.8v6.2a3.6 3.6 0 0 0 7.2 0V6.8"/>'),
    logoBus: logo("#d52b1e", BOX, '<rect x="5.5" y="4.5" width="13" height="12" rx="2.5"/><path d="M5.5 10h13M8 19.5v-3M16 19.5v-3"/>'),
    logoTrain: logo("#5b6785", BOX, '<rect x="6" y="4" width="12" height="11.5" rx="2.5"/><path d="M6 10h12M8.5 20l1.5-4.5M15.5 20L14 15.5"/>'),
  });
  const icon = (name, cls) => {
    const n = node("span", cls || "");
    n.innerHTML = ICONS[name];
    return n;
  };
  // Verkehrsmittel: Bus, S-Bahn, U-Bahn, Regionalzug, Faehre (mode kommt vom Server: B, X, S, U, R, Z, F)
  const MODES = { B: ["bus", "Bus"], X: ["bus", "XpressBus"], S: ["sbahn", "S-Bahn"], U: ["ubahn", "U-Bahn"], R: ["train", "Regionalzug"], Z: ["train", "Zug"], F: ["ship", "Fähre"] };
  const modeOf = (leg) => MODES[leg.mode] || (/^\d/.test(leg.line || "") ? MODES.B : MODES.Z);
  const KIND = { STATION: ["station", "Haltestelle"], ADDRESS: ["address", "Adresse"], POI: ["poi", "Ort"] };

  // ---- Linien: Farbe und Schild ----

  const COLORS = {};
  const FALLBACK = { U: "#1a6fb5", R: "#5b6785", X: "#a61e8c", S: "#2ca147" };
  function lineColor(leg) {
    const name = leg.line || "";
    const found = COLORS[name] || COLORS[name.replace(/^([SU]\d)\d$/, "$1")];
    if (found && !/^#f{3,6}$/i.test(found)) return found;
    if (leg.mode === "B") return "#d52b1e";
    return FALLBACK[name[0]] || "#5b6785";
  }

  function badge(line, mode) {
    const wrap = node("span", "lb");
    const img = new Image();
    img.alt = line;
    img.onerror = () => {
      wrap.replaceChildren();
      const t = node("span", "lb-t", line);
      const color = lineColor({ line, mode });
      t.style.background = color;
      if (/^R[EB]/.test(line)) t.classList.add("light");
      wrap.append(t);
    };
    img.src = `/icon/${encodeURIComponent(line)}.svg`;
    if (/^R[EB]/.test(line)) img.className = "on-white";
    wrap.append(img);
    return wrap;
  }

  // ---- Orte (Start/Ziel) ----

  const MY_LOCATION = "Mein Standort";
  const MIN_QUERY = 3; // Vorschlaege erst ab 3 Zeichen (spart Abrufe beim GTI-Konto), die Suche selbst loest auch 2 Zeichen auf
  const RECENT_KEY = "hvv.recent";
  const placeKey = (p) => `${p.type}:${p.id || p.label}`;

  function recents() {
    try {
      const list = JSON.parse(store.get(RECENT_KEY) || "[]");
      return Array.isArray(list) ? list.filter((p) => p && p.type && p.label).slice(0, 6) : [];
    } catch (e) {
      return [];
    }
  }
  function remember(place) {
    if (place.type === "COORDINATE") return; // der Standort aendert sich
    const keep = recents().filter((p) => placeKey(p) !== placeKey(place));
    keep.unshift({ type: place.type, id: place.id, name: place.name, city: place.city, label: place.label, x: place.x, y: place.y });
    store.set(RECENT_KEY, JSON.stringify(keep.slice(0, 6)));
  }

  // Abfrageparameter: Haltestellen als nackte ID, alles andere als JSON (der Server prueft es)
  // Start und Ziel meinen denselben Ort: gleiche ID, sonst (Standort, Adresse ohne ID) nahezu gleiche Koordinate (ca. 10 m)
  function samePlace(a, b) {
    if (a.id && b.id) return a.id === b.id;
    return [a.x, a.y, b.x, b.y].every((v) => typeof v === "number") && Math.abs(a.x - b.x) < 0.0001 && Math.abs(a.y - b.y) < 0.0001;
  }

  function placeParam(p) {
    if (p.type === "STATION") return p.id;
    return JSON.stringify({ type: p.type, id: p.id || undefined, name: p.name, city: p.city || undefined, x: p.x, y: p.y });
  }

  function locate() {
    return new Promise((resolve, reject) => {
      if (!navigator.geolocation) return reject(new Error("Dieses Gerät kann den Standort nicht bestimmen."));
      if (root.isSecureContext === false) return reject(new Error("Der Standort ist nur über eine verschlüsselte Verbindung (https) verfügbar. Bitte Adresse eintippen."));
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve({ type: "COORDINATE", name: MY_LOCATION, label: MY_LOCATION, x: pos.coords.longitude, y: pos.coords.latitude }),
        (err) => reject(new Error(err.code === 1 ? "Der Standortzugriff ist blockiert. Bitte in den Browser-Einstellungen erlauben oder die Adresse eintippen." : err.code === 3 ? "Der Standort wurde nicht rechtzeitig gefunden. Bitte erneut versuchen." : "Der Standort ist gerade nicht verfügbar.")),
        { enableHighAccuracy: false, timeout: 12000, maximumAge: 60000 },
      );
    });
  }

  // Eingabefeld mit Vorschlagsliste (Combobox nach WAI-ARIA)
  function Field(which, hooks) {
    const el = document.querySelector(`.field[data-which="${which}"]`);
    const input = el.querySelector("input");
    const list = el.querySelector(".sugg");
    const clear = el.querySelector(".clear");
    const locateBtn = el.querySelector(".locate");
    let place = null, items = [], active = -1, seq = 0, timer = null, closeTimer = null, controller = null;

    const field = {
      get place() { return place; },
      get text() { return input.value.trim(); },
      input,
      set(p, text) {
        place = p || null;
        input.value = p ? p.label : text || "";
        sync();
      },
      focus() { input.focus(); },
    };

    function sync() {
      clear.hidden = !input.value;
    }
    function close() {
      list.hidden = true;
      input.setAttribute("aria-expanded", "false");
      input.removeAttribute("aria-activedescendant");
      active = -1;
    }
    function open() {
      list.hidden = false;
      input.setAttribute("aria-expanded", "true");
    }
    function setActive(i) {
      const opts = list.querySelectorAll('[role="option"]');
      active = i;
      opts.forEach((opt, n) => opt.setAttribute("aria-selected", String(n === i)));
      if (i >= 0 && opts[i]) {
        input.setAttribute("aria-activedescendant", opts[i].id);
        opts[i].scrollIntoView({ block: "nearest" });
      } else input.removeAttribute("aria-activedescendant");
    }
    function heading(text) {
      const h = node("li", "head", text);
      h.setAttribute("role", "presentation");
      return h;
    }
    function state(text) {
      list.replaceChildren();
      const li = node("li", "state", text);
      li.setAttribute("role", "presentation");
      list.append(li);
      items = [];
      open();
    }
    function option(entry, n) {
      const li = node("li");
      li.id = `${which}-opt-${n}`;
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", "false");
      const ic = icon(entry.icon, "ic");
      const text = node("span", "tx");
      text.append(node("span", "nm", entry.title));
      if (entry.sub) text.append(node("span", "sub", entry.sub));
      li.append(ic, text);
      li.addEventListener("click", () => entry.run());
      return li;
    }
    function render(entries, title) {
      list.replaceChildren();
      if (title) list.append(heading(title));
      items = entries;
      entries.forEach((entry, n) => list.append(option(entry, n)));
      active = -1;
      if (entries.length) open();
      else close();
    }
    const entryFor = (p, recent) => {
      const [ic, kind] = KIND[p.type] || KIND.STATION;
      return { icon: recent ? "recent" : ic, title: p.name || p.label, sub: [p.city && p.type !== "STATION" ? p.city : "", kind].filter(Boolean).join(" · "), place: p, run: () => choose(p) };
    };

    function choose(p) {
      // eine noch laufende Suche darf die Liste danach nicht wieder oeffnen
      clearTimeout(timer);
      seq++;
      if (controller) controller.abort();
      place = p;
      input.value = p.label;
      sync();
      remember(p);
      close();
      hooks.chosen(which);
    }

    async function useLocation() {
      locateBtn && locateBtn.classList.add("busy");
      try {
        const p = await locate();
        // Adresse zur Position: "Weidenbaumsweg 14, Hamburg" statt "Mein Standort" (Routing nutzt weiter die genaue Koordinate)
        try {
          const a = await Promise.race([getJson(`/api/reverse?x=${p.x}&y=${p.y}`), new Promise((_, no) => setTimeout(no, 4000))]);
          if (a.place && a.place.label) p.label = a.place.label;
        } catch (e) { /* ohne Adresse bleibt "Mein Standort" */ }
        choose(p);
      } catch (e) {
        input.focus();
        state(e.message);
      } finally {
        locateBtn && locateBtn.classList.remove("busy");
      }
    }

    function defaults() {
      const entries = [];
      if (which === "from") entries.push({ icon: "locate", title: MY_LOCATION, sub: "per GPS bestimmen", run: useLocation });
      const last = recents();
      last.forEach((p) => entries.push(entryFor(p, true)));
      render(entries);
      if (last.length) list.insertBefore(heading("Zuletzt gesucht"), list.querySelectorAll('[role="option"]')[entries.length - last.length]);
    }

    async function query(text) {
      const mine = ++seq;
      if (controller) controller.abort();
      controller = new AbortController();
      if (!items.length || list.hidden) state("Suche …");
      try {
        const data = await getJson(`/api/places?q=${encodeURIComponent(text)}`, controller.signal);
        if (mine !== seq) return;
        if (!data.places.length) {
          announce("Nichts gefunden");
          return state("Nichts gefunden. Bitte Schreibweise prüfen oder Straße mit Hausnummer und Ort eingeben.");
        }
        render(data.places.map((p) => entryFor(p, false)));
        announce(`${data.places.length} ${data.places.length === 1 ? "Vorschlag" : "Vorschläge"}`);
      } catch (e) {
        if (mine !== seq || (e && e.name === "AbortError")) return;
        state(e.message);
      }
    }

    input.addEventListener("input", () => {
      place = null;
      sync();
      clearTimeout(timer);
      const text = input.value.trim();
      if (text.length < MIN_QUERY) {
        seq++;
        if (controller) controller.abort();
        return text.length ? close() : defaults();
      }
      timer = setTimeout(() => query(text), 260);
    });
    input.addEventListener("focus", () => {
      clearTimeout(closeTimer);
      if (place) return input.select();
      const text = input.value.trim();
      if (!text) defaults();
      else if (text.length >= MIN_QUERY) query(text);
    });
    input.addEventListener("blur", () => {
      clearTimeout(timer);
      closeTimer = setTimeout(close, 150);
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (list.hidden || !items.length) return;
        e.preventDefault();
        setActive((active + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length);
      } else if (e.key === "Escape") {
        close();
      } else if (e.key === "Enter") {
        if (!list.hidden && items.length && !place) {
          e.preventDefault();
          items[active >= 0 ? active : 0].run();
        } else if (place || !input.value.trim()) {
          // fertig: weiter zum naechsten Feld bzw. Suche
          e.preventDefault();
          hooks.chosen(which);
        }
      }
    });
    // Tippen auf einen Vorschlag darf das Eingabefeld nicht verlassen (sonst schliesst die Liste vor dem Klick)
    list.addEventListener("pointerdown", (e) => e.preventDefault());
    clear.addEventListener("click", () => {
      place = null;
      input.value = "";
      sync();
      input.focus();
      defaults();
    });
    if (locateBtn) locateBtn.addEventListener("click", useLocation);
    clear.innerHTML = ICONS.clear;
    if (locateBtn) locateBtn.innerHTML = ICONS.locate;
    sync();
    return field;
  }

  // Textfeld ohne gewaehlten Vorschlag: den ersten Treffer der Suche nehmen
  async function resolve(field, signal) {
    if (field.place) return field.place;
    const text = field.text;
    if (text.length < 2) return null;
    const data = await getJson(`/api/places?q=${encodeURIComponent(text)}`, signal);
    const first = data.places[0];
    if (first) {
      field.set(first);
      remember(first);
    }
    return first || null;
  }

  // ---- Ergebnisdarstellung ----

  const delayClass = (min) => (min >= 5 ? "late2" : min >= 1 ? "late1" : "ok");
  const signed = (min) => (min > 0 ? `+${min}` : min < 0 ? `−${-min}` : "±0");
  const known = (v) => v !== null && v !== undefined;

  function timeCell(ts, delayMin, cancelled) {
    const cell = node("div", "tm");
    if (!known(ts)) return cell;
    const live = known(delayMin);
    if (live && delayMin !== 0 && !cancelled) {
      const plan = node("s", "plan", hhmm(ts));
      plan.setAttribute("aria-label", `geplant ${hhmm(ts)}`);
      cell.append(plan);
    }
    const big = node("span", "t " + (cancelled ? "late2 gone" : live ? delayClass(delayMin) : ""), hhmm(ts + (live && !cancelled ? delayMin * 60 : 0)));
    if (live && !cancelled) {
      const mark = node("span", "live");
      mark.innerHTML = ICONS.live;
      big.append(mark);
    }
    cell.append(big);
    if (live && delayMin !== 0 && !cancelled) cell.append(node("b", "dl " + delayClass(delayMin), `${signed(delayMin)} min`));
    return cell;
  }

  function stopRow(kind, ts, delayMin, name, platform, cancelled) {
    const row = node("div", "tl " + kind);
    const body = node("div", "body");
    const head = node("div", "sname");
    head.append(node("b", "", name || "–"));
    if (platform) head.append(node("span", "plat", platform));
    body.append(head);
    const tm = timeCell(ts, delayMin, cancelled);
    if (kind === "dep") tm.append(node("div", "rail")); // die Linie beginnt unter der Abfahrtszeit und endet an der Ankunftszeit
    row.append(tm, body);
    return row;
  }

  const stamp = (ts) => new Date(ts * 1000).toLocaleString("de-DE", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }) + " Uhr";

  // Meldung zur Fahrt (Bauarbeiten, Fahrplanaenderung ...): Titel immer sichtbar, Text und Gueltigkeit auf Tipp
  function noticeBox(info) {
    const box = node("div", "notice");
    box.append(node("div", "ntitle", info.summary));
    const more = node("div", "ndetail");
    more.hidden = true;
    if (info.from && info.to) more.append(node("div", "nmeta", `Gültigkeit: ${stamp(info.from)} – ${stamp(info.to)}`));
    if (info.text) more.append(node("p", "", info.text));
    for (const link of info.links || []) {
      const a = node("a", "", link.label);
      a.href = link.url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      more.append(a);
    }
    if (info.modified) more.append(node("div", "nmeta", `Letzte Änderung: ${stamp(info.modified)}`));
    if (more.childNodes.length) {
      const btn = node("button", "link", "Details anzeigen");
      btn.type = "button";
      btn.setAttribute("aria-expanded", "false");
      btn.addEventListener("click", () => {
        more.hidden = !more.hidden;
        btn.textContent = more.hidden ? "Details anzeigen" : "Details ausblenden";
        btn.setAttribute("aria-expanded", String(!more.hidden));
      });
      box.append(btn, more);
    }
    return box;
  }

  // ---- Weiterfahrt im selben Zug ----
  // Die GTI liefert manche Zuege als zwei Fahrten mit neuer Fahrtnummer (S5 Stade - Neugraben - Hbf) und markiert die zweite als "faehrt weiter".
  // Wir zeigen sie als eine Fahrt mit dem Wechselhalt als Zwischenhalt. Faellt ein Teil aus, bleibt es ein echter Umstieg.
  const stayed = (legs, i) => {
    const leg = legs[i];
    if (!leg.line || !leg.transfer || !leg.transfer.stay || leg.cancelled) return false;
    const before = legs.slice(0, i).reverse().find((l) => l.line);
    return !!before && !before.cancelled;
  };
  const joinRide = (a, b) => ({
    ...b, // Richtung, Ziel, Ankunft und Ausstiegs-Statistik vom letzten Teil
    from: a.from, dep: a.dep, depDelayMin: a.depDelayMin, origin: a.origin, transfer: a.transfer,
    stops: [...(a.stops || []), { name: a.to.name, time: b.dep, delayMin: b.depDelayMin, x: a.to.x, y: a.to.y, note: `${dur(b.transfer.waitMin)} Halt, sitzen bleiben` }, ...(b.stops || [])],
    stopCount: (a.stopCount || 0) + (b.stopCount || 0),
    durationMin: known(a.dep) && known(b.arr) ? Math.round((b.arr - a.dep) / 60) : null,
    noticeInfo: [...(a.noticeInfo || []), ...(b.noticeInfo || [])].filter((n, i, all) => all.findIndex((m) => m.summary === n.summary) === i),
    parts: [...(a.parts || [a]), b],
  });

  // ---- Fahrtverlauf: alle Halte der Fahrt, der gefahrene Abschnitt hervorgehoben ----
  const courseCache = new Map();
  const COURSE_TTL = 30000;
  const courseKey = (leg) => `${leg.serviceId || ""}|${leg.lineId}|${leg.from.id}|${Math.floor(leg.dep / 60)}`;
  const peekCourse = (leg) => (courseCache.get(courseKey(leg)) || {}).stops || null; // auch veraltet: besser als "laedt" bei jeder Aktualisierung
  function loadCourse(leg) {
    const key = courseKey(leg);
    const hit = courseCache.get(key);
    if (hit && hit.stops && Date.now() - hit.at < COURSE_TTL) return Promise.resolve(hit.stops);
    if (hit && hit.pending) return hit.pending;
    const params = new URLSearchParams({ line: leg.lineId, station: leg.from.id, time: String(Math.floor(leg.dep)), dir: leg.direction || "" });
    if (leg.serviceId) params.set("service", String(leg.serviceId));
    const pending = getJson(`/api/course?${params}`).then((d) => {
      courseCache.set(key, { at: Date.now(), stops: d.stops });
      return d.stops;
    });
    courseCache.set(key, { ...(hit || {}), pending });
    pending.catch(() => courseCache.delete(key));
    return pending;
  }

  // Verlaeufe der Teile einer zusammengelegten Fahrt: der Wechselhalt endet den einen und beginnt den naechsten, er steht nur einmal da
  const joinCourses = (lists) => lists.reduce((all, stops) => {
    const last = all[all.length - 1];
    if (last && stops.length && stops[0].id === last.id) return [...all.slice(0, -1), { ...last, dep: stops[0].dep, depDelayMin: stops[0].depDelayMin }, ...stops.slice(1)];
    return [...all, ...stops];
  }, []);
  const loadRideCourse = (leg) => (leg.parts ? Promise.all(leg.parts.map(loadCourse)).then(joinCourses) : loadCourse(leg));
  const peekRideCourse = (leg) => {
    if (!leg.parts) return peekCourse(leg);
    const lists = leg.parts.map(peekCourse);
    return lists.every(Boolean) ? joinCourses(lists) : null;
  };

  // Einstieg und Ausstieg im Verlauf: dieselbe Haltestelle kann zweimal vorkommen, deshalb zaehlt bei der Starthaltestelle auch die Zeit
  function ridden(stops, leg) {
    let from = stops.findIndex((s) => s.id === leg.from.id && s.dep && Math.abs(s.dep - leg.dep) <= 120);
    if (from < 0) from = stops.findIndex((s) => s.id === leg.from.id);
    const to = from < 0 ? -1 : stops.findIndex((s, i) => i > from && s.id === leg.to.id);
    return from >= 0 && to > from ? [from, to] : [-1, -1];
  }

  function renderCourse(panel, leg, stops) {
    panel.replaceChildren();
    if (!stops.length) return panel.append(node("div", "state", "Für diese Fahrt liegt kein Verlauf vor."));
    const [from, to] = ridden(stops, leg);
    const list = node("ol", "course-list");
    list.setAttribute("aria-label", `Fahrtverlauf ${leg.line} Richtung ${leg.direction || ""}`);
    stops.forEach((s, i) => {
      const inside = i >= from && i <= to && from >= 0;
      const row = node("li", "cstop" + (inside ? " in" : from >= 0 ? " out" : "") + (i === 0 ? " first" : "") + (i === stops.length - 1 ? " last" : "") + (s.cancelled ? " gone" : ""));
      const at = s.dep || s.arr;
      const delay = s.dep ? s.depDelayMin : s.arrDelayMin;
      const t = node("span", "tm2 " + (known(delay) ? delayClass(delay) : ""), at ? hhmm(at + (delay || 0) * 60) : "");
      const rail = node("span", "rl");
      rail.setAttribute("aria-hidden", "true");
      const name = node("span", "nm2", s.name || "–");
      if (i === from) name.append(node("small", "tag", "Einstieg"));
      if (i === to) name.append(node("small", "tag", "Ausstieg"));
      if (s.cancelled) name.append(node("small", "tag bad", "Halt entfällt"));
      row.append(t, rail, name);
      if (delay) row.append(node("span", "dm " + delayClass(delay), signed(delay)));
      list.append(row);
    });
    panel.append(node("div", "info", `${stops.length} Haltestellen von ${stops[0].name} bis ${stops[stops.length - 1].name}`), list);
  }

  function showCourse(panel, leg) {
    panel.style.setProperty("--c", lineColor(leg));
    const stale = peekRideCourse(leg);
    if (stale) renderCourse(panel, leg, stale);
    else panel.replaceChildren(node("div", "state", "Fahrtverlauf wird geladen …"));
    loadRideCourse(leg)
      .then((stops) => panel.isConnected && renderCourse(panel, leg, stops))
      .catch((e) => {
        if (!panel.isConnected || stale) return; // ein veralteter Verlauf bleibt stehen
        const box = node("div", "state err", `Fahrtverlauf nicht abrufbar: ${e.message}`);
        const retry = node("button", "link", "Erneut versuchen");
        retry.type = "button";
        retry.addEventListener("click", () => showCourse(panel, leg));
        panel.replaceChildren(box, retry);
      });
  }

  // Verteilung der Verspaetungen bei Ankunft (Klassen wie planner.HIST_EDGES_S) und die Ausfallquote als einfache Balken
  const HIST_LABELS = ["pünktlich", "bis 1 min", "bis 3 min", "bis 5 min", "bis 10 min", "bis 15 min", "über 15 min"];
  const HIST_TONES = ["good", "good", "good", "mid", "mid", "bad", "bad"]; // bis 3 min gilt als pünktlich
  function statChart(late, cancelPct) {
    if (!(late && Array.isArray(late.hist)) && !known(cancelPct)) return null;
    const box = node("div", "stat-chart");
    const row = (label, value, tone, max) => {
      const r = node("div", "sc-row");
      const bar = node("span", "sc-bar");
      const fill = node("span", "sc-fill " + tone);
      fill.style.width = `${Math.max(value > 0 ? 2 : 0, Math.min(100, (value / max) * 100))}%`;
      bar.append(fill);
      r.append(node("span", "sc-l", label), bar, node("span", "sc-v", pct(num(value))));
      return r;
    };
    if (late && Array.isArray(late.hist)) {
      const scope = late.scope === "ganze Linie" ? "ganze Linie" : /^Vorhalt/.test(late.scope) ? `${late.scope} (am Endhalt fehlen Messdaten)` : "dieser Halt";
      const when = { "gleiche Tagesart und Uhrzeit": "±1 Stunde um die Abfahrt", "gleiche Uhrzeit": "±1 Stunde um die Abfahrt, alle Wochentage", "alle Zeiten": "alle Tageszeiten" }[late.window] || late.window;
      box.append(node("div", "sc-h", "Verspätung bei Ankunft"), node("div", "sc-s", `${scope} · ${when} · letzte 30 Tage`));
      const max = Math.max(...late.hist, 1);
      late.hist.forEach((v, i) => box.append(row(HIST_LABELS[i], v, HIST_TONES[i], max)));
    }
    if (known(cancelPct)) {
      box.append(node("div", "sc-h", "Ausfälle der Linie"));
      box.append(row("fällt aus", cancelPct, cancelPct >= 5 ? "bad" : cancelPct >= 1 ? "mid" : "good", Math.max(cancelPct, 10)));
    }
    return box;
  }

  function rideCard(leg, legIndex, ctx) {
    const card = node("div", "leg");
    card.style.setProperty("--c", lineColor(leg));
    card.append(stopRow("dep", leg.dep, leg.depDelayMin, leg.from.name, leg.from.platform, leg.cancelled));

    const mid = node("div", "tl mid");
    const rail = node("div", "rail");
    const logo = node("span", "rt-logo");
    logo.append(badge(leg.line, leg.mode));
    rail.append(logo);
    const body = node("div", "body");
    // "Richtung XY" klappt den ganzen Fahrtverlauf auf (alle Halte von der Starthaltestelle bis zum Ziel der Linie)
    const canCourse = !!(leg.from && leg.from.id && leg.dep && (leg.serviceId || leg.lineId));
    const openKey = `${ctx && ctx.route ? ctx.route.key : ""}:${legIndex}`;
    const dir = node(canCourse ? "button" : "div", "dir" + (leg.cancelled ? " gone" : "") + (canCourse ? " has-course" : ""));
    dir.append(node("span", "", `Richtung ${leg.direction || "–"}`));
    body.append(dir);
    if (canCourse) {
      dir.type = "button";
      const panel = node("div", "course");
      const isOpen = state.courseOpen.has(openKey);
      panel.hidden = !isOpen;
      dir.append(icon("chevron"));
      dir.setAttribute("aria-expanded", String(isOpen));
      dir.classList.toggle("open", isOpen);
      body.append(panel);
      if (isOpen) showCourse(panel, leg);
      dir.addEventListener("click", () => {
        const open = panel.hidden;
        panel.hidden = !open;
        dir.setAttribute("aria-expanded", String(open));
        dir.classList.toggle("open", open);
        if (open) {
          state.courseOpen.add(openKey);
          showCourse(panel, leg);
        } else state.courseOpen.delete(openKey);
      });
    }
    if (ctx && leg.from.id && !leg.cancelled) {
      const alts = node("div", "alts");
      alts.hidden = true;
      body.append(alts);
      ctx.alts.push({ el: alts, leg: leg.parts ? leg.parts[0] : leg, index: legIndex });
    }
    if (leg.cancelled) body.append(node("div", "warn", "Diese Fahrt fällt aus."));
    for (const info of leg.noticeInfo || []) body.append(noticeBox(info));

    const details = node("div", "details");
    const stopsKey = `${ctx && ctx.route ? ctx.route.key : ""}:${legIndex}`;
    details.hidden = !state.stopsOpen.has(stopsKey); // bleibt beim Neuladen der Liste so, wie du es gelassen hast
    const hasDetails = ((leg.stops && leg.stops.length) || leg.origin) && leg.stopCount !== 1; // eine Haltestelle: nichts aufzuklappen
    const realMin = known(leg.dep) && known(leg.arr) ? (leg.arr + (leg.arrDelayMin || 0) * 60 - leg.dep - (leg.depDelayMin || 0) * 60) / 60 : leg.durationMin;
    const ride = known(realMin) ? ` (${dur(realMin)})` : "";
    const label = leg.stopCount ? `Fahre ${leg.stopCount} Haltestelle${leg.stopCount === 1 ? "" : "n"}${ride}` : `Fahrt${ride}`;
    const setPanel = (btn, panel, key, open) => {
      panel.hidden = !open;
      btn.setAttribute("aria-expanded", String(open));
      btn.classList.toggle("open", open);
      if (open) state.stopsOpen.add(key);
      else state.stopsOpen.delete(key);
    };
    let closeStat = () => {};
    const toggle = node(hasDetails ? "button" : "div", "more");
    toggle.append(node("span", "", label));
    if (hasDetails) {
      toggle.type = "button";
      toggle.setAttribute("aria-expanded", String(!details.hidden));
      toggle.classList.toggle("open", !details.hidden);
      toggle.append(icon("chevron"));
      toggle.addEventListener("click", () => {
        const open = details.hidden;
        setPanel(toggle, details, stopsKey, open);
        if (open) closeStat(); // Haltestellenliste und Statistik nie zugleich
      });
    }
    body.append(toggle, details); // Haltestellen direkt unter ihrem Knopf, die Statistik bleibt darunter
    const closeStops = () => hasDetails && setPanel(toggle, details, stopsKey, false);

    const st = leg.stats;
    const MIN_N = 100; // kleinere Stichproben sagen zu wenig: dann gar nichts zeigen
    const bits = [];
    const lateOk = st && st.alight && st.alight.n >= MIN_N;
    const cancelOk = st && st.cancelRate > 0 && st.cancelN >= MIN_N; // 0 % in 30 Tagen heisst: die Quelle meldet fuer die Linie keine Ausfaelle, nicht dass nie etwas ausfaellt
    if (lateOk) bits.push(`pünktlich ${pct(st.alight.ontimePct)} · Ø ${num(st.alight.avgMin)} min${st.alight.scope === "ganze Linie" ? " (Linie gesamt)" : /^Vorhalt/.test(st.alight.scope) ? ` (${st.alight.scope})` : ""}`);
    if (cancelOk) bits.push(`Ausfälle ${pct(num(st.cancelRate))}`);
    if (bits.length) {
      const chart = statChart(lateOk ? st.alight : null, cancelOk ? st.cancelRate : null);
      const statKey = `${stopsKey}:stat`;
      const toggle = node(chart ? "button" : "div", "stat" + (chart ? " stat-btn" : ""));
      toggle.append(node("span", "", bits.join(" · ")));
      if (chart) {
        chart.hidden = !state.stopsOpen.has(statKey);
        toggle.type = "button";
        toggle.setAttribute("aria-expanded", String(!chart.hidden));
        toggle.classList.toggle("open", !chart.hidden);
        toggle.append(icon("chevron"));
        closeStat = () => setPanel(toggle, chart, statKey, false);
        toggle.addEventListener("click", () => {
          const open = chart.hidden;
          setPanel(toggle, chart, statKey, open);
          if (open) closeStops();
        });
      }
      body.append(toggle);
      if (chart) body.append(chart);
    }

    if (leg.origin) details.append(node("div", "info", `Fahrt ab ${leg.origin}`));
    for (const stop of leg.stops || []) {
      const row = node("div", "stop");
      const name = node("span", "nm2", stop.name);
      if (stop.note) name.append(node("small", "tag", stop.note));
      row.append(node("span", "tm2 " + (known(stop.delayMin) ? delayClass(stop.delayMin) : ""), stop.time ? hhmm(stop.time + (stop.delayMin || 0) * 60) : ""), name);
      if (stop.delayMin) row.append(node("span", "dm " + delayClass(stop.delayMin), signed(stop.delayMin)));
      details.append(row);
    }
    const tm = node("div", "tm");
    tm.append(rail);
    mid.append(tm, body);
    card.append(mid);
    card.append(stopRow("arr", leg.arr, leg.arrDelayMin, leg.to.name, leg.to.platform, leg.cancelled));
    return card;
  }

  const minLabel = (t) => (t === 0 ? "nur Fahrplan" : `mind. ${t} min`);

  function transferRow(tr, feeder, next, minTransfer, ctx) {
    const walk = tr.walkMin || 0;
    // Wartezeit mit Echtzeit (Verspaetung von Zubringer und Anschluss), sonst laut Fahrplan; passt so zur angezeigten Reserve
    const wait = feeder && next && known(feeder.arrDelayMin) ? tr.waitMin + (next.depDelayMin || 0) - feeder.arrDelayMin : tr.waitMin;
    const row = node("div", "tl xfer");
    const body = node("div", "body");
    if (tr.stay) {
      // derselbe Zug faehrt unter neuer Fahrtnummer weiter (z. B. S5 in Neugraben): sitzen bleiben, kein Anschlussrisiko
      const text = node("div", "xtext");
      text.append(icon("stay"), node("span", "", `Nicht aussteigen (${dur(Math.max(0, wait))} warten), Fahrzeug fährt weiter bis ${next.to.name}`));
      body.append(text);
      const tm = node("div", "tm");
      tm.append(node("div", "rail"));
      row.append(tm, body);
      return row;
    }
    const reserve = tr.waitMin - Math.max(walk, minTransfer);
    // mit Echtzeit die aktuelle Reserve (Verspaetung von Zubringer und Anschluss eingerechnet), sonst die laut Fahrplan
    const live = feeder && next && known(feeder.arrDelayMin) ? reserve + (next.depDelayMin || 0) - feeder.arrDelayMin : null;
    const shown = live !== null ? live : reserve;
    const parts = [];
    if (walk) parts.push(`${dur(walk)} zu Fuß`);
    if (wait - walk > 0) parts.push(`${dur(wait - walk)} warten`);
    if (!parts.length) parts.push("keine Wartezeit");
    const text = node("div", "xtext");
    text.append(icon("swapStop"), node("span", "", parts.join(", ").replace(/^./, (c) => c.toUpperCase()) + (shown >= 0 ? ` (${dur(shown)} Reserve)`.replace(/ (?!\()/g, "\u00a0") : "")));
    body.append(text);
    const chips = node("div", "xchips");
    const catchPct = tr.catchByMin ? tr.catchByMin[String(minTransfer)] : undefined;
    if (catchPct !== undefined) {
      const chip = node("span", "pill " + (catchPct >= 90 ? "good" : catchPct >= 60 ? "mid" : "bad"), `Anschluss ca. ${pct(num(catchPct))}`);
      chip.title = reserve > 0 ? `Reserve laut Fahrplan: ${reserve} min. Ein Zubringer, der mehr als ${reserve} min zu spät kommt, gilt als verpasst.` : reserve === 0 ? "Keine Reserve: jede Verspätung des Zubringers verpasst den Anschluss." : "Keine Reserve: schon ein pünktlicher Zubringer reicht nicht für die gewählte Umsteigezeit.";
      chips.append(chip);
    }
    if (live !== null && live < 0) {
      chips.append(node("span", "pill bad", "Nach aktueller Prognose verpasst"));
      if (ctx && state.ignore.has(ctx.route.key)) {
        const again = node("button", "link", "Alternative anzeigen");
        again.type = "button";
        again.addEventListener("click", () => showAlternative(ctx.ri));
        chips.append(again);
      }
    }
    if (chips.childElementCount) body.append(chips);
    {
      const tm = node("div", "tm");
      tm.append(node("div", "rail"));
      row.append(tm, body);
    }
    return row;
  }

  // Start/Ziel ohne Haltestelle (Adresse, Standort): die GTI liefert dort keinen Namen, dann steht die Eingabe aus der Suche
  function walkRow(leg, isFirst) {
    const row = node("div", "tl xfer");
    const body = node("div", "body");
    const text = node("div", "xtext");
    text.append(icon("walk"), node("span", "", `Gehe ${dur(leg.walkMin)} zu Fuß`));
    body.append(text);
    const searched = state.last || {};
    const from = leg.from.name || (isFirst ? searched.from : searched.to) || "Start";
    const to = leg.to.name || (isFirst ? searched.from : searched.to) || "Ziel";
    if (from !== to) body.append(node("div", "xsub", `${from} → ${to}`));
    {
      const tm = node("div", "tm");
      tm.append(node("div", "rail"));
      row.append(tm, body);
    }
    return row;
  }

  // "Faehrt in 5 min" ueber der Startzeit; ab einem Tag Abstand nichts (dann zaehlt das Datum der Suche)
  function tripInText(ts, ride) {
    if (!ts) return "";
    const min = Math.round((ts * 1000 - Date.now()) / 60000);
    if (min >= 1440) return "";
    if (min < -1) return ride ? "Schon abgefahren" : "Schon gestartet";
    if (min <= 0) return ride ? "Fährt jetzt" : "Los jetzt";
    return `${ride ? "Fährt in" : "Los in"} ${dur(min)}`;
  }
  function tickIn() {
    document.querySelectorAll(".trip-in").forEach((el) => {
      const text = tripInText(Number(el.dataset.ts), !!el.dataset.ride);
      if (el.textContent !== text) el.textContent = text;
    });
  }

  function tripHead(r, minTransfer, showVia) {
    const head = node("button", "trip-head");
    head.type = "button";
    const dep = r.realDep || r.plannedDep, arr = r.realArr || r.plannedArr;
    const firstRide = r.legs.length && r.legs[0].line;
    const inEl = node("div", "trip-in");
    inEl.dataset.ts = String(dep || "");
    inEl.dataset.ride = firstRide ? "1" : "";
    inEl.textContent = tripInText(dep, !!firstRide);
    head.append(inEl);
    const top = node("div", "trip-top");
    top.append(node("span", "trip-time", `${hhmm(dep)} → ${hhmm(arr)}`), node("span", "trip-dur", dur(r.minutes)));
    top.append(icon("chevron", "trip-chev"));
    head.append(top);

    // Verlauf: Fussweg am Anfang/Ende und die Linienschilder in Reihenfolge
    const mid = node("div", "trip-mid");
    const steps = r.legs.filter((leg, i) => !stayed(r.legs, i) && (leg.line || i === 0 || i === r.legs.length - 1));
    steps.forEach((leg) => {
      if (mid.childElementCount) mid.append(node("span", "sep", "›"));
      if (leg.line) mid.append(badge(leg.line, leg.mode));
      else {
        const w = node("span", "walk-chip");
        w.append(icon("walk"), document.createTextNode(dur(leg.walkMin)));
        mid.append(w);
      }
    });
    head.append(mid);

    const foot = node("div", "trip-foot");
    const rides = r.legs.filter((l) => l.line).length;
    const changes = rides - 1 - r.legs.filter((l, i) => stayed(r.legs, i)).length; // derselbe Zug faehrt weiter: kein Umstieg
    foot.append(node("span", "pill", changes > 0 ? `${changes} Umstieg${changes > 1 ? "e" : ""}` : "Direkt"));
    const ride = r.legs.find((l) => l.line);
    if (showVia && changes > 0 && ride) foot.append(node("span", "pill via", `Umstieg in ${ride.to.name}`)); // Alternativen zum Umstieg: der Halt unterscheidet sie
    const rel = r.reliability || {};
    const by = (rel.byMinTransfer || {})[String(minTransfer)] || rel;
    if (by.ontimePct !== undefined) foot.append(node("span", "pill " + tone(by.ontimePct), `${pct(by.ontimePct)} pünktlich`));
    if (rel.cancelPct !== undefined && rel.cancelPct >= 1) {
      const pill = node("span", "pill cancel " + (rel.cancelPct >= 5 ? "bad" : "mid"), `Ausfall ${pct(rel.cancelPct)}`);
      const missing = rel.cancelMissing || [];
      const hint = missing.length ? `Gemessen für ${rel.cancelCoverage}; ohne Messung: ${missing.join(", ")}.` : "";
      if (hint) pill.title = hint;
      foot.append(pill);
    }
    if (r.realArr && r.plannedArr && Math.round((r.realArr - r.plannedArr) / 60) >= 1) foot.append(node("span", "pill late1", `Ankunft +${Math.round((r.realArr - r.plannedArr) / 60)} min`));
    if (r.custom && r.custom.picks.some((pick) => pick.auto)) foot.append(node("span", "pill custom", "Alternative"));
    else if (r.custom) foot.append(node("span", "pill custom", "Eigene Abfahrt"));
    head.append(foot);
    return head;
  }


  // ---- Routenkarte: Start, Ziel und der Weg jeder Fahrt in der Detailansicht ----
  // MapLibre und die lokalen Kacheln (/tiles/hamburg.pmtiles) werden erst geladen, wenn eine Verbindung aufgeklappt wird.
  // Die GTI liefert keine Linienfuehrung, gezeichnet wird deshalb von Halt zu Halt (Fusswege gestrichelt).

  const routeMaps = new Map(); // r.key -> { box, map, sig }
  let mapLib = null;
  let placesData = null;

  // Orts- und Stadtteilnamen als Textmarken (ohne Schriftdateien): [Name, x, y, Klasse], gross zuerst, ueberlappende werden weggelassen
  const PLACE_MINZOOM = { c: 0, t: 8, a: 9, s: 10, q: 11, n: 11.8, v: 11.5, h: 13 }; // Stadt, Gemeinde, Flughafen, Stadtteil, Viertel, Quartier, Dorf, Weiler
  const loadPlaces = () => (placesData = placesData || fetch("/tiles/places.json").then((r) => (r.ok ? r.json() : [])).catch(() => []));
  const FLAG_LIFT = 18; // Start-/Ziel-Marke schwebt so viele px ueber der Haltestelle (Steg verbindet sie), damit sie die Strecke beim Herauszoomen nicht verdeckt
  function labelPlaces(h) {
    const map = h.map, zoom = map.getZoom(), b = map.getBounds();
    h.labels.forEach((m) => m.remove());
    h.labels = [];
    // Start, Ziel und Linienschilder haben Vorrang: dort keine Ortsnamen
    const taken = (h.fixed || []).map(([x, y, w, ht, above]) => {
      const p = map.project([x, y]);
      return above ? [p.x - w / 2, p.y - ht - 4 - FLAG_LIFT, p.x + w / 2, p.y + 6] : [p.x - w / 2, p.y - ht / 2, p.x + w / 2, p.y + ht / 2];
    });
    for (const [name, x, y, kind] of h.places) {
      if (zoom < PLACE_MINZOOM[kind] || !b.contains([x, y])) continue;
      const p = map.project([x, y]);
      const w = name.length * 7 + 8, box = [p.x - w / 2, p.y - 8, p.x + w / 2, p.y + 8];
      if (taken.some((t) => box[0] < t[2] && box[2] > t[0] && box[1] < t[3] && box[3] > t[1])) continue;
      taken.push(box);
      const el = node("div", "place " + kind, kind === "a" ? "✈ " + name : name);
      h.labels.push(new maplibregl.Marker({ element: el, anchor: "center" }).setLngLat([x, y]).addTo(map));
    }
  }

  // Sobald Ergebnisse stehen, MapLibre (280 KB gepackt) nur in den Browser-Cache holen, ohne es auszufuehren: das erste Aufklappen wartet dann nicht auf den Download
  let mapPrefetched = false;
  function prefetchMapLib() {
    if (mapPrefetched || mapLib || (navigator.connection && navigator.connection.saveData)) return;
    mapPrefetched = true;
    for (const href of ["vendor/maplibre-gl.js", "vendor/pmtiles.js", "vendor/maplibre-gl.css"]) document.head.append(Object.assign(document.createElement("link"), { rel: "prefetch", href }));
  }

  function loadMapLib() {
    if (mapLib) return mapLib;
    const script = (src) => new Promise((resolve, reject) => {
      const el = document.createElement("script");
      el.src = src;
      el.onload = resolve;
      el.onerror = () => reject(new Error(src));
      document.head.append(el);
    });
    const css = new Promise((resolve) => {
      const el = document.createElement("link"); // erst mit der Karte laden, die Startseite braucht das Stylesheet nicht
      el.rel = "stylesheet";
      el.href = "vendor/maplibre-gl.css";
      el.onload = el.onerror = resolve; // ohne Stylesheet laeuft die Karte trotzdem, nur unschoener
      document.head.append(el);
    });
    mapLib = Promise.all([css, script("vendor/maplibre-gl.js"), script("vendor/pmtiles.js")]).then(() => { // pmtiles.js braucht MapLibre nicht: parallel laden
      maplibregl.addProtocol("pmtiles", new pmtiles.Protocol().tile);
    });
    mapLib.catch(() => (mapLib = null));
    return mapLib;
  }

  function mapStyle(dark) {
    const L = (id, type, layer, paint, extra) => ({ id, type, source: "hh", "source-layer": layer, paint, ...extra });
    const c = dark
      ? { bg: "#1b2636", green: "#1f3a33", ind: "#212c3b", land: "#222f40", water: "#0f2a44", bld: "#26344a", mot: "#43526b", main: "#43526b", road: "#33415a", rail: "#8da2bb", railDash: "#1b2636" }
      : { bg: "#f2efe9", green: "#d3e6c3", ind: "#e4e1da", land: "#ebe8e1", water: "#a9d3f0", bld: "#dedad2", mot: "#ffffff", main: "#ffffff", road: "#ffffff", rail: "#5d6b7d", railDash: "#f2efe9" };
    return {
      version: 8,
      sources: { rail: { type: "geojson", data: new URL("/tiles/rail.json", location.href).href }, hh: { type: "vector", url: "pmtiles://" + new URL("/tiles/hamburg.pmtiles", location.href).href, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' } },
      layers: [
        { id: "bg", type: "background", paint: { "background-color": c.bg } },
        L("landuse", "fill", "landuse", { "fill-color": ["match", ["get", "class"], ["park", "wood", "grass", "scrub", "national_park"], c.green, ["industrial", "parking"], c.ind, c.land] }),
        L("water", "fill", "water", { "fill-color": c.water }),
        L("waterway", "line", "waterway", { "line-color": c.water, "line-width": ["interpolate", ["linear"], ["zoom"], 8, 0.8, 14, 4] }),
        L("building", "fill", "building", { "fill-color": c.bld }),
        L("road", "line", "road", {
          "line-color": ["match", ["get", "class"], ["motorway", "motorway_link", "main"], c.main, c.road], // Autobahnen sind nicht hervorgehoben, die Bahn schon
          "line-width": ["interpolate", ["linear"], ["zoom"], 8, 0.5, 12, 1.2, 16, 4],
        }, { filter: ["!", ["in", ["get", "class"], ["literal", ["path", "major_rail", "minor_rail"]]]] }),
        // Nahverkehrsgleise (S, U, RB, RE) aus der Gleisgeometrie des Servers, schon in der Uebersicht sichtbar; Gueter- und Fernverkehr fehlen bewusst
        { id: "rail", type: "line", source: "rail", paint: { "line-color": c.rail, "line-width": ["interpolate", ["linear"], ["zoom"], 7, 1.2, 12, 2.4, 16, 5] }, layout: { "line-cap": "butt", "line-join": "round" } },
        { id: "rail-dash", type: "line", source: "rail", paint: { "line-color": c.railDash, "line-width": ["interpolate", ["linear"], ["zoom"], 7, 0.5, 12, 1.2, 16, 2.6], "line-dasharray": [3, 3] }, layout: { "line-join": "round" } },
      ],
    };
  }

  // Mitte einer Linie nach Streckenlaenge (Grad grob in Meter umgerechnet), dort sitzt das Linienschild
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

  // Linien (je Fahrt oder Fussweg), Haltepunkte und die Grenzen der Route aus den Koordinaten der Verbindung
  function routeGeo(r) {
    const lines = [], stops = [], pts = [], badges = [];
    const ok = (p) => p && typeof p.x === "number" && typeof p.y === "number";
    r.legs.forEach((leg) => {
      // mit Gleisgeometrie (leg.shape, flach [x, y, ...]) vom Server, sonst gerade von Halt zu Halt
      let coords = [];
      if (Array.isArray(leg.shape) && leg.shape.length >= 4) for (let k = 0; k + 1 < leg.shape.length; k += 2) coords.push([leg.shape[k], leg.shape[k + 1]]);
      else coords = [leg.from, ...(leg.line ? leg.stops || [] : []), leg.to].filter(ok).map((p) => [p.x, p.y]);
      coords.forEach((c) => pts.push(c));
      if (leg.line && coords.length >= 2) badges.push({ leg, at: midpoint(coords) });
      if (coords.length >= 2) lines.push({ type: "Feature", properties: { color: leg.line ? lineColor(leg) : "#5b6785", walk: leg.line ? 0 : 1 }, geometry: { type: "LineString", coordinates: coords } });
      if (leg.line) {
        (leg.stops || []).filter(ok).forEach((p) => stops.push({ type: "Feature", properties: { color: lineColor(leg), big: 0 }, geometry: { type: "Point", coordinates: [p.x, p.y] } }));
        [leg.from, leg.to].filter(ok).forEach((p) => stops.push({ type: "Feature", properties: { color: lineColor(leg), big: 1 }, geometry: { type: "Point", coordinates: [p.x, p.y] } }));
      }
    });
    const first = r.legs.map((l) => l.from).find(ok), last = [...r.legs].reverse().map((l) => l.to).find(ok);
    return { lines, stops, pts, badges, first, last, sig: JSON.stringify([lines, stops]) };
  }

  const fitRoute = (map, geo, animate) => {
    if (!geo.pts.length) return;
    const b = new maplibregl.LngLatBounds(geo.pts[0], geo.pts[0]);
    geo.pts.forEach((p) => b.extend(p));
    map.fitBounds(b, { padding: { top: 50, bottom: 26, left: 44, right: 44 }, maxZoom: 15, duration: animate ? 400 : 0 });
  };

  function drawRoute(map, geo) {
    const set = (id, features) => map.getSource(id).setData({ type: "FeatureCollection", features });
    set("rt-lines", geo.lines);
    set("rt-stops", geo.stops);
  }

  // Eigener Standort live (blauer Punkt, wie auf der Live-Karte). Hat der Browser den Zugriff schon erlaubt, erscheint er von selbst, sonst erst
  // auf Tipp auf den Knopf (kein ungefragter Dialog). Die Position bleibt im Browser und geht nirgends hin.
  function addLocate(map, refit) {
    if (!root.isSecureContext || !("geolocation" in navigator)) return; // das Browser-API gibt es nur ueber HTTPS
    const ctrl = new maplibregl.GeolocateControl({
      positionOptions: { enableHighAccuracy: true, maximumAge: 10000, timeout: 20000 },
      fitBoundsOptions: { maxZoom: 12 }, // weit heraus: Standort mit Umgebung und Route statt nur die Strasse
      trackUserLocation: true,
      showUserHeading: true,
      showAccuracyCircle: true,
    });
    map.addControl(ctrl, "bottom-right"); // oben sitzen die START- und ZIEL-Schilder
    // 1 = Zugriff verweigert, 2 = kein Signal, 3 = Zeitueberschreitung
    ctrl.on("error", (e) => announce({ 1: "Standortzugriff verweigert", 2: "Standort nicht verfügbar", 3: "Standort: Zeitüberschreitung" }[e.code] || "Standort nicht verfügbar"));
    navigator.permissions?.query({ name: "geolocation" }).then((p) => {
      if (p.state !== "granted") return;
      ctrl.once("geolocate", refit); // der Punkt erscheint, die Karte bleibt auf der Route statt zum Standort zu springen
      ctrl.trigger();
    }).catch(() => {});
  }

  function createRouteMap(h, geo) {
    const dark = isDark();
    const map = new maplibregl.Map({
      container: h.box,
      style: mapStyle(dark),
      attributionControl: { compact: true },
      pitchWithRotate: false,
      dragRotate: false,
    });
    h.map = map;
    h.box.classList.toggle("dark", dark);
    map.touchZoomRotate.disableRotation();
    map.on("load", () => {
      map.addSource("rt-lines", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
      map.addSource("rt-stops", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
      map.addLayer({ id: "rt-casing", type: "line", source: "rt-lines", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": dark ? "#0b1420" : "#ffffff", "line-width": ["interpolate", ["linear"], ["zoom"], 8, 5, 14, 10], "line-opacity": 0.9 } });
      map.addLayer({ id: "rt-walk", type: "line", source: "rt-lines", filter: ["==", ["get", "walk"], 1], layout: { "line-join": "round" }, paint: { "line-color": dark ? "#9fb0c8" : "#5b6785", "line-width": 3, "line-dasharray": [1, 1.6] } });
      map.addLayer({ id: "rt-ride", type: "line", source: "rt-lines", filter: ["==", ["get", "walk"], 0], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": ["get", "color"], "line-width": ["interpolate", ["linear"], ["zoom"], 8, 3, 14, 6] } });
      map.addLayer({ id: "rt-stops", type: "circle", source: "rt-stops", paint: {
        "circle-radius": ["case", ["==", ["get", "big"], 1], 5.5, 3.2],
        "circle-color": ["case", ["==", ["get", "big"], 1], dark ? "#0b1420" : "#ffffff", dark ? "#0b1420" : "#ffffff"],
        "circle-stroke-color": ["get", "color"],
        "circle-stroke-width": ["case", ["==", ["get", "big"], 1], 3, 2],
      } });
      const mark = (p, text, cls) => {
        if (!p) return;
        const el = node("div", "map-flag " + cls, text);
        new maplibregl.Marker({ element: el, anchor: "bottom", offset: [0, -FLAG_LIFT] }).setLngLat([p.x, p.y]).addTo(map);
      };
      loadPlaces().then((places) => {
        if (h.map !== map) return;
        const rank = { c: 0, t: 1, a: 2, s: 3, q: 4, v: 5, n: 6, h: 7 };
        h.places = [...places].sort((a, b) => rank[a[3]] - rank[b[3]]);
        h.labels = [];
        labelPlaces(h);
        map.on("moveend", () => labelPlaces(h));
      });
      h.fixed = [
        ...(geo.first ? [[geo.first.x, geo.first.y, 64, 26, true]] : []),
        ...(geo.last ? [[geo.last.x, geo.last.y, 64, 26, true]] : []),
        ...geo.badges.map((b) => [b.at[0], b.at[1], 56, 26, false]),
      ];
      const badgeEls = geo.badges.map((b) => {
        const el = node("div", "map-line");
        el.append(badge(b.leg.line, b.leg.mode)); // Linienschild (S7, Bus 5 ...) in der Mitte der Fahrt
        new maplibregl.Marker({ element: el, anchor: "center" }).setLngLat(b.at).addTo(map);
        return [el, b.at];
      });
      // Ein Schild, das (bei kurzer Fahrt) unter der Start- oder Zielmarke laege, ausblenden; die Linie steht ohnehin in der Fahrtliste
      const flags = [geo.first, geo.last].filter(Boolean).map((p) => [p.x, p.y]);
      const unclutter = () => badgeEls.forEach(([el, at]) => {
        const p = map.project(at);
        el.classList.toggle("hidden", flags.some((f) => {
          const q = map.project(f);
          return Math.abs(p.x - q.x) < 60 && p.y - q.y > -30 && p.y - q.y < FLAG_LIFT + 44; // Marke sitzt ueber dem Punkt
        }));
      });
      map.on("moveend", unclutter);
      mark(geo.first, "START", "start");
      mark(geo.last, "ZIEL", "end");
      drawRoute(map, geo);
      fitRoute(map, geo, false);
      addLocate(map, () => fitRoute(map, geo, false));
      unclutter();
      // Quellenangabe (OSM) bleibt erreichbar, ist aber eingeklappt; MapLibre klappt sie im Kompaktmodus beim Start selbst auf
      const collapse = () => {
        const a = h.box.querySelector(".maplibregl-ctrl-attrib");
        if (a) {
          a.removeAttribute("open");
          a.classList.remove("maplibregl-compact-show");
        }
      };
      collapse();
      map.once("idle", collapse);
    });
  }

  // Karte einer aufgeklappten Verbindung zeigen oder aktualisieren (die Liste wird beim Aktualisieren neu aufgebaut, die Karte bleibt erhalten)
  function showRouteMap(body, r) {
    const geo = routeGeo(r);
    if (!r.key || !geo.lines.length) return;
    let h = routeMaps.get(r.key);
    if (!h) routeMaps.set(r.key, (h = { box: body._mapBox, map: null, sig: "", loading: false }));
    else if (h.box !== body._mapBox) {
      body._mapBox.replaceWith(h.box);
      body._mapBox = h.box;
      if (h.map) {
        h.map.resize();
        h.map.triggerRepaint(); // nach dem Umhaengen sofort neu zeichnen, kein Aufblitzen
      }
    }
    h.box.hidden = false;
    if (h.map) return; // die Karte bleibt, wie sie ist: neue Zeiten oder Prognosen aendern weder Ansicht noch Linien
    if (h.loading) return;
    h.loading = true;
    h.sig = geo.sig;
    loadMapLib()
      .then(() => {
        if (routeMaps.get(r.key) === h) createRouteMap(h, geo);
      })
      .catch(() => (h.box.hidden = true)) // ohne Kartenbibliothek bleibt die Detailansicht wie vorher
      .finally(() => (h.loading = false));
  }

  function dropRouteMap(key) {
    const h = routeMaps.get(key);
    if (!h) return;
    if (h.map) h.map.remove();
    h.labels = [];
    h.box.hidden = true; // der Kasten bleibt in der Detailansicht und nimmt beim naechsten Aufklappen eine neue Karte auf
    routeMaps.delete(key);
  }

  function pruneRouteMaps(keepKeys) {
    [...routeMaps.keys()].filter((k) => !keepKeys.has(k)).forEach(dropRouteMap);
  }

  // Stern rechts oben in der Kopfzeile (ausserhalb des Kopf-Knopfs, Knoepfe duerfen nicht verschachtelt sein)
  function saveStar(r, ri) {
    const saved = isSaved(r);
    const btn = node("button", "trip-star" + (saved ? " on" : ""));
    btn.type = "button";
    btn.setAttribute("aria-pressed", String(saved));
    btn.setAttribute("aria-label", saved ? "Gemerkte Reise vergessen" : "Diese Reise merken");
    btn.title = saved ? "Gemerkt – zum Vergessen tippen" : "Diese Reise merken";
    btn.append(icon(saved ? "starFill" : "star"), node("span", "lbl", saved ? "Gemerkt" : "Merken"));
    btn.addEventListener("click", () => (saved ? forgetSaved() : saveRoute(ri)));
    return btn;
  }

  function tripBody(r, minTransfer, ctx) {
    const body = node("div", "trip-body");
    body._mapBox = node("div", "route-map");
    body._mapBox.hidden = true;
    body.append(body._mapBox);
    if (r.custom) {
      const autos = r.custom.picks.some((pick) => pick.auto), manual = r.custom.picks.some((pick) => !pick.auto);
      if (autos) {
        const note = node("div", "custom-note auto");
        note.append(node("span", "", (r.custom.reasons || []).join(" ")));
        const ignore = node("button", "link", "Prognose ignorieren");
        ignore.type = "button";
        ignore.addEventListener("click", () => ignoreForecast(ctx.ri));
        note.append(ignore);
        body.append(note);
      }
      if (manual) {
        const note = node("div", "custom-note");
        note.append(node("span", "", "Du hast eine andere Abfahrt gewählt, der Rest der Route wurde neu berechnet."));
        const undo = node("button", "link", "Zurücksetzen");
        undo.type = "button";
        undo.addEventListener("click", () => resetRoute(ctx.ri));
        note.append(undo);
        body.append(note);
      }
    }
    if (state.altError && state.altError.ri === ctx.ri) body.append(node("div", "note err", state.altError.text));
    const line = node("div", "line");
    let prev = null;
    r.legs.forEach((leg, i) => {
      if (!leg.line) {
        // Fusswege zwischen zwei Fahrten gehoeren zur Umstiegszeile; nur Wege vor der ersten und nach der letzten Fahrt stehen allein
        const between = prev !== null && r.legs.slice(i + 1).some((l) => l.line);
        if (!between) line.append(walkRow(leg, prev === null));
        return;
      }
      if (stayed(r.legs, i)) return; // steckt schon in der Karte davor
      if (leg.transfer) line.append(transferRow(leg.transfer.stay ? { ...leg.transfer, stay: false } : leg.transfer, prev, leg, minTransfer, ctx)); // Teil faellt aus: echter Umstieg
      let shown = leg;
      prev = leg;
      for (let j = i + 1; j < r.legs.length && (!r.legs[j].line || stayed(r.legs, j)); j++) {
        if (r.legs[j].line) shown = joinRide(shown, (prev = r.legs[j]));
      }
      line.append(rideCard(shown, i, ctx));
    });
    body.append(line, shareButton(r));
    body._alts = ctx.alts;
    return body;
  }

  // ---- Seite ----

  const state = { data: null, open: new Set([0]), controller: null, busy: false, fetchedAt: 0, lastTry: 0, last: null, refreshError: "", altOpen: new Set(), stopsOpen: new Set(), courseOpen: new Set(), ignore: new Set(), saved: null, lastLevel: "", sig: "", altError: null, rerouting: false, paging: "", pageNote: {}, keepClosed: false };
  let fields = null;

  const nowLocalInput = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const minTransfer = () => Number($("min").value) || 0;
  // Mindest-Puenktlichkeit: Stufen des Reglers in Prozent (0 = aus); Verbindungen darunter werden ausgeblendet
  const PUNCT_STEPS = [0, 50, 60, 70, 80, 90];
  const minPunct = () => PUNCT_STEPS[Number($("punct").value) || 0] || 0;
  // Verkehrsmittel-Filter: abgewaehlte Chips (data-mode = Modus-Buchstaben des Servers) gehen als "no" an /api/route
  const modeChips = () => [...document.querySelectorAll(".mode-chip")];
  const excludedModes = () => modeChips().filter((b) => b.getAttribute("aria-pressed") === "false").map((b) => b.dataset.mode).join("");
  const modesLabel = () => {
    const off = modeChips().filter((b) => b.getAttribute("aria-pressed") === "false").map((b) => b.textContent.trim());
    return off.length ? "ohne " + off.join(", ") : "alle";
  };
  const punctLabel = (v) => (v ? `mind. ${v} %` : "alle");
  const ontimeOf = (r, t) => {
    const rel = r.reliability || {};
    const by = (rel.byMinTransfer || {})[String(t)] || rel;
    return typeof by.ontimePct === "number" ? by.ontimePct : null;
  };
  // ausgeblendet: laut Messdaten seltener puenktlich als gewuenscht; ohne Messdaten (null) und die gemerkte Reise bleiben sichtbar
  const belowPunct = (r, t) => {
    const need = minPunct(), v = ontimeOf(r, t);
    return need > 0 && v !== null && v < need && !isSaved(r);
  };

  // ---- Andere Abfahrt derselben Linie ("Auch in 28 min und 48 min") ----

  const ALT_TTL = 20000;
  const altCache = new Map(); // Schluessel -> { at, list, pending }
  // Schluessel einer Verbindung: Plan-Abfahrt der ERSTEN FAHRT und die Linien. Die Startzeit der ganzen Verbindung taugt nicht: Beginnt sie mit
  // einem Fussweg (Adresse, Standort), rechnet die GTI sie bei jeder Abfrage neu, und die gemerkte Reise wuerde nie wiedergefunden.
  const routeKey = (r) => {
    const rides = r.legs.filter((l) => l.line);
    return `${rides.length ? rides[0].dep : r.plannedDep}|${rides.map((l) => l.line).join(",")}`;
  };
  const minutesFromNow = (real) => Math.max(0, Math.round((real * 1000 - Date.now()) / 60000));
  // [0, 5, 10] -> "jetzt, in 5 und 10 min"; ab einer Stunde einzeln: "in 50 min und 1h 20 min"
  const alsoText = (mins) => {
    const later = mins.filter((m) => m >= 1);
    const inText = later.every((m) => m < 60) ? `in ${joinDe(later.map(String))} min` : `in ${joinDe(later.map(dur))}`;
    return [mins.some((m) => m < 1) ? "jetzt" : "", later.length ? inText : ""].filter(Boolean).join(", ");
  };
  const joinDe = (items) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} und ${items[items.length - 1]}`);

  function notBefore(route, index) {
    const leg = route.legs[index], prev = route.legs[index - 1];
    if (prev && known(prev.arr)) return prev.arr + (prev.arrDelayMin || 0) * 60;
    return Math.max(Date.now() / 1000, (leg.dep || 0) - 15 * 60); // nichts anbieten, was lange vor der gesuchten Zeit liegt
  }

  function loadAlts(leg, after) {
    const key = `${leg.from.id}|${leg.line}|${leg.direction}|${Math.floor(after / 60)}`;
    const hit = altCache.get(key);
    if (hit && hit.list && Date.now() - hit.at < ALT_TTL) return Promise.resolve({ list: hit.list, fresh: true });
    if (hit && hit.pending) return hit.pending;
    const params = new URLSearchParams({ station: leg.from.id, line: leg.line, dir: leg.direction || "", after: String(Math.floor(after)), n: "6" });
    const pending = getJson(`/api/alternatives?${params}`)
      .then((d) => {
        altCache.set(key, { at: Date.now(), list: d.alternatives });
        return { list: d.alternatives, fresh: true };
      })
      .catch(() => {
        altCache.delete(key);
        return { list: hit && hit.list ? hit.list : [], fresh: false };
      });
    altCache.set(key, { ...(hit || {}), pending });
    pending.finally(() => { const c = altCache.get(key); if (c && c.pending === pending) delete c.pending; });
    return pending;
  }

  function showAlts(item, ri, route, list) {
    const { el, leg, index } = item;
    if (!el.isConnected) return;
    const others = list.filter((a) => Math.abs(a.planned - leg.dep) > 45).slice(0, 3);
    el.replaceChildren();
    if (!others.length) return (el.hidden = true);
    el.hidden = false;
    const key = `${route.key}:${index}`;
    const open = state.altOpen.has(key);
    const toggle = node("button", "more alts-toggle");
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", String(open));
    toggle.classList.toggle("open", open);
    toggle.append(node("span", "", `Auch ${alsoText(others.map((a) => minutesFromNow(a.real)))}`), icon("chevron"));
    const rows = node("div", "alt-list");
    rows.hidden = !open;
    toggle.addEventListener("click", () => {
      rows.hidden = !rows.hidden;
      toggle.setAttribute("aria-expanded", String(!rows.hidden));
      toggle.classList.toggle("open", !rows.hidden);
      if (rows.hidden) state.altOpen.delete(key);
      else state.altOpen.add(key);
    });
    for (const alt of others) {
      const b = node("button", "alt-item");
      b.type = "button";
      const t = node("span", "alt-t", hhmm(alt.real));
      const meta = node("span", "alt-m", alt.delayMin ? `${signed(alt.delayMin)} min` : `in ${dur(minutesFromNow(alt.real))}`);
      // Ankunft: spaetere Fahrt derselben Linie braucht die geplante Fahrzeit der gezeigten Fahrt (die genaue Ankunft liefert die Auswahl)
      const rideS = known(leg.dep) && known(leg.arr) ? leg.arr - leg.dep : null;
      const arrive = rideS === null ? null : alt.real + rideS;
      const go = node("span", "alt-a", arrive === null ? "" : `Ankunft ${hhmm(arrive)}`);
      b.append(t, meta, go);
      b.setAttribute("aria-label", `Abfahrt um ${hhmm(alt.real)} Uhr${arrive === null ? "" : `, Ankunft ${hhmm(arrive)} Uhr`}, wählen`);
      b.addEventListener("click", () => chooseAlt(ri, index, alt, b));
      rows.append(b);
    }
    el.append(toggle, rows);
  }

  async function hydrateAlts(body, ri, route) {
    if (!body._alts || body._hydrated) return;
    body._hydrated = true;
    for (const item of body._alts) {
      const after = notBefore(route, item.index);
      const key = `${item.leg.from.id}|${item.leg.line}|${item.leg.direction}|${Math.floor(after / 60)}`;
      const cached = altCache.get(key);
      if (cached && cached.list) showAlts(item, ri, route, cached.list); // alte Werte sofort zeigen, damit nichts flackert
      const { list } = await loadAlts(item.leg, after);
      showAlts(item, ri, route, list);
    }
  }

  async function rerouteCall(route, index, planned) {
    const res = await postJson("/api/reroute", {
      prefix: route.legs.slice(0, index),
      leg: route.legs[index],
      planned,
      to: new URLSearchParams(state.last.params).get("to"),
      tail: route.legs.length > index + 1,
    });
    return res.route;
  }

  async function chooseAlt(ri, index, alt, button) {
    if (state.rerouting) return;
    const route = state.data.routes[ri];
    state.rerouting = true;
    state.altError = null;
    document.querySelectorAll(".alt-item").forEach((b) => (b.disabled = true));
    button.querySelector(".alt-a").textContent = "Berechne …";
    try {
      const next = await rerouteCall(route, index, alt.planned);
      next.key = route.key;
      next.custom = { orig: route.custom ? route.custom.orig : route, picks: [...(route.custom ? route.custom.picks : []), { index, planned: alt.planned }] };
      state.data.routes[ri] = next;
      state.open.add(ri);
      syncSaved(next);
    } catch (e) {
      state.altError = { ri, text: e.message };
    } finally {
      state.rerouting = false;
      renderResults();
    }
  }

  function resetRoute(ri) {
    const route = state.data.routes[ri];
    if (route.custom) {
      if (route.custom.picks.some((pick) => pick.auto)) state.ignore.add(route.key); // sonst wuerde die Alternative sofort wiederkommen
      state.data.routes[ri] = route.custom.orig;
      syncSaved(route.custom.orig);
    }
    renderResults();
  }

  // Gewaehlte Abfahrten nacheinander auf eine Verbindung anwenden (jede neu berechnet den Rest)
  const PICK_GONE = "Die gewählte Abfahrt ist nicht mehr verfügbar, die ursprüngliche Verbindung wird angezeigt.";
  async function applyPicks(route, picks) {
    let current = route;
    const done = [];
    for (const pick of picks) {
      const next = await rerouteCall(current, pick.index, pick.planned);
      done.push(pick);
      next.key = route.key;
      next.custom = { orig: current.custom ? current.custom.orig : current, picks: [...done] };
      current = next;
    }
    return current;
  }

  // Nach einer neuen Abfrage selbst gewaehlte Abfahrten erneut anwenden (die neue Antwort kennt sie nicht); automatische Alternativen
  // werden dagegen jedes Mal neu bewertet
  async function reapplyPicks(previous, fresh) {
    for (const old of previous.filter((r) => r.custom && r.custom.picks.some((pick) => !pick.auto))) {
      const at = fresh.routes.findIndex((r) => r.key === old.key);
      if (at < 0) continue;
      try {
        fresh.routes[at] = await applyPicks(fresh.routes[at], old.custom.picks.filter((pick) => !pick.auto));
      } catch (e) {
        state.refreshError = PICK_GONE;
      }
    }
  }

  // ---- Anschluss laut Prognose verpasst: direkt eine Alternative zeigen (mit Begruendung, ignorierbar) ----

  // Erster Abschnitt, der laut Prognose nicht zu schaffen ist: verpasster Anschluss oder ausfallende Fahrt
  function findProblem(route, minT) {
    const t = minT === undefined ? minTransfer() : minT;
    let feeder = null;
    for (let i = 0; i < route.legs.length; i++) {
      const leg = route.legs[i];
      if (!leg.line) continue;
      const tr = leg.transfer;
      if (feeder && tr && !tr.stay && known(feeder.arrDelayMin) && !feeder.cancelled && known(feeder.arr)) {
        const walk = tr.walkMin || 0;
        const base = tr.waitMin - Math.max(walk, t);
        if (base + (leg.depDelayMin || 0) - feeder.arrDelayMin < 0) { // verpasst erst, wenn die Verspaetung die Reserve uebersteigt (0 min Reserve ist erreichbar)
          return { kind: "missed", index: i, leg, feeder, base, station: leg.from.name, notBefore: feeder.arr + feeder.arrDelayMin * 60 + Math.max(walk, t) * 60 };
        }
      }
      if (leg.cancelled) return { kind: "cancelled", index: i, leg, feeder, notBefore: leg.dep };
      feeder = leg;
    }
    return null;
  }

  function reasonText(p, depart) {
    if (p.kind === "cancelled") return `Die ${p.leg.line} um ${hhmm(p.leg.dep)} ab ${p.leg.from.name} fällt aus. Stattdessen: ${p.leg.line} um ${hhmm(depart)}.`;
    return `Anschluss ${p.leg.line} in ${p.station} laut Prognose verpasst (${p.feeder.line} ${dur(p.feeder.arrDelayMin)} zu spät, nur ${dur(Math.max(0, p.base))} Reserve). Stattdessen: ${p.leg.line} um ${hhmm(depart)}.`;
  }

  async function fixRoute(route) {
    const p = findProblem(route);
    if (!p) return null;
    const { list } = await loadAlts(p.leg, p.notBefore - 60);
    const candidate = list.find((a) => a.real >= p.notBefore && Math.abs(a.planned - p.leg.dep) > 45);
    if (!candidate) return null;
    const next = await rerouteCall(route, p.index, candidate.planned);
    const prev = route.custom || { orig: route, picks: [], reasons: [] };
    next.key = route.key;
    next.custom = {
      orig: prev.orig,
      base: prev.base || route, // Stand vor der ersten automatischen Alternative: dorthin geht "Prognose ignorieren"
      picks: [...prev.picks, { index: p.index, planned: candidate.planned, auto: true }],
      reasons: [...(prev.reasons || []), reasonText(p, candidate.real)],
    };
    return next;
  }

  async function autoFixAll(data) {
    for (let i = 0; i < data.routes.length; i++) {
      if (state.ignore.has(data.routes[i].key)) continue;
      let current = data.routes[i];
      try {
        for (let n = 0; n < 3; n++) {
          const next = await fixRoute(current);
          if (!next) break;
          current = next;
        }
      } catch (e) { /* ohne Alternative bleibt die Verbindung, wie sie ist */ }
      data.routes[i] = current;
    }
  }

  function ignoreForecast(ri) {
    const route = state.data.routes[ri];
    state.ignore.add(route.key);
    if (route.custom && route.custom.base) state.data.routes[ri] = route.custom.base;
    renderResults();
  }

  async function showAlternative(ri) {
    const route = state.data.routes[ri];
    state.ignore.delete(route.key);
    const holder = { routes: [route] };
    try {
      await autoFixAll(holder);
    } finally {
      state.data.routes[ri] = holder.routes[0];
      renderResults();
    }
  }

  // ---- Als App auf den Startbildschirm: Chrome/Android fragt per Ereignis, iOS kennt nur den Weg ueber "Teilen" ----

  function installHint() {
    const bar = $("install"), go = $("install-go");
    const app = navigator.standalone || matchMedia("(display-mode: standalone)").matches;
    if (app || !matchMedia("(pointer: coarse)").matches || store.get("hvv.installHint") === "off" || Number(store.get("hvv.searches") || 0) < 2) return; // erst wer schon zweimal gesucht hat
    const show = (text) => {
      $("install-text").textContent = text;
      bar.hidden = false;
    };
    $("install-no").addEventListener("click", () => {
      bar.hidden = true;
      store.set("hvv.installHint", "off");
    });
    let offer = null;
    addEventListener("beforeinstallprompt", (e) => {
      e.preventDefault();
      offer = e;
      go.hidden = false;
      show("Als App auf den Startbildschirm legen, ohne Browserleiste.");
    });
    go.addEventListener("click", async () => {
      offer.prompt();
      await offer.userChoice;
      bar.hidden = true;
    });
    // iPadOS meldet sich als Mac, hat aber Touch
    if (/iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) {
      show("Als App auf den Startbildschirm: unten auf „Teilen“ tippen, dann „Zum Home-Bildschirm“.");
    }
  }

  // ---- Push: der Server beobachtet die gemerkte Reise und meldet Ausfall, verpassten Anschluss und Verspaetung, auch bei geschlossener App ----

  const pushCapable = () => "serviceWorker" in navigator && "PushManager" in root && typeof Notification !== "undefined";
  const keyBytes = (b64) => Uint8Array.from(atob(b64.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  let pushKey = null; // oeffentlicher Schluessel des Servers; null: dort ist Push nicht eingerichtet
  let pushOn = false;

  // Gleicht Abo und Server mit der gemerkten Reise ab: gemerkt = beobachten, vergessen = nicht mehr
  async function pushSync() {
    if (!pushCapable() || Notification.permission !== "granted") return;
    try {
      pushKey = pushKey || (await getJson("/api/push/key")).key;
      const reg = await navigator.serviceWorker.register("sw.js");
      await navigator.serviceWorker.ready;
      const sv = state.saved;
      // Mit eigener Abfahrt (picks) weicht die Reise von der ab, die der Server sehen wuerde: dann keine Meldungen
      const watch = !!sv && !sv.picks.length;
      const existing = await reg.pushManager.getSubscription();
      if (!watch && !existing) return; // nichts zu beobachten und nichts abonniert
      const sub = existing || (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(pushKey) }));
      if (watch) {
        await postJson("/api/push/watch", { subscription: sub.toJSON(), from: placeParam(sv.from), to: placeParam(sv.to), key: sv.key, dep: sv.plannedDep, arr: Math.max(sv.plannedArr || 0, sv.realArrAtSave || 0), minT: minTransfer() });
      } else await postJson("/api/push/unwatch", { endpoint: sub.endpoint });
      if (watch !== pushOn) {
        pushOn = watch;
        if (state.data) renderResults();
      }
    } catch (e) { /* Push ist ein Zusatz: ohne ihn laeuft die Seite weiter */ }
  }

  // ---- Reise merken: beim naechsten Besuch wieder da, mit aktuellen Zeiten und Hinweisen ----

  const SAVED_KEY = "hvv.saved";
  const isSaved = (r) => !!state.saved && r.key === state.saved.key;
  const localInputOf = (epoch) => new Date(epoch * 1000 - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);

  function loadSaved() {
    try {
      const v = JSON.parse(store.get(SAVED_KEY) || "null");
      if (!(v && v.key && v.from && v.to && v.snapshot && Array.isArray(v.picks))) return null;
      if (v.v !== 2) v.key = routeKey(v.snapshot); // alter Schluessel (Startzeit der Verbindung) passt nicht mehr
      return v;
    } catch (e) {
      return null;
    }
  }
  const persistSaved = () => {
    store.set(SAVED_KEY, state.saved ? JSON.stringify(state.saved) : "");
    pushSync();
  };

  function saveRoute(ri) {
    const r = state.data.routes[ri];
    state.saved = {
      v: 2,
      key: r.key,
      from: state.last.fromPlace,
      to: state.last.toPlace,
      plannedDep: r.plannedDep,
      plannedArr: r.plannedArr,
      realArrAtSave: r.realArr || r.plannedArr,
      picks: r.custom ? r.custom.picks.filter((pick) => !pick.auto) : [],
      snapshot: JSON.parse(JSON.stringify({ ...r, custom: undefined })),
      savedAt: Date.now(),
    };
    state.lastLevel = "";
    persistSaved();
    renderResults();
  }

  function forgetSaved() {
    state.saved = null;
    persistSaved();
    renderResults();
  }

  // Aendert der Nutzer die Abfahrt der gemerkten Reise, merkt sich der Speicher die neue Wahl
  function syncSaved(route) {
    if (!isSaved(route)) return;
    state.saved.picks = route.custom ? route.custom.picks.filter((pick) => !pick.auto) : [];
    persistSaved();
  }

  const sameTrip = (sv) => {
    const q = new URLSearchParams(state.last.params);
    return q.get("from") === placeParam(sv.from) && q.get("to") === placeParam(sv.to);
  };

  // Eine schon begonnene Verbindung nennt die Suche nicht mehr: Ausfall und Verspaetung der restlichen Fahrten von der Abfahrtstafel (wie push.py)
  async function followLegs(r) {
    const now = Date.now() / 1000;
    const ahead = r.legs.filter((leg) => leg.line && leg.from.id && known(leg.dep) && leg.dep + (leg.depDelayMin || 0) * 60 >= now);
    await Promise.all(ahead.map(async (leg) => {
      try {
        const params = new URLSearchParams({ station: leg.from.id, line: leg.line, dir: leg.direction || "", after: String(Math.floor(leg.dep - 60)), n: "8", all: "1" });
        const dep = (await getJson(`/api/alternatives?${params}`)).alternatives.find((d) => Math.abs(d.planned - leg.dep) < 60);
        if (!dep) return;
        leg.cancelled = dep.cancelled;
        if (known(dep.delayMin)) leg.depDelayMin = leg.arrDelayMin = dep.delayMin; // Ankunft mit der Abfahrtsverspaetung geschaetzt
      } catch (e) { /* dann bleibt der gemerkte Stand */ }
    }));
    const rides = r.legs.filter((leg) => leg.line);
    if (ahead.length && known(r.plannedArr)) r.realArr = r.plannedArr + (rides[rides.length - 1].arrDelayMin || 0) * 60;
  }

  // Gemerkte Reise in neue Ergebnisse einsetzen: nach oben holen; ist sie nicht mehr dabei, zeigt der gemerkte Stand
  async function adoptSaved(data) {
    const sv = state.saved;
    if (!sv || !sameTrip(sv)) return;
    const at = data.routes.findIndex((r) => r.key === sv.key);
    if (at < 0) {
      const old = JSON.parse(JSON.stringify(sv.snapshot));
      old.key = sv.key;
      old.stale = true;
      await followLegs(old);
      data.routes.unshift(old);
      return;
    }
    let r = data.routes[at];
    if (!r.custom && sv.picks.length) {
      try {
        r = await applyPicks(r, sv.picks);
      } catch (e) { /* die gewaehlte Abfahrt gibt es nicht mehr: Originalverbindung */ }
    }
    data.routes.splice(at, 1);
    data.routes.unshift(r);
  }

  // Wo bist du gerade auf der Reise und was ist zu beachten?
  function tripStatus(r, minT, nowS) {
    const now = nowS === undefined ? Date.now() / 1000 : nowS;
    const steps = [];
    let shift = 0;
    for (const leg of r.legs) {
      if (!known(leg.dep) || !known(leg.arr)) continue;
      if (leg.line) {
        steps.push({ leg, dep: leg.dep + (leg.depDelayMin || 0) * 60, arr: leg.arr + (leg.arrDelayMin || 0) * 60 });
        shift = (leg.arrDelayMin || 0) * 60;
      } else steps.push({ leg, dep: leg.dep + shift, arr: leg.arr + shift });
    }
    if (!steps.length) return null;
    const last = steps[steps.length - 1];
    const lines = [];
    let level = "ok", title;
    const delay = r.realArr && r.plannedArr ? Math.round((r.realArr - r.plannedArr) / 60) : 0;
    const where = (leg) => (leg.from.platform ? `${leg.from.name}, ${leg.from.platform}` : leg.from.name);
    const upcoming = steps.filter((s) => s.leg.line && s.dep > now);
    const active = steps.find((s) => now >= s.dep && now < s.arr);

    if (now >= last.arr) return { level: "done", title: `Reise beendet – Ankunft ${hhmm(last.arr)}`, lines: ["Du kannst sie vergessen."] };
    if (now < steps[0].dep || !active) {
      const next = upcoming[0];
      title = next ? `Als Nächstes: ${next.leg.line} ab ${where(next.leg)} um ${hhmm(next.dep)} (in ${dur(Math.max(0, Math.round((next.dep - now) / 60)))})` : "Unterwegs";
    } else if (active.leg.line) {
      const onward = r.legs.slice(r.legs.indexOf(active.leg) + 1).find((l) => l.line);
      title = `Unterwegs: ${active.leg.line} Richtung ${(onward && stayed(r.legs, r.legs.indexOf(onward)) ? onward : active.leg).direction || "–"}`;
      if (onward && onward.transfer && onward.transfer.stay) {
        lines.push(`Nicht aussteigen in ${active.leg.to.name}: Die ${onward.line} fährt weiter bis ${onward.to.name}`);
      } else {
        lines.push(`Aussteigen in ${active.leg.to.name} um ${hhmm(active.arr)}${active.leg.arrDelayMin ? ` (${signed(active.leg.arrDelayMin)} min)` : ""}`);
      }
      if (upcoming[0] && !(onward && onward.transfer && onward.transfer.stay)) lines.push(`Danach: ${upcoming[0].leg.line} ab ${where(upcoming[0].leg)} um ${hhmm(upcoming[0].dep)}`);
    } else {
      title = `Zu Fuß: ${active.leg.from.name || (state.last && state.last.from) || "Start"} → ${active.leg.to.name || (state.last && state.last.to) || "Ziel"}`;
      lines.push(`Noch ${dur(Math.max(1, Math.round((active.arr - now) / 60)))}`);
      if (upcoming[0]) lines.push(`Danach: ${upcoming[0].leg.line} ab ${where(upcoming[0].leg)} um ${hhmm(upcoming[0].dep)}`);
    }
    lines.push(delay >= 1 ? `Ankunft ${hhmm(last.arr)} (+${dur(delay)})` : `Ankunft ${hhmm(last.arr)}, pünktlich`);
    const sv = state.saved;
    if (sv && known(sv.realArrAtSave) && r.realArr && Math.abs(Math.round((r.realArr - sv.realArrAtSave) / 60)) >= 2) {
      const diff = Math.round((r.realArr - sv.realArrAtSave) / 60);
      lines.push(`Seit dem Merken: Ankunft ${diff > 0 ? `${dur(diff)} später` : `${dur(-diff)} früher`}`);
    }
    if (delay >= 5) level = "warn";
    if (r.custom && r.custom.picks.some((pick) => pick.auto)) {
      level = "warn";
      lines.unshift(`Route angepasst: ${r.custom.reasons[r.custom.reasons.length - 1]}`);
    }
    const problem = findProblem(r, minT);
    if (problem) {
      level = "bad";
      lines.unshift(problem.kind === "cancelled" ? `Die ${problem.leg.line} fällt aus.` : `Anschluss ${problem.leg.line} in ${problem.station} laut Prognose verpasst.`);
    }
    if (r.stale) {
      level = level === "bad" ? "bad" : "warn";
      lines.push("Diese Verbindung ist in der aktuellen Abfrage nicht mehr enthalten, gezeigt wird der gemerkte Stand.");
    }
    return { level, title, lines };
  }

  const LEVEL_RANK = { ok: 0, done: 0, warn: 1, bad: 2 };
  function statusBanner(r) {
    const st = tripStatus(r, minTransfer());
    if (!st) return null;
    const box = node("div", "status " + st.level);
    box.append(node("strong", "", st.title));
    st.lines.forEach((text) => box.append(node("div", "", text)));
    if (typeof Notification !== "undefined" && Notification.permission === "default") {
      const ask = node("button", "link", "Bei Umstieg und Verspätung benachrichtigen");
      ask.type = "button";
      ask.addEventListener("click", () => Notification.requestPermission().then((answer) => {
        if (answer === "granted") pushSync();
        renderResults();
      }));
      box.append(ask, node("span", "hint", pushKey ? " (auch bei geschlossener App)" : " (nur solange die Seite geöffnet ist)"));
    } else if (pushOn) box.append(node("div", "hint", "Du wirst kurz vor Abfahrt, Umstieg und Ankunft erinnert und ab 1 min Verspätung, bei Ausfall und verpasstem Anschluss benachrichtigt."));
    if (LEVEL_RANK[st.level] > LEVEL_RANK[state.lastLevel || "ok"] && document.hidden && typeof Notification !== "undefined" && Notification.permission === "granted") {
      try {
        new Notification(`HVV: ${st.title}`, { body: st.lines.slice(0, 2).join(" · "), tag: "hvv-saved" });
      } catch (e) { /* Benachrichtigungen nicht moeglich */ }
    }
    state.lastLevel = st.level;
    return box;
  }

  function updateSavedBar() {
    const bar = $("savedbar");
    const shown = state.data && state.data.routes.some((r) => isSaved(r));
    bar.hidden = !state.saved || !!shown;
    if (bar.hidden) return;
    const sv = state.saved;
    bar.replaceChildren();
    const open = node("button", "link", `★ Gemerkte Reise anzeigen: ${sv.from.label} → ${sv.to.label}, ${hhmm(sv.plannedDep)} Uhr`);
    open.type = "button";
    open.addEventListener("click", () => restoreSaved(sv));
    const drop = node("button", "link", "Vergessen");
    drop.type = "button";
    drop.addEventListener("click", forgetSaved);
    bar.append(open, drop);
  }

  function restoreSaved(sv) {
    fields.from.set(sv.from);
    fields.to.set(sv.to);
    whenTouched = true;
    $("when").value = localInputOf(sv.plannedDep);
    document.querySelectorAll(".seg [role=radio]").forEach((b) => {
      b.setAttribute("aria-checked", String(b.dataset.arrive === "0"));
      b.tabIndex = b.dataset.arrive === "0" ? 0 : -1;
    });
    showWhenSummary();
    return search();
  }

  // ---- Verbindung teilen: lesbarer Link im Stil des HVV (?start=...&destination=...&date=...&time=...). Er nennt nur Start- und Zielhaltestelle
  // (erste Einstiegs- und letzte Ausstiegshaltestelle), nie eine Adresse oder Koordinate, dazu gewaehlte Abfahrten und Filter, damit der Empfaenger
  // genau diese Verbindung sieht. Nichts liegt auf dem Server. ----

  const pad = (n) => String(n).padStart(2, "0");
  function shareData(r, min, off, ignore) {
    const rides = r.legs.filter((l) => l.line);
    if (!rides.length || !rides[0].from.id || !rides[rides.length - 1].to.id) return null;
    const lead = r.legs.indexOf(rides[0]);
    const stop = (s) => ({ id: s.id, name: s.name, city: s.city });
    const start = (r.custom ? r.custom.orig : r).legs.find((l) => l.line).dep; // Suchzeit und Schluessel gehoeren zur urspruenglichen Verbindung, nicht zur gewaehlten Alternative
    // gewaehlte Abfahrten: Abschnittsnummer ab der ersten Fahrt (ein Fussweg am Anfang zaehlt nicht mit) und Plan-Abfahrt
    const picks = r.custom ? r.custom.picks.map((p) => `${p.index - lead}:${p.planned}`).join(",") : "";
    return { from: stop(rides[0].from), to: stop(rides[rides.length - 1].to), dep: start, lines: r.key.slice(r.key.indexOf("|") + 1), picks, min, off, ignore };
  }
  function shareQuery(d) {
    const day = new Date(d.dep * 1000);
    const pairs = [
      ["execute", "true"],
      ["start", d.from.name], ["startCity", d.from.city], ["startType", "STATION"], ["startId", d.from.id],
      ["destination", d.to.name], ["destinationCity", d.to.city], ["destinationType", "STATION"], ["destinationId", d.to.id],
      ["date", `${pad(day.getDate())}.${pad(day.getMonth() + 1)}.${day.getFullYear()}`], ["time", hhmm(d.dep)], ["timeIsDeparture", "1"],
      ["lines", d.lines], ["picks", d.picks], ["transfer", d.min], ["exclude", d.off], ["ignore", d.ignore ? "1" : ""],
    ];
    // wie beim HVV bleiben ":" und "," lesbar
    return "?" + pairs.filter(([, v]) => v !== undefined && v !== null && v !== "").map(([k, v]) => `${k}=${encodeURIComponent(v).replace(/%3A/gi, ":").replace(/%2C/gi, ",")}`).join("&");
  }
  const shareUrl = (r) => location.origin + "/" + shareQuery(shareData(r, minTransfer(), excludedModes(), state.ignore.has(r.key)));

  // Der Link kommt von aussen: Texte kuerzen, IDs, Datum, Zeit und Zahlen in erwarteten Grenzen pruefen. Ohne "start" und "destination" null.
  // Auch ein Link vom HVV (ohne startId/destinationId) geht: die Orte werden dann per Name gesucht.
  function decodeShare(search) {
    const q = new URLSearchParams(search);
    const text = (k) => (q.get(k) || "").trim().slice(0, 200);
    const stop = (name, city, id) => {
      if (!name) return null;
      if (/^[\w:.-]{1,40}$/.test(id)) return { place: { type: "STATION", id, name, label: name } };
      return { text: city && !name.includes(city) ? `${name}, ${city}` : name };
    };
    const from = stop(text("start"), text("startCity"), text("startId")), to = stop(text("destination"), text("destinationCity"), text("destinationId"));
    if (!from || !to) return null;
    const [, dd, mm, yyyy] = text("date").match(/^(\d{2})\.(\d{2})\.(\d{4})$/) || [], [, hh, mi] = text("time").match(/^(\d{2}):(\d{2})$/) || [];
    const at = yyyy && hh ? new Date(+yyyy, +mm - 1, +dd, +hh, +mi) : null;
    const valid = at && at.getDate() === +dd && at.getHours() === +hh; // 31.02. oder 25:00 sind keine Zeit
    const lines = text("lines"), picks = text("picks"), transfer = Number(q.get("transfer")), exclude = text("exclude");
    return {
      from, to,
      when: valid ? `${yyyy}-${mm}-${dd}T${hh}:${mi}` : "",
      arrive: q.get("timeIsDeparture") === "0",
      key: valid && lines ? `${at.getTime() / 1000}|${lines}` : null,
      picks: /^\d{1,2}:\d{9,11}(,\d{1,2}:\d{9,11}){0,7}$/.test(picks) ? picks.split(",").map((x) => ({ index: Number(x.split(":")[0]), planned: Number(x.split(":")[1]) })) : [],
      min: q.get("transfer") !== null && Number.isInteger(transfer) && transfer >= 0 && transfer <= 5 ? transfer : null,
      off: /^[BXSURZ]{0,6}$/.test(exclude) ? exclude : "",
      ignore: q.get("ignore") === "1",
      execute: q.get("execute") === "true",
    };
  }

  // Text zum Link mit den echten Zeiten wie in der App ("21:05 (+2 min)"); nur Haltestellen, keine Adresse
  const realAt = (ts, delayMin) => hhmm(ts + (delayMin || 0) * 60) + (delayMin ? ` (${signed(delayMin)} min)` : "");
  function shareText(r) {
    const rides = r.legs.filter((l) => l.line), first = rides[0], last = rides[rides.length - 1];
    return `${first.from.name} → ${last.to.name}, ${realAt(first.dep, first.depDelayMin)} → ${realAt(last.arr, last.arrDelayMin)}`;
  }

  function shareButton(r) {
    if (!shareData(r)) return document.createDocumentFragment(); // ohne Fahrt (nur Fussweg) gibt es nichts zu teilen
    const btn = node("button", "link share", "Verbindung teilen");
    btn.type = "button";
    btn.addEventListener("click", async () => {
      const url = shareUrl(r);
      const text = shareText(r);
      try {
        if (navigator.share) return await navigator.share({ title: "HVV-Verbindung", text, url });
        await navigator.clipboard.writeText(url);
        btn.textContent = "Link kopiert";
        setTimeout(() => (btn.textContent = "Verbindung teilen"), 2000);
        announce("Link kopiert");
      } catch (e) {
        if (!e || e.name !== "AbortError") root.prompt("Link zum Kopieren:", url); // Teilen abgebrochen: nichts weiter; ohne Zwischenablage: Link zum Selbstkopieren
      }
    });
    return btn;
  }

  // ---- Alter der Daten: "vor 12 s", jede Sekunde neu gezaehlt ----

  // Fingerabdruck der Verbindungen ohne die Zuverlaessigkeit (die wird bei jedem Abruf neu gewuerfelt und schwankt um Zehntelprozent)
  const sigOf = (routes) => JSON.stringify(routes, (k, v) => (k === "reliability" || k === "catchByMin" ? undefined : v));
  const AUTO_S = 30; // alle 30 s von selbst neu abrufen, solange die Seite sichtbar ist (die GTI-Abrufe sind begrenzt)
  const ageText = (s) => `vor ${s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`}`;
  const ageSeconds = () => Math.max(0, Math.floor((Date.now() - state.fetchedAt) / 1000));
  function tickAge() {
    const val = document.querySelector(".age-val");
    if (!val || !state.fetchedAt) return;
    val.textContent = ageText(ageSeconds());
  }

  // Automatisch aktualisieren: nur bei sichtbarer Seite, nie parallel und nach einem Fehler erst wieder nach AUTO_S
  function autoRefresh() {
    if (!state.data || state.busy || document.visibilityState === "hidden") return;
    if (Date.now() - Math.max(state.fetchedAt, state.lastTry) >= AUTO_S * 1000) search(true);
  }

  function ageRow(withEarlier) {
    const row = node("div", "age");
    row.setAttribute("aria-live", "off"); // der Zaehler darf nicht jede Sekunde vorgelesen werden
    const btn = node("button", "refresh");
    btn.type = "button";
    btn.setAttribute("aria-label", "Aktualisieren");
    btn.title = "Aktualisieren";
    btn.append(icon("refresh"), node("b", "age-val", ""));
    btn.addEventListener("click", () => search(true));
    if (withEarlier) row.append(pager("earlier")); // links neben dem Aktualisieren, eine Zeile
    row.append(btn);
    if (state.refreshError) row.append(node("div", "err", state.refreshError));
    return row;
  }

  const reduceMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

  // ---- Farbschema: nur Hell und Dunkel ----
  // Ohne eigene Wahl folgt die Seite dem System; der Knopf zeigt, wohin ein Tipp wechselt, und merkt sich die Wahl.
  const THEME_ICONS = {
    light: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true" focusable="false"><circle cx="8" cy="8" r="3"/><path d="M8 1v1.5M8 13.5V15M1 8h1.5M13.5 8H15M3.05 3.05l1.06 1.06M11.89 11.89l1.06 1.06M3.05 12.95l1.06-1.06M11.89 4.11l1.06-1.06"/></svg>',
    dark: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M13.5 9.5A5.5 5.5 0 0 1 6.5 2.5a5.5 5.5 0 1 0 7 7z"/></svg>',
  };
  const isDark = () => {
    const chosen = document.documentElement.dataset.theme;
    return chosen ? chosen === "dark" : !!(window.matchMedia && matchMedia("(prefers-color-scheme: dark)").matches);
  };
  function syncThemeUi() {
    const dark = isDark();
    // Browserleiste: bei eigener Wahl beide Farben gleich setzen, sonst je nach System
    const colors = { light: "#f3f6f5", dark: "#0f1b1d" };
    const chosen = document.documentElement.dataset.theme;
    document.querySelectorAll('meta[name="theme-color"]').forEach((m) => {
      const own = /dark/.test(m.media || "") ? "dark" : "light";
      m.content = chosen ? colors[chosen] : colors[own];
    });
    const btn = $("theme");
    if (btn) {
      btn.innerHTML = THEME_ICONS[dark ? "light" : "dark"]; // Sonne im Dunkelmodus, Mond im Hellmodus
      const label = dark ? "Zum hellen Modus wechseln" : "Zum dunklen Modus wechseln";
      btn.setAttribute("aria-label", label);
      btn.title = label;
    }
  }
  function toggleTheme() {
    const next = isDark() ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    store.set("hvv.theme", next);
    syncThemeUi();
    announce(next === "dark" ? "Dunkler Modus" : "Heller Modus");
    pruneRouteMaps(new Set()); // Karten in neuem Stil neu aufbauen
    if (state.data) renderResults();
  }

  // Meldung fuer Screenreader: kurz und nur bei echten Aenderungen, nicht die ganze Liste bei jedem Abruf
  function announce(text) {
    const el = $("status");
    el.textContent = "";
    setTimeout(() => (el.textContent = text), 50);
  }

  // Der Neuaufbau der Liste darf den Tastaturfokus nicht verlieren (Auto-Aktualisierung alle 30 s)
  // ---- Frühere und spätere Verbindungen: weitere Suche rund um die gezeigten Abfahrten, Ergebnisse werden ergänzt ----

  // zusaetzliche Suchen ("pages") werden bei jedem Aktualisieren wiederholt, damit die Liste nicht auf die ersten Verbindungen zurueckspringt
  const berlinInput = (ts) => new Date(ts * 1000).toLocaleString("sv-SE", { timeZone: "Europe/Berlin" }).slice(0, 16).replace(" ", "T");
  const byDeparture = (a, b) => (a.plannedDep || 0) - (b.plannedDep || 0);
  const PAGER = { earlier: ["Frühere Verbindungen", "Keine früheren Verbindungen gefunden"], later: ["Spätere Verbindungen", "Keine späteren Verbindungen gefunden"] };

  // Verbindungen aus mehreren Suchen: doppelte (gleicher Schluessel) nur einmal, nach Abfahrt sortiert
  function mergeRoutes(...lists) {
    const seen = new Set();
    return lists.flat().filter((r) => !seen.has(r.key) && seen.add(r.key)).sort(byDeparture);
  }

  function pager(dir) {
    const b = node("button", "pager");
    b.append(icon(dir === "earlier" ? "up" : "down"), node("span", "", state.paging === dir ? "Lade …" : state.pageNote[dir] || PAGER[dir][0]));
    b.type = "button";
    b.dataset.dir = dir;
    b.disabled = !!state.paging;
    b.addEventListener("click", () => loadMore(dir));
    return b;
  }

  async function loadMore(dir) {
    if (state.paging || state.busy || !state.last || !state.data) return;
    const last = state.last, old = state.data.routes;
    state.paging = dir;
    state.pageNote = {};
    // nur die Knoepfe aendern, die Liste bleibt unberuehrt (kein Neuaufbau, nichts klappt auf oder zu)
    document.querySelectorAll(".pager").forEach((b) => {
      b.disabled = true;
      if (b.dataset.dir === dir) b.lastElementChild.textContent = "Lade …";
    });
    const params = new URLSearchParams(last.params);
    // spaeter: Abfahrt nach der letzten gezeigten; frueher: Ankunft vor der ersten (die GTI kennt "frueher" nur als Ankunftssuche)
    if (dir === "later") params.set("when", berlinInput(Math.max(...old.map((r) => r.plannedDep || 0)) + 60));
    else params.set("when", berlinInput((old[0].plannedArr || old[0].plannedDep) - 60));
    params.set("arrive", dir === "later" ? "0" : "1");
    try {
      const data = await getJson(`/api/route?${params}`);
      if (state.last !== last) return; // inzwischen neue Suche
      data.routes.forEach((r) => (r.key = routeKey(r)));
      const plain = state.data.routes.filter((r) => !r.variantOf);
      const merged = mergeRoutes(plain, data.routes);
      if (merged.length === plain.length) state.pageNote[dir] = PAGER[dir][1];
      else last.pages = [...(last.pages || []), params.toString()];
      const openKeys = new Set([...state.open].map((i) => old[i] && old[i].key));
      state.data.routes = merged.flatMap((r) => [r, ...old.filter((v) => v.variantOf === r.key)]);
      state.open = new Set(state.data.routes.flatMap((r, i) => (openKeys.has(r.key) ? [i] : [])));
      state.sig = sigOf(merged);
    } catch (e) {
      state.pageNote[dir] = `${e.message} – erneut versuchen`;
    } finally {
      state.paging = "";
      state.keepClosed = true; // zugeklappte Verbindungen bleiben zu: aufgeklappt wird nur nach einer neuen Suche die erste
      try {
        if (state.data) renderResults();
      } finally {
        state.keepClosed = false;
      }
    }
  }

  // ---- Anderer Umstieg: dieselbe erste Fahrt, aber Umstieg an einem anderen Halt (RE5 bis Hbf statt bis Harburg und dort in die S-Bahn) ----

  async function loadVariants(r) {
    const k = r.legs.findIndex((l) => l.line);
    if (r.variantsAsked || r.variantOf || r.custom || k < 0 || !r.legs.slice(k + 1).some((l) => l.line)) return;
    r.variantsAsked = true; // je Antwortobjekt einmal; nach einer geaenderten Aktualisierung gibt es neue Objekte und damit eine neue Suche
    const last = state.last;
    try {
      const res = await postJson("/api/variants", { prefix: r.legs.slice(0, k), leg: r.legs[k], to: new URLSearchParams(last.params).get("to"), before: r.realArr || r.plannedArr });
      const routes = state.data && state.last === last ? state.data.routes : null;
      const at = routes ? routes.indexOf(r) : -1;
      if (at < 0) return;
      const fresh = res.routes.map((v) => ({ ...v, key: routeKey(v), variantOf: r.key })).filter((v) => !routes.some((x) => x.key === v.key));
      if (!fresh.length) return;
      routes.splice(at + 1, 0, ...fresh);
      state.open = new Set([...state.open].map((i) => (i > at ? i + fresh.length : i)));
      renderResults();
    } catch (e) { /* Alternativen sind Beiwerk: ohne sie bleibt die Verbindung wie sie ist */ }
  }

  function renderResults() {
    const out = $("out");
    const active = document.activeElement;
    let keep = null;
    if (active && out.contains(active)) {
      if (active.classList.contains("trip-head")) keep = { head: [...out.querySelectorAll(".trip-head")].indexOf(active) };
      else if (active.classList.contains("refresh")) keep = { refresh: true };
      else if (active.classList.contains("pager")) keep = { pager: active.dataset.dir };
    }
    const result = renderResultsNow();
    if (keep) {
      const target = keep.pager ? out.querySelector(`.pager[data-dir="${keep.pager}"]`) : keep.refresh ? out.querySelector(".refresh") : out.querySelectorAll(".trip-head")[keep.head];
      if (target) target.focus({ preventScroll: true });
    }
    return result;
  }

  function renderResultsNow() {
    const out = $("out");
    out.replaceChildren();
    $("foot").hidden = !state.data || !state.data.routes.length;
    const data = state.data;
    updateSavedBar();
    if (!data) pruneRouteMaps(new Set());
    if (!data) return;
    if (state.fetchedAt) {
      out.append(ageRow(data.routes.length > 0));
      tickAge();
    }
    if (!data.routes.length) {
      const m = node("div", "msg");
      m.append(node("strong", "", "Keine Verbindung gefunden"), document.createTextNode(excludedModes() ? "Bitte Verkehrsmittel zulassen oder Zeit, Start und Ziel ändern." : "Bitte Zeit oder Start und Ziel ändern."));
      return out.append(m);
    }
    const t = minTransfer();
    const shown = data.routes.map((r, i) => i).filter((i) => !belowPunct(data.routes[i], t));
    if (shown.length && !state.keepClosed && !shown.some((i) => state.open.has(i))) state.open.add(shown[0]); // die erste sichtbare Verbindung ist aufgeklappt
    if (shown.length < data.routes.length) {
      const hiddenN = data.routes.length - shown.length;
      const note = node("div", "msg punct-note");
      note.append(node("span", "", shown.length ? `${hiddenN} ${hiddenN === 1 ? "Verbindung" : "Verbindungen"} unter ${minPunct()} % Pünktlichkeit ausgeblendet. ` : `Alle ${hiddenN} ${hiddenN === 1 ? "Verbindung ist" : "Verbindungen sind"} weniger als ${minPunct()} % pünktlich. `));
      const reset = node("button", "link", "Filter aufheben");
      reset.type = "button";
      reset.addEventListener("click", () => {
        $("punct").value = "0";
        $("punct").dispatchEvent(new Event("input"));
      });
      note.append(reset);
      if (shown.length) out.append(note);
      else return out.append(note);
    }
    // gleiche erste Fahrt (Linie, Abfahrt, Einstieg) in mehreren Verbindungen: der Umstiegshalt unterscheidet sie
    const firstRide = (r) => { const l = r.legs.find((x) => x.line); return l ? `${l.line}|${l.dep}|${l.from.id}` : ""; };
    const sameStart = new Map();
    data.routes.forEach((r) => sameStart.set(firstRide(r), (sameStart.get(firstRide(r)) || 0) + 1));
    data.routes.forEach((r, i) => {
      if (!shown.includes(i)) return;
      const trip = node("article", "trip" + (state.open.has(i) ? " open" : "") + (r.variantOf ? " variant" : "") + (isSaved(r) ? " saved" : ""));
      const banner = isSaved(r) ? statusBanner(r) : null;
      if (banner) trip.append(banner);
      const head = tripHead(r, t, !!firstRide(r) && sameStart.get(firstRide(r)) > 1);
      head.setAttribute("aria-expanded", String(state.open.has(i)));
      const body = tripBody(r, t, { ri: i, route: r, alts: [] });
      body.hidden = !state.open.has(i);
      head.addEventListener("click", () => {
        const open = body.hidden;
        body.hidden = !open;
        trip.classList.toggle("open", open);
        head.setAttribute("aria-expanded", String(open));
        if (open) {
          state.open.add(i);
          hydrateAlts(body, i, r);
          loadVariants(r);
          showRouteMap(body, r);
          fitStats(); // die Statistikzeile war zugeklappt und hatte keine Breite
          trip.scrollIntoView({ behavior: reduceMotion() ? "auto" : "smooth", block: "start" }); // aufgeklappte Verbindung fuellt den Bildschirm
        } else {
          state.open.delete(i);
          dropRouteMap(r.key);
        }
      });
      const headBox = node("div", "trip-headbox");
      headBox.append(head, saveStar(r, i));
      trip.append(headBox, body);
      out.append(trip);
      if (state.open.has(i)) {
        hydrateAlts(body, i, r);
        loadVariants(r);
        showRouteMap(body, r);
      }
    });
    out.append(pager("later"));
    pruneRouteMaps(new Set(data.routes.filter((_, i) => state.open.has(i) && shown.includes(i)).map((r) => r.key)));
    fitStats();
  }

  // Pillen unter der Zeit und die Pünktlichkeitszeile stehen immer in einer Zeile: die Schrift wird so weit verkleinert (--fit), bis sie passt
  const FIT_MIN = 0.7;
  function fitLine(host, probe) {
    host.style.removeProperty("--fit");
    for (let f = 1; probe.scrollWidth > probe.clientWidth + 1 && f > FIT_MIN; ) {
      f = Math.max(FIT_MIN, Math.round((f - 0.03) * 100) / 100);
      host.style.setProperty("--fit", String(f));
    }
  }
  function fitStats() {
    document.querySelectorAll(".trip-foot").forEach((el) => fitLine(el, el));
    document.querySelectorAll(".stat").forEach((el) => el.firstElementChild && fitLine(el, el.firstElementChild));
  }

  function showMessage(title, text, retry) {
    const out = $("out");
    out.replaceChildren();
    $("foot").hidden = true;
    const m = node("div", "msg err");
    m.append(node("strong", "", title));
    if (text) m.append(document.createTextNode(text));
    if (retry) {
      const b = node("button", "retry", "Erneut versuchen");
      b.type = "button";
      b.addEventListener("click", () => search());
      m.append(document.createElement("br"), b);
    }
    out.append(m);
    announce(text ? `${title}. ${text}` : title);
  }

  function showSkeleton() {
    announce("Suche läuft …");
    const out = $("out");
    out.replaceChildren();
    for (let i = 0; i < 2; i++) {
      const s = node("div", "skel");
      s.append(node("i"), node("i"), node("i"));
      out.append(s);
    }
  }

  let whenTouched = false;
  let sharedTrip = null; // Verbindung aus einem geteilten Link: nach der ersten Suche mit den geteilten Abfahrten aufklappen
  let showWhenSummary = () => {};

  // refresh = true: dieselbe Suche noch einmal (Start/Ziel/Zeitbezug wie zuletzt), Ergebnisse bleiben sichtbar und aufgeklappt
  async function search(refresh) {
    if (state.busy) return;
    const again = refresh === true && state.last && state.data;
    state.lastTry = Date.now();
    const go = $("go");
    state.busy = true;
    go.disabled = true;
    $("out").setAttribute("aria-busy", "true");
    if (state.controller) state.controller.abort();
    state.controller = new AbortController();
    const { signal } = state.controller;
    if (again) {
      state.refreshError = "";
      const btn = document.querySelector(".age .refresh");
      if (btn) {
        btn.disabled = true;
        btn.classList.add("busy");
      }
    } else showSkeleton();
    try {
      if (again) {
        const params = new URLSearchParams(state.last.params);
        if (!whenTouched) {
          $("when").value = nowLocalInput(); // "Jetzt" bleibt jetzt, auch beim Aktualisieren
          params.set("when", $("when").value);
        }
        const data = await getJson(`/api/route?${params}`, signal);
        const pages = await Promise.all((state.last.pages || []).map((q) => getJson(`/api/route?${q}`, signal)));
        const fresh = { ...data, from: state.last.from, to: state.last.to };
        [data, ...pages].forEach((d) => d.routes.forEach((r) => (r.key = routeKey(r))));
        fresh.routes = mergeRoutes(...[data, ...pages].map((d) => d.routes));
        const previous = state.data.routes;
        const sig = sigOf(fresh.routes);
        state.last.params = params.toString();
        if (sig === state.sig && !previous.some((r) => r.custom || isSaved(r)) && !state.refreshError) {
          // nichts hat sich geaendert: Liste stehen lassen (kein Zuklappen oder Springen), nur der Stand wird neu
          state.fetchedAt = Date.now();
          const btn = document.querySelector(".age .refresh");
          if (btn) {
            btn.disabled = false;
            btn.classList.remove("busy");
          }
          return tickAge();
        }
        state.sig = sig;
        await reapplyPicks(previous, fresh);
        await adoptSaved(fresh);
        await autoFixAll(fresh);
        state.data = fresh;
        state.fetchedAt = Date.now();
        renderResults();
        return announce("Verbindungen aktualisiert");
      }
      const [from, to] = [await resolve(fields.from, signal), await resolve(fields.to, signal)];
      for (const [which, place] of [["from", from], ["to", to]]) {
        if (!place) {
          fields[which].focus();
          state.data = null;
          const typed = fields[which].text;
          if (typed) return showMessage(`„${typed}“ nicht gefunden`, "Bitte Schreibweise prüfen oder Straße mit Hausnummer und Ort eingeben.", false);
          return showMessage(which === "from" ? "Start fehlt" : "Ziel fehlt", which === "from" ? "Bitte Adresse oder Haltestelle für den Start eingeben oder den Standort nutzen." : "Bitte Adresse oder Haltestelle für das Ziel eingeben.", false);
        }
      }
      if (samePlace(from, to)) {
        fields.to.focus();
        state.data = null;
        state.fetchedAt = 0;
        return showMessage("Start und Ziel sind identisch", "Bitte ein anderes Ziel oder einen anderen Start wählen.", false);
      }
      if (!whenTouched || !$("when").value) $("when").value = nowLocalInput();
      const params = new URLSearchParams({ from: placeParam(from), to: placeParam(to), arrive: document.querySelector('.seg [aria-checked="true"]').dataset.arrive });
      params.set("when", $("when").value);
      if (excludedModes()) params.set("no", excludedModes());
      const data = await getJson(`/api/route?${params}`, signal);
      state.pageNote = {};
      state.data = { ...data, from: from.label, to: to.label };
      store.set("hvv.searches", String(Number(store.get("hvv.searches") || 0) + 1));
      state.data.routes.forEach((r) => (r.key = routeKey(r)));
      state.sig = sigOf(state.data.routes);
      prefetchMapLib();
      state.altOpen.clear();
      state.stopsOpen.clear();
      state.courseOpen.clear();
      state.altError = null;
      state.last = { params: params.toString(), from: from.label, to: to.label, fromPlace: from, toPlace: to, pages: [] };
      let pickGone = false;
      if (sharedTrip) {
        if (sharedTrip.ignore) state.ignore.add(sharedTrip.key);
        const at = state.data.routes.findIndex((r) => r.key === sharedTrip.key);
        if (at >= 0 && sharedTrip.picks.length) {
          const route = state.data.routes[at], lead = route.legs.findIndex((l) => l.line);
          try {
            state.data.routes[at] = await applyPicks(route, sharedTrip.picks.map((p) => ({ index: p.index + lead, planned: p.planned })));
          } catch (e) {
            pickGone = true;
          }
        }
      }
      await adoptSaved(state.data);
      await autoFixAll(state.data);
      state.fetchedAt = Date.now();
      state.refreshError = pickGone ? PICK_GONE : "";
      const shared = sharedTrip ? state.data.routes.findIndex((r) => r.key === sharedTrip.key) : -1;
      sharedTrip = null;
      state.open = new Set([Math.max(0, shared)]);
      renderResults();
      const n = state.data.routes.length;
      announce(n ? `${n} ${n === 1 ? "Verbindung" : "Verbindungen"} gefunden` : "Keine Verbindung gefunden");
      // Fokus zu den Ergebnissen: das Tastaturfeld schliesst sich, Tastatur und Screenreader beginnen bei der ersten Verbindung
      const first = $("out").querySelector(".trip.open .trip-head") || $("out").querySelector(".trip-head") || $("out");
      first.focus({ preventScroll: true });
      // die Eingabemaske wird nach der Suche nicht mehr gebraucht: Oberkante der Ergebnisse an den oberen Rand (bei geteiltem Link die geteilte Verbindung)
      (shared > 0 ? first : $("out")).scrollIntoView({ block: "start", behavior: reduceMotion() ? "auto" : "smooth" });
    } catch (e) {
      if (e && e.name === "AbortError") return;
      if (again) {
        state.refreshError = `Aktualisieren fehlgeschlagen: ${e.message}`; // alte Ergebnisse bleiben stehen, ihr Alter laeuft weiter
        return renderResults();
      }
      state.data = null;
      state.fetchedAt = 0;
      showMessage("Suche fehlgeschlagen", e.message, true);
    } finally {
      state.busy = false;
      go.disabled = false;
      $("out").setAttribute("aria-busy", "false");
    }
  }

  function init() {
    // nach einer Auswahl: vom Start zum Ziel, vom Ziel (bei vorhandenem Start) zur Suche
    const advance = (which) => {
      if (which === "from") return fields.to.place ? search() : fields.to.focus();
      return fields.from.place || fields.from.text ? search() : fields.from.focus();
    };
    fields = { from: Field("from", { chosen: advance }), to: Field("to", { chosen: advance }) };
    $("swap").innerHTML = ICONS.swap;
    $("swap").addEventListener("click", () => {
      const a = { place: fields.from.place, text: fields.from.input.value }, b = { place: fields.to.place, text: fields.to.input.value };
      fields.from.set(b.place, b.text);
      fields.to.set(a.place, a.text);
    });
    $("when").value = nowLocalInput();
    const showWhen = () => {
      const arrive = document.querySelector(".seg [role=radio][aria-checked=true]").dataset.arrive === "1";
      const v = $("when").value;
      const d = new Date(v);
      const label = !whenTouched || !v ? "jetzt" : `${d.toLocaleDateString("de-DE", { day: "numeric", month: "numeric" })}., ${v.slice(11, 16)}`;
      $("when-val").textContent = `${arrive ? "Ankunft" : "Abfahrt"} ${label}`;
    };
    $("when").addEventListener("input", () => {
      whenTouched = true;
      showWhen();
    });
    $("now").addEventListener("click", () => {
      whenTouched = false;
      $("when").value = nowLocalInput();
      showWhen();
    });
    const seg = document.querySelectorAll(".seg [role=radio]");
    // Radiogruppe nach WAI-ARIA: nur die gewaehlte Taste ist per Tab erreichbar, Pfeiltasten wechseln
    const pick = (btn, focus) => {
      seg.forEach((b) => {
        b.setAttribute("aria-checked", String(b === btn));
        b.tabIndex = b === btn ? 0 : -1;
      });
      if (focus) btn.focus();
      showWhen();
    };
    seg.forEach((btn, n) => {
      btn.tabIndex = btn.getAttribute("aria-checked") === "true" ? 0 : -1;
      btn.addEventListener("click", () => pick(btn));
      btn.addEventListener("keydown", (e) => {
        const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
        if (!step) return;
        e.preventDefault();
        pick(seg[(n + step + seg.length) % seg.length], true);
      });
    });
    showWhenSummary = showWhen;
    showWhen();
    const saved = store.get("hvv.minTransfer");
    if (saved !== null && /^[0-5]$/.test(saved)) $("min").value = saved;
    const showMin = () => ($("min-val").textContent = minLabel(minTransfer()));
    showMin();
    const savedPunct = store.get("hvv.minPunct");
    if (savedPunct !== null && /^[0-5]$/.test(savedPunct)) $("punct").value = savedPunct;
    const showPunct = () => ($("punct-val").textContent = punctLabel(minPunct()));
    showPunct();
    const savedModes = store.get("hvv.noModes");
    modeChips().forEach((b) => {
      b.querySelector(".mi").innerHTML = ICONS[b.querySelector(".mi").dataset.icon];
      if (savedModes && savedModes.split(",").includes(b.dataset.mode)) b.setAttribute("aria-pressed", "false");
      b.addEventListener("click", () => {
        const on = b.getAttribute("aria-pressed") === "true";
        if (on && modeChips().filter((c) => c.getAttribute("aria-pressed") === "true").length === 1) return; // mindestens ein Verkehrsmittel bleibt
        b.setAttribute("aria-pressed", String(!on));
        store.set("hvv.noModes", modeChips().filter((c) => c.getAttribute("aria-pressed") === "false").map((c) => c.dataset.mode).join(","));
        $("modes-val").textContent = modesLabel();
        if (!state.last) return;
        const params = new URLSearchParams(state.last.params);
        if (excludedModes()) params.set("no", excludedModes());
        else params.delete("no");
        state.last.params = params.toString();
        state.last.pages = []; // frueher/spaeter geladene Verbindungen kennen den Filter nicht
        search(true); // gleiche Suche mit neuem Filter
      });
    });
    $("modes-val").textContent = modesLabel();
    $("punct").addEventListener("input", () => {
      showPunct();
      store.set("hvv.minPunct", $("punct").value);
      if (state.data) renderResults();
    });
    $("min").addEventListener("input", () => {
      showMin();
      store.set("hvv.minTransfer", String(minTransfer()));
      if (state.data) renderResults(); // Anschluesse sofort neu bewerten, kein neuer Abruf noetig
    });
    $("search").addEventListener("submit", (e) => {
      e.preventDefault();
      document.activeElement && document.activeElement.blur && document.activeElement.blur(); // Handytastatur sofort schliessen; der Fokus wandert nach dem Ergebnis zur ersten Verbindung
      search();
    });
    setInterval(() => {
      tickIn();
      tickAge();
      autoRefresh();
    }, 1000);
    window.addEventListener("resize", () => requestAnimationFrame(fitStats));
    document.addEventListener("visibilitychange", () => {
      tickAge();
      autoRefresh(); // zurueck im Tab: sofort neu abrufen, wenn der Stand alt ist
    });
    syncThemeUi();
    $("theme").addEventListener("click", toggleTheme);
    // Systemfarbschema wechselt: offene Routenkarten neu aufbauen, damit Kartenstil und Beschriftung passen
    if (window.matchMedia) {
      const scheme = matchMedia("(prefers-color-scheme: dark)");
      const changed = () => {
        syncThemeUi();
        pruneRouteMaps(new Set());
        if (state.data) renderResults();
      };
      if (scheme.addEventListener) scheme.addEventListener("change", changed);
    }
    installHint();
    state.saved = loadSaved();
    const link = new URLSearchParams(location.search);
    const shared = decodeShare(location.search);
    if (link.has("start") || link.has("destination")) history.replaceState(null, "", location.pathname); // ein Neuladen oder Merken der Seite soll nicht wieder die fremde Suche starten
    if (shared) {
      fields.from.set(shared.from.place, shared.from.text);
      fields.to.set(shared.to.place, shared.to.text);
      whenTouched = !!shared.when;
      if (shared.when) $("when").value = shared.when;
      pick(seg[shared.arrive ? 1 : 0]);
      // Filter des Absenders nur fuer diese Ansicht (nicht gespeichert); die geteilte Verbindung darf nicht am Puenktlichkeitsfilter haengen
      if (shared.min !== null) $("min").value = String(shared.min);
      showMin();
      const keep = modeChips().filter((b) => !shared.off.includes(b.dataset.mode));
      if (keep.length) modeChips().forEach((b) => b.setAttribute("aria-pressed", String(keep.includes(b))));
      $("modes-val").textContent = modesLabel();
      $("punct").value = "0";
      showPunct();
      if (shared.execute) {
        sharedTrip = shared;
        search();
      }
    } else if (state.saved) {
      const sv = state.saved;
      if (Date.now() / 1000 > Math.max(sv.plannedArr || 0, sv.realArrAtSave || 0) + 30 * 60) forgetSaved(); // Reise ist laengst vorbei
      else restoreSaved(sv);
    }
    if (pushCapable()) {
      getJson("/api/push/key").then((d) => (pushKey = d.key), () => {}); // nur fuer den Hinweistext am Knopf
      pushSync(); // Abo und Server wieder abgleichen (Reise vom letzten Besuch)
    }
    getJson("/api/colors").then((c) => Object.assign(COLORS, c)).catch(() => {});
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
    else init();
  }
  root.HvvRoute = { stayed, joinRide, joinCourses, decodeShare, shareData, shareQuery, shareText, placeParam, lineColor, tone, delayClass, signed, minLabel, recents, ageText, dur, alsoText, findProblem, tripStatus, reasonText, state, routeKey, mergeRoutes };
})(typeof self !== "undefined" ? self : this);
