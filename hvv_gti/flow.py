"""Verspaetungskarte: wo bauen S- und U-Bahnen Verspaetung ab (gruen), wo kommt welche dazu (rot)?

Messreihen und Grenzen
----------------------
`hvv_network_stop` hat keine Fahrt-ID, nur (Linie, Richtung, Halt, Art) und als Zeitstempel die planmaessige Minute. Fahrten
lassen sich trotzdem verbinden: Jeder Abschnitt A -> B einer (Linie, Richtung) hat einen festen geplanten Abstand zwischen den
Abfahrten (`offs`, aus getVehicleMap, siehe `Topology`). Die Abfahrt in A zur Planminute t gehoert zur Abfahrt in B zur Planminute
t + offs. Die Verspaetungsaenderung des Abschnitts ist `delay(B) - delay(A)`; am Endhalt zaehlt die Ankunft. Das Ergebnis wird je
Abschnitt gemittelt. Bei zwei Treffern (Abstand der Zuege kleiner als der Abstand der Abschnitte) wird die Paarung verworfen.

* Die GTI kennt nur ganze Minuten, die Mittelwerte ueber tausende Fahrten sind trotzdem auf wenige Sekunden genau (`se`).
* In B zaehlt die Abfahrt: Der Wert enthaelt die Haltezeit in B (Aufenthalt und Fahrzeit sind nicht trennbar).
* Ringlinien (U3) tragen fuer beide Fahrtrichtungen dasselbe Richtungsschild; ihre Paare sind teils falsch zugeordnet (`amb`).
* Ausfaelle und Fahrten ohne Echtzeit (`delay_s` fehlt) gehen nicht ein.

Ablauf: `FlowJob` rechnet je Ortstag einmal (heute und gestern immer wieder) und legt kleine Tagesdateien nach `<data>/flow/`
(`YYYY-MM-DD.json`). `Flow.select` fasst beliebige Zeitraeume, Tagesarten und Tageszeiten daraus zusammen, ohne die Datenbank zu
fragen. So braucht die Karte keine eigene Last auf dem Messdatenspeicher und laeuft auch auf der schwachen Maschine.
"""

import hashlib
import json
import logging
import math
import os
import re
import threading
import time
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

log = logging.getLogger("hvv_gti.flow")

TZ = ZoneInfo("Europe/Berlin")
MEASUREMENT = "hvv_network_stop"
VERSION = 2  # 2: Tagesdateien enthalten die Verspaetungsgruende ("r")
MIN_OFFSET_S, MAX_OFFSET_S = 1, 1800  # plausibler Abstand zweier Halte

# Tageszeiten (Ortsstunde der Abfahrt im Abschnittsanfang) und Tagesarten
PARTS = ((22, 5, "Nacht"), (5, 9, "Früh"), (9, 15, "Tagsüber"), (15, 19, "Nachmittag"), (19, 22, "Abend"))
PART_NAMES = [p[2] for p in PARTS]
PART_HOURS = [f"{p[0]}–{p[1]} Uhr" for p in PARTS]  # Ortszeit der planmaessigen Abfahrt am Anfang des Abschnitts
DAYTYPES = ("Werktag", "Sa/So/Feiertag")


def part_of(hour: int) -> int:
    for i, (start, end, _) in enumerate(PARTS):
        if (start <= hour < end) if start < end else (hour >= start or hour < end):
            return i
    return 0


def _easter(year: int) -> date:
    a, b, c = year % 19, year // 100, year % 100
    d, e = divmod(b, 4)
    f = (b + 8) // 25
    g = (b - f + 1) // 3
    h = (19 * a + b - d - g + 15) % 30
    i, k = divmod(c, 4)
    l = (32 + 2 * e + 2 * i - h - k) % 7
    m = (a + 11 * h + 22 * l) // 451
    month, day = divmod(h + l - 7 * m + 114, 31)
    return date(year, month, day + 1)


def holidays(year: int) -> set[date]:
    """Gesetzliche Feiertage in Hamburg (der HVV faehrt an ihnen einen Wochenendfahrplan)."""
    easter = _easter(year)
    days = [date(year, 1, 1), date(year, 5, 1), date(year, 10, 3), date(year, 10, 31), date(year, 12, 25), date(year, 12, 26)]
    days += [easter + timedelta(days=n) for n in (-2, 1, 39, 50)]  # Karfreitag, Ostermontag, Himmelfahrt, Pfingstmontag
    return set(days)


def daytype_of(day: date) -> int:
    """0 Werktag (Mo-Fr), 1 Samstag, Sonntag oder Feiertag (gleicher Fahrplanrhythmus, deshalb zusammengelegt)."""
    return 1 if day.weekday() >= 5 or day in holidays(day.year) else 0


# ---------------------------------------------------------------- Topologie

def group_key(e: dict) -> str:
    """Gleisabschnitt, auf dem Linien zusammengefasst und gezeichnet werden: Haltestellenpaar (verschiedene Linien/Bahnsteiggleise zwischen
    denselben Haltestellen teilen sich eine Zeichnung), ohne Stationsschluessel das Haltepunktpaar."""
    if e.get("ska") and e.get("skb"):
        return f"{e['ska']}>{e['skb']}"
    return e.get("tk") or f"{e['a']}>{e['b']}"


def edge_id(line: str, direction: str, a: str, b: str, last: bool) -> str:
    return hashlib.sha1(f"{line}|{direction}|{a}|{b}|{int(last)}".encode()).hexdigest()[:10]


class Topology:
    """Abschnitte (Linie, Richtung, A, B) mit geplanten Abstaenden; waechst, sobald ein Schnappschuss etwas Neues zeigt.

    Gespeichert wird in `path` (Datenverzeichnis); `seed` ist die Startdatei im Image. Die GTI liefert nur Fahrten der naechsten
    ein bis zwei Stunden, deshalb vereinigt `learn` die Schnappschuesse ueber den Tag (Spaetlinien, Nachtverkehr, Verstaerker)."""

    def __init__(self, path: Path, seed: Path | None = None):
        self.path, self.seed = Path(path), seed
        self.edges: dict[str, dict] = {}
        self.lock = threading.Lock()
        for source in (seed, self.path):
            if source and Path(source).is_file():
                try:
                    for e in json.loads(Path(source).read_text("utf-8")).get("edges", []):
                        self._add(e)
                except (OSError, ValueError) as exc:
                    log.warning("Abschnitte aus %s nicht lesbar: %s", source, exc)
        self._mark_ambiguous()

    def _add(self, e: dict) -> bool:
        cur = self.edges.get(e["id"])
        if cur is None:
            self.edges[e["id"]] = {**e, "offs": sorted(set(e["offs"]))}
            return True
        merged = sorted(set(cur["offs"]) | set(e["offs"]))
        changed = merged != cur["offs"]
        cur["offs"] = merged
        for key in ("tk", "ska", "skb"):
            if not cur.get(key) and e.get(key):
                cur[key] = e[key]
                changed = True
        return changed

    def learn(self, response: dict) -> int:
        """Abschnitte aus einer getVehicleMap-Antwort aufnehmen; Rueckgabe: Zahl neuer oder erweiterter Abschnitte."""
        found: dict[tuple, dict] = {}
        for journey in response.get("journeys", []):
            line = journey.get("line", {}).get("name") or "?"
            direction = journey.get("line", {}).get("direction") or "-"
            if line[:1] not in ("S", "U"):
                continue
            segs = sorted(journey.get("segments", []), key=lambda s: s["startDateTime"])
            plan = lambda t, s: t - 60 * (s.get("realtimeDelay") or 0)  # noqa: E731
            pairs = [
                (a, a["startStationName"], b["startStationName"], plan(b["startDateTime"], b) - plan(a["startDateTime"], a), False)
                for a, b in zip(segs, segs[1:])
                if a["endStationName"] == b["startStationName"]
            ]
            if segs and segs[-1].get("isLast"):  # nur ein echter Endhalt: die GTI kappt Fahrten am Fensterrand
                s = segs[-1]
                pairs.append((s, s["startStationName"], s["endStationName"], plan(s["endDateTime"], s) - plan(s["startDateTime"], s), True))
            for seg, a, b, offset, last in pairs:
                if not MIN_OFFSET_S <= offset <= MAX_OFFSET_S:
                    continue
                e = found.setdefault((line, direction, a, b, last), {"offs": set(), "tk": Counter(), "ska": seg.get("startStationKey"), "skb": seg.get("endStationKey")})
                e["offs"].add(int(offset))
                if seg.get("startStopPointKey") and seg.get("endStopPointKey"):
                    e["tk"][f"{seg['startStopPointKey']}>{seg['endStopPointKey']}"] += 1
        changed = 0
        with self.lock:
            for (line, direction, a, b, last), e in found.items():
                new = {
                    "id": edge_id(line, direction, a, b, last), "line": line, "dir": direction, "a": a, "b": b, "last": last,
                    "offs": sorted(e["offs"]), "ska": e["ska"], "skb": e["skb"], "tk": e["tk"].most_common(1)[0][0] if e["tk"] else None, "amb": False,
                }
                changed += self._add(new)
            self._mark_ambiguous()
        return changed

    def _mark_ambiguous(self) -> None:
        """Gibt es A -> B und B -> A in derselben (Linie, Richtung), ist die Paarung ueber die Zeit nicht sicher (Ringlinie)."""
        keys = {(e["line"], e["dir"], e["a"], e["b"]) for e in self.edges.values()}
        for e in self.edges.values():
            e["amb"] = (e["line"], e["dir"], e["b"], e["a"]) in keys

    def save(self) -> None:
        with self.lock:
            body = {"v": VERSION, "built": datetime.now(timezone.utc).isoformat(timespec="seconds"), "edges": sorted(self.edges.values(), key=lambda e: e["id"])}
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(body, ensure_ascii=False, separators=(",", ":")), "utf-8")
        os.replace(tmp, self.path)

    def signature(self) -> int:
        return len(self.edges)

    def refresh(self) -> bool:
        """Datei neu lesen, wenn ein anderer Prozess (hvv-flow) neue Abschnitte gelernt hat; nur lesend."""
        try:
            mtime = self.path.stat().st_mtime
        except OSError:
            return False
        if mtime <= getattr(self, "_mtime", 0.0):
            return False
        self._mtime = mtime
        try:
            fresh = json.loads(self.path.read_text("utf-8")).get("edges", [])
        except (OSError, ValueError):
            return False
        with self.lock:
            for e in fresh:
                self._add(e)
            self._mark_ambiguous()
        return True


# ---------------------------------------------------------------- Paarbildung

def pair_day(rows, edges, lo: float, hi: float) -> dict[str, dict[int, list[int]]]:
    """Aggregate je Abschnitt und Tageszeit fuer Abfahrten in A zwischen `lo` und `hi` (Unix-Sekunden).

    `rows`: (Zeit, Linie, Richtung, Halt, Art, Verspaetung s) mit der planmaessigen Minute als Zeit; Zeilen duerfen bis etwas ueber `hi`
    hinausreichen (Haltezeit in B nach Mitternacht). Ergebnis: Abschnitts-ID -> Tageszeit -> [n, Summe, Summe der Quadrate, n mit <= -60 s, n mit >= +60 s]."""
    series: dict[tuple, dict[int, int]] = defaultdict(dict)
    for ts, line, direction, station, kind, delay in rows:
        series[(line, direction, station, kind)][int(ts)] = int(delay)
    out: dict[str, dict[int, list[int]]] = {}
    for e in edges:
        sa = series.get((e["line"], e["dir"], e["a"], "departure"))
        sb = series.get((e["line"], e["dir"], e["b"], "arrival" if e["last"] else "departure"))
        if not sa or not sb:
            continue
        offs = sorted({(o + 30) // 60 * 60 for o in e["offs"]})
        stats: dict[int, list[int]] = {}
        for t, da in sa.items():
            if not lo <= t < hi:
                continue
            hits = [o for o in offs if (t + o) in sb]
            if len(hits) != 1:
                continue
            d = sb[t + hits[0]] - da
            s = stats.setdefault(part_of(datetime.fromtimestamp(t, TZ).hour), [0, 0, 0, 0, 0])
            s[0] += 1
            s[1] += d
            s[2] += d * d
            s[3] += d <= -60
            s[4] += d >= 60
        if stats:
            out[e["id"]] = stats
    return out


# ---------------------------------------------------------------- Verspaetungsgruende

DELAYED_S = 240  # "verspaetet" wie im Routenplaner: mehr als 3 min
MATCH_S = 330  # eine Meldung gilt fuer einen Halt, wenn sie innerhalb dieser Zeit (Erfassung alle 5 min) um ihn herum aktiv war
CATEGORIES = (
    "Betriebsablauf", "Störungen an der Strecke", "Fahrzeuge", "Bauarbeiten", "Einsätze und Zwischenfälle",
    "Personal und Streik", "Anschlüsse und Fahrgäste", "Sonstiges", "Wetter und Natur", "Keine Angabe",
)
NONE = len(CATEGORIES) - 1
# Erfassung der Stoerungsmeldungen (announcements.py): S5 und S7 seit dem ersten Lauf, alle anderen Linien erst ab diesem Tag.
# Davor ist "keine Meldung" nur "nicht erfasst" und darf nicht als "Keine Angabe" zaehlen.
REASON_SINCE = {"S5": date(2026, 10, 28), "S7": date(2026, 10, 28)}
REASON_SINCE_DEFAULT = date(2026, 12, 3)
_CATEGORY_WORDS = (  # (Teilwort des GTI-Grundes, Kategorie); die erste Uebereinstimmung gilt
    ("STAFF", 5), ("STRIKE", 5),
    ("WEATHER", 8), ("STORM", 8), ("SNOW", 8), ("ICE", 8), ("FLOOD", 8), ("TREE", 8), ("ANIMAL", 8),
    ("VEHICLE", 2), ("TECHNICAL", 2), ("BREAKDOWN", 2),
    ("ROADWORKS", 3), ("CONSTRUCTION", 3), ("MAINTENANCE", 3),
    ("ROUTE_BLOCKAGE", 1), ("SIGNAL", 1), ("SWITCH", 1), ("POINT_", 1), ("OVERHEAD", 1), ("TRACK", 1), ("INFRASTRUCTURE", 1), ("POWER", 1),
    ("POLICE", 4), ("FIRE", 4), ("ACCIDENT", 4), ("DEMONSTRATION", 4), ("EMERGENCY", 4), ("MEDICAL", 4), ("PERSON", 4), ("SECURITY", 4),
    ("PASSENGER", 6), ("CONNECTION", 6),
    ("SERVICE_FAILURE", 0), ("CONGESTION", 0), ("OPERATION", 0), ("TRAFFIC", 0), ("DISPOSITIVE", 0), ("SCHEDULE", 0),
    ("SPECIAL_EVENT", 7),
)


def category_of(reason: str, planned: bool) -> int | None:
    """GTI-Grund einer Stoerungsmeldung -> Kategorie; None bei UNDEFINED_PROBLEM (kein Grund genannt, meist Aufzug, Fahrplandaten, Hinweise)."""
    reason = (reason or "").upper()
    if not reason or reason == "UNDEFINED_PROBLEM":
        return None
    if reason == "ROAD_CLOSED":  # geplant = Sperrung wegen Bauarbeiten, sonst eine Streckenstoerung
        return 3 if planned else 1
    for word, cat in _CATEGORY_WORDS:
        if re.search(r"(^|_)" + re.escape(word), reason):  # am Wortanfang: "ICE" trifft nicht POLICE_REQUEST
            return cat
    return 7


def reasons_day(rows, announcements, lo: float, hi: float, day: date) -> dict[str, dict[int, list[int]]]:
    """Verspaetete Halte (>= DELAYED_S) je Linie und Tageszeit samt Gruenden: Linie -> Tageszeit -> [verspaetet, n je Kategorie].

    Ein Halt bekommt jeden Grund der Meldungen, die fuer seine Linie rund um die tatsaechliche Zeit aktiv waren, sonst "Keine Angabe".
    Nur ungeplante Meldungen zaehlen. Das ist eine zeitliche Zuordnung, kein Nachweis der Ursache. Linien ohne Erfassung an diesem Tag fehlen im Ergebnis."""
    import bisect

    active: dict[tuple[str, int], list[float]] = defaultdict(list)
    for t, line, reason, planned in announcements:
        if planned:  # geplante Meldungen (Bauarbeiten, Aufzuege, Hinweise) laufen oft wochenlang und erklaeren keine einzelne Verspaetung
            continue
        cat = category_of(reason, planned)
        if cat is not None:
            active[(line, cat)].append(t)
    for times in active.values():
        times.sort()
    by_line: dict[str, list[tuple[int, list[float]]]] = defaultdict(list)
    for (line, cat), times in active.items():
        by_line[line].append((cat, times))
    out: dict[str, dict[int, list[int]]] = {}
    for t, line, direction, station, kind, delay in rows:
        if delay < DELAYED_S or not lo <= t < hi or day < REASON_SINCE.get(line, REASON_SINCE_DEFAULT):
            continue
        actual = t + delay
        hit = []
        for cat, times in by_line.get(line, ()):
            i = bisect.bisect_left(times, actual - MATCH_S)
            if i < len(times) and times[i] <= actual + MATCH_S:
                hit.append(cat)
        cell = out.setdefault(line, {}).setdefault(part_of(datetime.fromtimestamp(t, TZ).hour), [0] * (len(CATEGORIES) + 1))
        cell[0] += 1
        for cat in hit or (NONE,):
            cell[1 + cat] += 1
    return out


# ---------------------------------------------------------------- Tagesdateien und Auswahl

def day_bounds(day: date) -> tuple[float, float]:
    start = datetime(day.year, day.month, day.day, tzinfo=TZ)
    end = datetime.combine(day + timedelta(days=1), datetime.min.time(), tzinfo=TZ)
    return start.timestamp(), end.timestamp()


def _line_order(line: str) -> tuple:
    return (line[0], int(line[1:]) if line[1:].isdigit() else 0, line)


class Flow:
    """Liest die Tagesdateien und fasst sie nach Zeitraum, Tagesart, Tageszeit und Linien zusammen (nur lesend)."""

    CACHE_S = 300.0

    def __init__(self, directory: Path, topology: Topology):
        self.dir, self.topology = Path(directory), topology
        self._cache: dict[tuple, tuple[float, dict]] = {}
        self._lock = threading.Lock()

    def days(self) -> list[date]:
        out = []
        for p in self.dir.glob("????-??-??.json"):
            try:
                out.append(date.fromisoformat(p.stem))
            except ValueError:
                continue
        return sorted(out)

    def _load(self, day: date) -> dict | None:
        try:
            return json.loads((self.dir / f"{day.isoformat()}.json").read_text("utf-8"))
        except (OSError, ValueError):
            return None

    def info(self) -> dict:
        have = [d for d in self.days()]
        return {
            "days": len(have), "first": have[0].isoformat() if have else None, "last": have[-1].isoformat() if have else None,
            "parts": PART_NAMES, "partHours": PART_HOURS, "daytypes": list(DAYTYPES),
            "lines": sorted({e["line"] for e in self.topology.edges.values()}, key=_line_order),
        }

    def select(self, period: int, daytype: int | None, part: int | None, lines: set[str] | None, modes: set[str] | None) -> dict:
        """Abschnitte (Gleisabschnitt -> Werte) der letzten `period` Tage; `None` = alle Tagesarten bzw. Tageszeiten."""
        self.topology.refresh()
        have = self.days()
        stamp = []
        for day in have[-2:]:  # neue oder neu gerechnete Tage (heute, gestern) machen den Zwischenspeicher ungueltig
            try:
                stamp.append((self.dir / f"{day.isoformat()}.json").stat().st_mtime_ns)
            except OSError:
                stamp.append(0)
        key = (period, daytype, part, frozenset(lines or ()), frozenset(modes or ()), self.topology.signature(), len(have), tuple(stamp))
        with self._lock:
            hit = self._cache.get(key)
            if hit and time.monotonic() - hit[0] < self.CACHE_S:
                return hit[1]
        newest = have[-1] if have else None
        wanted = [d for d in have if newest and (newest - d).days < period and (daytype is None or daytype_of(d) == daytype)]
        edges = self.topology.edges
        agg: dict[str, list[int]] = {}
        used = 0
        why = [0] * (len(CATEGORIES) + 1)
        used_days: list[date] = []
        for day in wanted:
            data = self._load(day)
            if not data or not data.get("rows"):
                continue
            used += 1
            used_days.append(day)
            for line, parts in (data.get("r") or {}).items():
                if (lines and line not in lines) or (modes and line[:1] not in modes):
                    continue
                for p, cell in parts.items():
                    if part is None or int(p) == part:
                        for i in range(len(why)):
                            why[i] += cell[i]
            for eid, parts in data.get("e", {}).items():
                e = edges.get(eid)
                if e is None or (lines and e["line"] not in lines) or (modes and e["line"][:1] not in modes):
                    continue
                total = agg.setdefault(eid, [0, 0, 0, 0, 0])
                for p, s in parts.items():
                    if part is None or int(p) == part:
                        for i in range(5):
                            total[i] += s[i]
        # Je Gleisabschnitt zaehlen Abfahrtswerte (inkl. Haltezeit in B); Ankunftswerte (Endhalt) nur, wenn es nichts anderes gibt.
        groups: dict[str, dict] = {}
        for eid, s in agg.items():
            if not s[0]:
                continue
            e = edges[eid]
            gkey = group_key(e)
            g = groups.setdefault(gkey, {"k": gkey, "a": e["a"], "b": e["b"], "dep": [0] * 5, "arr": [0] * 5, "by": {"dep": [], "arr": []}, "amb": {"dep": False, "arr": False}})
            side = "arr" if e["last"] else "dep"
            for i in range(5):
                g[side][i] += s[i]
            g["by"][side].append((e["line"], e["dir"], s[0], s[1]))
            g["amb"][side] = g["amb"][side] or e["amb"]
        result = []
        for g in groups.values():
            side = "dep" if g["dep"][0] else "arr"
            n, total, squares, gained, lost = g[side]
            mean = total / n
            var = max(0.0, squares / n - mean * mean)
            by = sorted(g["by"][side], key=lambda x: -x[2])[:6]
            result.append({
                "k": g["k"], "a": g["a"], "b": g["b"], "n": n, "mean": round(mean, 1), "se": round(math.sqrt(var / n), 1),
                "gain": round(100 * gained / n), "loss": round(100 * lost / n), "amb": g["amb"][side], "end": side == "arr",
                "by": [[l, d, c, round(t / c)] for l, d, c, t in by],
            })
        known = {e["line"] for e in edges.values() if (not lines or e["line"] in lines) and (not modes or e["line"][:1] in modes)}
        covered = sorted((l for l in known if any(d >= REASON_SINCE.get(l, REASON_SINCE_DEFAULT) for d in used_days)), key=_line_order)
        reasons = {"delayed": why[0], "items": [[CATEGORIES[i], why[1 + i]] for i in range(len(CATEGORIES))], "lines": covered,
                   "since": {l: REASON_SINCE.get(l, REASON_SINCE_DEFAULT).isoformat() for l in covered}, "asof": used_days[-1].isoformat() if used_days else None}
        out = {"period": period, "days": used, "edges": result, "reasons": reasons}
        with self._lock:
            if len(self._cache) > 24:
                self._cache.clear()
            self._cache[key] = (time.monotonic(), out)
        return out

    def shapes(self, tracks: dict, stations: dict) -> dict:
        """GeoJSON der Abschnitte (Gleisgeometrie des Servers, sonst gerade von Halt zu Halt), Schluessel `k` wie in `select`."""
        from .geometry import _rdp

        # je Gruppe die erste Kante mit bekannter Gleisgeometrie, sonst eine gerade Linie von Halt zu Halt
        chosen: dict[str, tuple[dict, list]] = {}
        for e in sorted(self.topology.edges.values(), key=lambda e: e["id"]):
            gkey = group_key(e)
            pts = (tracks.get(e.get("tk") or "") or {}).get("p") or []
            coords = [(pts[i], pts[i + 1]) for i in range(0, len(pts) - 1, 2)]
            if len(coords) >= 2 and (gkey not in chosen or len(chosen[gkey][1]) < 2):
                chosen[gkey] = (e, coords)
            elif gkey not in chosen:
                chosen[gkey] = (e, [])
        features = []
        for gkey, (e, coords) in chosen.items():
            if len(coords) < 2:
                a, b = stations.get(e.get("ska") or ""), stations.get(e.get("skb") or "")
                if not a or not b:
                    continue
                coords = [(a["x"], a["y"]), (b["x"], b["y"])]
            coords = _rdp(coords, 0.00002)
            features.append({"type": "Feature", "properties": {"k": gkey, "a": e["a"], "b": e["b"]}, "geometry": {"type": "LineString", "coordinates": [[round(x, 5), round(y, 5)] for x, y in coords]}})
        return {"type": "FeatureCollection", "features": features}


# ---------------------------------------------------------------- Hintergrundrechnung

class FlowJob:
    """Rechnet fehlende Tage nach und haelt heute und gestern aktuell. `reader.stop_rows(lo, hi)` liefert die Messzeilen."""

    BACKFILL_DAYS = 90
    TOPOLOGY_EVERY_S = 3600
    STALE_PER_PASS = 4

    def __init__(self, reader, topology: Topology, directory: Path, client=None, now=time.time):
        self.reader, self.topology, self.dir, self.client, self.now = reader, topology, Path(directory), client, now
        self.dir.mkdir(parents=True, exist_ok=True)
        self._learned_at = 0.0

    def _path(self, day: date) -> Path:
        return self.dir / f"{day.isoformat()}.json"

    def compute_day(self, day: date) -> dict:
        lo, hi = day_bounds(day)
        rows = self.reader.stop_rows(lo, hi + 1200)
        edges = list(self.topology.edges.values())
        data = pair_day(rows, edges, lo, hi)
        try:
            announcements = self.reader.announcement_rows(lo - 600, hi + 600)
        except (OSError, AttributeError):  # Leser ohne Meldungen: nur die Abschnitte werden gerechnet
            announcements = []
        why = reasons_day(rows, announcements, lo, hi, day)
        final = hi + 3 * 3600 < self.now()  # nach Tagesende ist nichts mehr nachzutragen (ein paar Stunden Puffer)
        body = {"v": VERSION, "date": day.isoformat(), "topo": self.topology.signature(), "final": final, "rows": len(rows), "r": {l: {str(p): c for p, c in v.items()} for l, v in why.items()}, "e": {k: {str(p): s for p, s in v.items()} for k, v in data.items()}}
        tmp = self._path(day).with_suffix(".tmp")
        tmp.write_text(json.dumps(body, separators=(",", ":")), "utf-8")
        os.replace(tmp, self._path(day))
        return body

    def learn_topology(self) -> None:
        if self.client is None or self.now() - self._learned_at < self.TOPOLOGY_EVERY_S:
            return
        self._learned_at = self.now()
        t0 = int(self.now())
        try:
            response = self.client.get_vehicle_map((9.40, 53.30), (10.40, 53.80), t0, t0 + 3600, vehicle_types=["S_BAHN", "U_BAHN"])
        except Exception as exc:  # GTI gerade nicht erreichbar: beim naechsten Mal wieder
            log.warning("Abschnitte lernen: %s", exc)
            return
        changed = self.topology.learn(response)
        if changed:
            self.topology.save()
        log.info("Abschnitte: %d bekannt, %d neu oder erweitert", self.topology.signature(), changed)

    def todo(self) -> tuple[list[date], list[date]]:
        """(zu rechnen, veraltet): fehlende Tage, heute, gestern und nicht abgeschlossene; getrennt davon Tage, die mit weniger Abschnitten
        gerechnet wurden als jetzt bekannt sind (neueste zuerst). Veraltete Tage werden nur nach und nach nachgeholt (`STALE_PER_PASS`),
        solange die Abschnitte noch dazulernen, sonst wuerde jede neue Spaetlinie alle Tage neu rechnen lassen."""
        today = datetime.fromtimestamp(self.now(), TZ).date()
        must, stale = [], []
        for back in range(self.BACKFILL_DAYS):
            day = today - timedelta(days=back)
            try:
                meta = json.loads(self._path(day).read_text("utf-8"))
            except (OSError, ValueError):
                meta = None
            if meta is None:
                if back < 60:  # sehr alte Tage ohne Daten nicht dauernd neu abfragen: eine leere Datei merkt sich das
                    must.append(day)
            elif back <= 1 or not meta.get("final") or meta.get("v", 1) < VERSION:
                must.append(day)
            elif meta.get("topo", 0) < self.topology.signature() and meta.get("rows"):
                stale.append(day)
        return must, stale

    def run_once(self, sleep=time.sleep, pause: float = 1.0, budget: int | None = None) -> int:
        self.learn_topology()
        done = 0
        must, stale = self.todo()
        todo = must + stale[: self.STALE_PER_PASS]
        if len(todo) > 3:
            log.info("%d Tage zu rechnen (%d weitere mit altem Abschnittsstand folgen)", len(todo), max(0, len(stale) - self.STALE_PER_PASS))
        for day in todo:
            if budget is not None and done >= budget:
                break
            try:
                self.compute_day(day)
            except OSError as exc:
                log.error("Tag %s: %s", day, exc)
                break
            done += 1
            sleep(pause)
        return done
