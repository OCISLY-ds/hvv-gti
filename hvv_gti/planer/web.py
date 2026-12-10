"""Webserver fuer die Live-Karte: statische Seite, Fahrzeugdaten aus getVehicleMap, Basiskarte (PMTiles) und Linien-Logos.

Alle Betrachter teilen sich einen Cache: hoechstens ein getVehicleMap-Aufruf pro `refresh_s`, egal wie viele Browser
offen sind. Die Seite interpoliert die Zugpositionen selbst aus den Segmentzeiten (inkl. Verspaetung) und der Gleisgeometrie.
"""

import gzip
import hashlib
import ipaddress
import json
import logging
import math
import mimetypes
import re
import sys
import threading
import time
from datetime import datetime
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit
from zoneinfo import ZoneInfo

from ..gemeinsam.client import GtiAuthError, GtiClient, GtiError, GtiPermissionError
from ..gemeinsam.config import BUS5, Network
from .icons import CONTENT_TYPES, IconStore
from ..gemeinsam.dedupe import drop_ghosts, max_delay, trip_keys
from .extensions import EXTENSIONS, Seed, extend
from .geometry import clean, leg_shape, rail_features
from .planner import parse_place
from .signals import SignalIndex

log = logging.getLogger("hvv_gti.web")

MODES = {"S_BAHN": "S", "U_BAHN": "U", "R_BAHN": "R", "XPRESSBUS": "X", "METROBUS": "B"}
VEHICLE_TYPES = {mode: vehicle_type for vehicle_type, mode in MODES.items()}
COURSE_WINDOW_S = 5400  # Halteverlauf: je 90 min zurueck und voraus, das deckt auch den RE5 Cuxhaven - Hamburg ab
COURSE_CACHE_S = 60
TRACKS_SAVE_INTERVAL_S = 300
SEED_DIR = Path(__file__).resolve().parents[2] / "map" / "seed"
SEED_SIGNALS = SEED_DIR / "signals.json"  # OSM-Signale als Startdatei im Image
KX_M = math.cos(math.radians(53.55)) * 111320  # Meter je Grad Laenge/Breite bei Hamburg
KY_M = 110540
FIRST_FILL_WINDOW_S = 3900  # einmalig groesseres Fenster (> Takt des RE5), damit die Linien sofort komplett gezeichnet werden
MAX_POST_BYTES = 1_000_000  # /api/reroute bekommt die Abschnitte der Verbindung samt Verlauf fuer die Karte (bis ein paar hundert KB)
PUSH_PATHS = ("/api/push/watch", "/api/push/unwatch")
LIVE_PATHS = ("/api/vehicles", "/api/journey", "/api/tracks", "/api/config")  # nur mit eingeschalteter Live-Karte
LIVE_FILES = ("live.html", "app.js", "motion.js")
STATION_FILES = ("station.html",)  # 3D-Bahnhoefe vorerst abgeschaltet
REGIONAL_LINE = re.compile(r"^R[EB]\d")  # von den Regionalzuegen (R_BAHN) werden alle RE- und RB-Linien angezeigt


class TripIds:
    """Stabile Fahrt-IDs fuer die Karte.

    Die journeyID der GTI zaehlt Fahrten relativ zum Abrufzeitfenster ("Fahrt 0", "sdIndex 3") und wechselt von Abruf zu Abruf, teils
    zwischen hintereinanderfahrenden Zuegen; ausserdem liefert sie manche Fahrten doppelt. Eine Fahrt erkennt man an ihren Abschnitten:
    Linie, Haltepunktpaar und planmaessige Startzeit (Startzeit minus Verspaetung) aendern sich zwischen den Abrufen nicht.
    """

    KEEP_S = 7200

    def __init__(self):
        self._index: dict[tuple, str] = {}
        self._counter = 0

    @staticmethod
    def keys(line: str, segments: list[dict]) -> list[tuple]:
        return trip_keys(line, segments)

    def resolve(self, trips: list[tuple[str, list[dict]]], now: int) -> list[str | None]:
        """Eine ID je Fahrt (Linie, Segmente); None fuer Dubletten, die im selben Abruf schon vergeben wurden."""
        index = {k: v for k, v in self._index.items() if k[2] * 60 >= now - self.KEEP_S}
        taken: set[str] = set()
        result: list[str | None] = []
        for line, segments in trips:
            keys = self.keys(line, segments)
            votes: dict[str, int] = {}
            for key in keys:
                uid = index.get(key)
                if uid is not None:
                    votes[uid] = votes.get(uid, 0) + 1
            uid = max(votes, key=votes.get) if votes else None
            if uid in taken:
                result.append(None)  # dieselbe Fahrt unter zweiter journeyID
                continue
            if uid is None:
                self._counter += 1
                uid = f"t{self._counter}"
            taken.add(uid)
            for key in keys:
                index[key] = uid
            result.append(uid)
        self._index = index
        return result

    def match(self, uid: str, line: str, segments: list[dict]) -> int:
        """Wie viele Abschnitte der Fahrt gehoeren zur ID (zum Wiederfinden in einem anderen Abruf)?"""
        return sum(1 for key in self.keys(line, segments) if self._index.get(key) == uid)


def _stop(name: str, arrival: tuple[int, int | None] | None = None, departure: tuple[int, int | None] | None = None) -> dict:
    """Halt mit Ankunft (a, Verspaetung ad) und Abfahrt (t, Verspaetung d); Zeiten enthalten die Verspaetung, Minuten, None = unbekannt."""
    out: dict = {"n": name, "a": None, "ad": None, "t": None, "d": None}
    if arrival:
        out["a"], out["ad"] = int(arrival[0]), None if arrival[1] is None else int(arrival[1])
    if departure:
        out["t"], out["d"] = int(departure[0]), None if departure[1] is None else int(departure[1])
    return out


def build_course(journey: dict) -> dict | None:
    """Halteverlauf einer Fahrt aus den Segmenten: je Halt Ankunft und Abfahrt inkl. Verspaetung in Minuten."""
    segs = sorted(journey.get("segments", []), key=lambda s: s["startDateTime"])
    if not segs:
        return None
    stops: list[dict] = []
    for i, seg in enumerate(segs):
        prev = segs[i - 1] if i else None
        arrival = (prev["endDateTime"], prev.get("realtimeDelay")) if prev else None
        if prev is not None and prev.get("endStationKey") != seg.get("startStationKey"):
            stops.append(_stop(prev["endStationName"], arrival=arrival))  # Luecke in den Segmenten: der Halt dazwischen fehlt
            arrival = None
        stops.append(_stop(seg["startStationName"], arrival=arrival, departure=(seg["startDateTime"], seg.get("realtimeDelay"))))
    last = segs[-1]
    stops.append(_stop(last["endStationName"], arrival=(last["endDateTime"], last.get("realtimeDelay"))))
    line = journey.get("line", {})
    first = segs[0]
    # Planabfahrt am Ursprung nur, wenn die Fahrt dort wirklich beginnt (sonst waere es irgendein Zwischenhalt)
    planned = (first["startDateTime"] - 60 * (first.get("realtimeDelay") or 0)) // 60 * 60 if first.get("isFirst") else None
    return {
        "l": line.get("name") or "?",
        "dir": line.get("direction"),
        "o": line.get("origin") or stops[0]["n"],
        "dep": planned,
        "rt": bool(journey.get("realtime")),
        "stops": stops,
    }


class VehicleFeed:
    def __init__(
        self,
        client: GtiClient,
        data_dir: Path,
        *,
        refresh_s: float = 30.0,
        window_s: int = 300,
        bbox: tuple[float, float, float, float] = (8.45, 53.10, 10.95, 54.05),
        vehicle_types: tuple[str, ...] = ("S_BAHN", "U_BAHN", "R_BAHN", "XPRESSBUS"),
        bus: Network | None = BUS5,  # einzelne Metrobuslinien (Bus 5): eigener Abruf im engen Gebiet, nicht im Hauptabruf
    ):
        self.client = client
        self.refresh_s = refresh_s
        self.window_s = window_s
        self.bbox = bbox
        self.vehicle_types = list(vehicle_types)
        self.bus = bus
        self.tracks_path = data_dir / "tracks.json"
        self.signals = SignalIndex.load(data_dir / "signals.json") or SignalIndex.load(SEED_SIGNALS)
        self.tracks: dict[str, dict] = {}
        self.stations: dict[str, dict] = {}
        self.version = 0
        self._tracks_gz: tuple[int, bytes] | None = None
        self._edges: tuple[int, dict] | None = None
        self._saved_version = 0
        self._saved_at = 0.0
        self._snapshot: dict | None = None
        self._fetched_at = 0.0
        self._fetch_lock = threading.Lock()
        self._state_lock = threading.Lock()
        self._course_lock = threading.Lock()
        self.trips = TripIds()
        self.seed = Seed()
        self._courses: dict[str, tuple[float, list[dict]]] = {}
        self._load()

    def _load(self) -> None:
        try:
            data = json.loads(self.tracks_path.read_text("utf-8"))
            self.tracks, self.stations = data["tracks"], data["stations"]
            self.version = self._saved_version = 1
            for track in self.tracks.values():
                if not track.get("g"):  # aeltere Dateien: Geometrie einmalig bereinigen
                    track["p"], track["g"] = clean(track["p"]), 1
                    self.version = 2
                self._sign(track)
            log.info("Gleisgeometrie geladen: %d Abschnitte, %d Haltestellen", len(self.tracks), len(self.stations))
        except (OSError, ValueError, KeyError):
            pass

    def _sign(self, track: dict) -> None:
        """Signalpositionen ("s", Streckenanteile) am Abschnitt; nicht gespeichert, weil sie aus signals.json abgeleitet sind."""
        track["s"] = self.signals.fractions(track["p"]) if self.signals else []

    def _save(self, force: bool = False) -> None:
        if self.version == self._saved_version or (not force and time.monotonic() - self._saved_at < TRACKS_SAVE_INTERVAL_S):
            return
        try:
            self.tracks_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.tracks_path.with_suffix(".tmp")
            tmp.write_text(json.dumps({"tracks": {k: {"p": t["p"], "l": t["l"], "g": 1, **({"v": 1} if t.get("v") else {})} for k, t in self.tracks.items()}, "stations": self.stations}, separators=(",", ":")), "utf-8")
            tmp.replace(self.tracks_path)
            self._saved_version, self._saved_at = self.version, time.monotonic()
        except OSError as exc:
            log.warning("Gleisgeometrie nicht gespeichert: %s", exc)

    def _remember(self, key: str, points: list[float], line: str, from_key: str, from_name: str, to_key: str, to_name: str) -> None:
        track = self.tracks.get(key)
        if track is not None and track.get("v"):  # echte Geometrie ersetzt die Behelfslinie
            track["p"], track["g"] = clean(points), 1
            track.pop("v")
            track.pop("cum", None)
            self._sign(track)
            self.version += 1
        if track is None:
            track = self.tracks[key] = {"p": clean(points), "g": 1, "l": []}
            self._sign(track)
            self.version += 1
        if line not in track["l"]:
            track["l"].append(line)
            self.version += 1
        for st_key, name, (x, y) in ((from_key, from_name, points[:2]), (to_key, to_name, points[-2:])):
            station = self.stations.get(st_key)
            if station is None:
                station = self.stations[st_key] = {"n": name, "x": round(x, 5), "y": round(y, 5), "l": []}
                self.version += 1
            if line not in station["l"]:
                station["l"].append(line)
                self.version += 1

    def rail_json(self) -> tuple[str, bytes, bytes]:
        """(Version, JSON, gzip) der Nahverkehrsgleise fuer die Routenkarte; wird je Gleisversion einmal gebaut."""
        with self._state_lock:
            cached = getattr(self, "_rail", None)
            if cached and cached[0] == self.version:
                return cached
            body = json.dumps(rail_features(self.tracks), separators=(",", ":")).encode()
            self._rail = (self.version, f'"r{self.version}-{len(body):x}"', body, gzip.compress(body, 6))
            return self._rail

    def shape(self, leg: dict) -> list[float]:
        """Verlauf einer Fahrt der Verbindungssuche entlang der gelernten Gleise (fuer die Routenkarte)."""
        with self._state_lock:
            return leg_shape(self.tracks, leg)

    def _edge_index(self) -> dict[tuple[str, str], list[str]]:
        """(Starthalt, Zielhalt) -> Gleisabschnitte dazwischen, ueber die naechste bekannte Haltestelle (<= 150 m) an den Enden."""
        if self._edges is not None and self._edges[0] == self.version:
            return self._edges[1]
        stops = [(s["x"] * KX_M, s["y"] * KY_M, key) for key, s in self.stations.items()]

        def nearest(x: float, y: float) -> str | None:
            best = min(((math.hypot(x * KX_M - sx, y * KY_M - sy), key) for sx, sy, key in stops), default=None)
            return best[1] if best and best[0] <= 150 else None

        index: dict[tuple[str, str], list[str]] = {}
        for key, track in self.tracks.items():
            if track.get("v"):
                continue
            a, b = nearest(track["p"][0], track["p"][1]), nearest(track["p"][-2], track["p"][-1])
            if a and b and a != b:
                index.setdefault((a, b), []).append(key)
        self._edges = (self.version, index)
        return index

    def _bridge(self, line: str, s: dict) -> str | None:
        """Segment ohne Geometrie (die HVV-Daten lassen sie bei manchen Fahrten weg, z. B. S3 Fischbek - Neugraben): die Linie wird
        dem vorhandenen Gleis zwischen denselben Haltestellen zugeschlagen, sonst entsteht eine gerade Behelfsverbindung."""
        a, b = s.get("startStationKey"), s.get("endStationKey")
        if a not in self.stations or b not in self.stations or a == b:
            return None
        found = self._edge_index().get((a, b))
        if found:
            for key in found:
                if line not in self.tracks[key]["l"]:
                    self.tracks[key]["l"].append(line)
                    self.version += 1
            return found[0]
        key = f"{s['startStopPointKey']}>{s['endStopPointKey']}"
        track = self.tracks.get(key)
        if track is None:
            sa, sb = self.stations[a], self.stations[b]
            track = self.tracks[key] = {"p": [sa["x"], sa["y"], sb["x"], sb["y"]], "g": 1, "v": 1, "l": []}
            self._sign(track)
            self.version += 1
        if line not in track["l"]:
            track["l"].append(line)
            self.version += 1
        return key

    def _learn_segment(self, line: str, s: dict) -> str | None:
        """Gleis eines Segments merken (oder, wenn die Daten keine Geometrie haben, ueberbruecken); liefert den Gleisschluessel."""
        points = (s.get("track") or {}).get("track") or []
        if len(points) >= 4:
            key = f"{s['startStopPointKey']}>{s['endStopPointKey']}"
            self._remember(key, points, line, s["startStationKey"], s["startStationName"], s["endStationKey"], s["endStationName"])
            return key
        return self._bridge(line, s)

    def learn(self, span_s: int = 5400) -> int:
        """Gleise einmalig vorab lernen (frischer Host ohne tracks.json): ein Abruf je Richtung fuer `span_s` Sekunden zurueck und
        voraus. Die HVV-Daten liefern nur etwa 90 Minuten um jetzt herum, weiter in Zukunft oder Vergangenheit kommt nichts;
        alles Seltene (Nachtlinien, Wochenende, Umland) lernt die laufende Karte danach nach und nach. Rueckgabe: neue Gleise."""
        (lon1, lat1, lon2, lat2) = self.bbox
        now, before = int(time.time()), len(self.tracks)
        for begin, end in ((now - span_s, now), (now, now + span_s)):
            with self._fetch_lock:  # nacheinander mit den normalen Abrufen
                try:
                    response = self.client.get_vehicle_map(
                        (lon1, lat1), (lon2, lat2), begin, end, without_coords=False, vehicle_types=self.vehicle_types
                    )
                except GtiAuthError:
                    raise
                except (GtiPermissionError, GtiError) as exc:
                    log.warning("Gleise vorlernen: %s", exc)
                    continue
                with self._state_lock:
                    for j in response.get("journeys", []):
                        line = j.get("line", {}).get("name") or "?"
                        if j.get("vehicleType") == "R_BAHN" and not REGIONAL_LINE.match(line):
                            continue
                        for s in j.get("segments", []):
                            self._learn_segment(line, s)
        self._save(force=True)
        log.info("Gleise vorgelernt: %d neue, jetzt %d Abschnitte", len(self.tracks) - before, len(self.tracks))
        return len(self.tracks) - before

    def _fetch(self, first: bool) -> dict:
        now = int(time.time())
        window = FIRST_FILL_WINDOW_S if first else self.window_s
        (lon1, lat1, lon2, lat2) = self.bbox
        response = self.client.get_vehicle_map(
            (lon1, lat1), (lon2, lat2), now, now + window, without_coords=False, vehicle_types=self.vehicle_types
        )
        candidates = []
        journeys_in = self._extension_journeys(now)  # zuerst: das weitere Zeitfenster kennt mehr Abschnitte derselben Fahrt
        for j in response.get("journeys", []):
            extend(j, self.seed)
        journeys_in += response.get("journeys", [])
        journeys_in += self._bus_journeys(now, window)
        for j in drop_ghosts(journeys_in):
            line = j.get("line", {}).get("name") or "?"
            if j.get("vehicleType") == "R_BAHN" and not REGIONAL_LINE.match(line):
                continue
            segs = sorted(j.get("segments", []), key=lambda s: s["startDateTime"])
            out = []
            for s in segs:
                key = self._learn_segment(line, s)
                if s["endDateTime"] < now - 30 or s["startDateTime"] > now + self.window_s:
                    continue
                out.append(
                    {"a": s["startDateTime"], "b": s["endDateTime"], "k": key, "d": s.get("realtimeDelay"), "f": s["startStationName"], "t": s["endStationName"]}
                )
            if out:
                candidates.append((j, line, segs, out))
        ids = self.trips.resolve([(line, segs) for _, line, segs, _ in candidates], now)
        journeys = []
        for uid, (j, line, segs, out) in zip(ids, candidates):
            if uid is None:
                continue
            journeys.append(
                {
                    "id": uid,
                    "l": line,
                    "m": MODES.get(j.get("vehicleType", ""), "?"),
                    "dir": j.get("line", {}).get("direction"),
                    "o": j.get("line", {}).get("origin"),
                    "rt": bool(j.get("realtime")),
                    "s": out,
                    "end": bool(segs and segs[-1].get("isLast")),
                }
            )
        self._save(force=first)
        return {"now": now, "fetched": now, "journeys": journeys}

    def _extension_journeys(self, now: int) -> list[dict]:
        """Abgeschnittene Fahrten (S5 Dollern - Stade) aus einem eigenen Abruf mit weitem Zeitfenster und kleinem Gebiet: die
        ergaenzten Abschnitte liegen vor bzw. hinter dem Zeitfenster der Hauptabfrage, die Fahrt waere dort sonst nicht zu sehen."""
        if not EXTENSIONS or not self.seed.stations or "S_BAHN" not in self.vehicle_types:
            return []
        xs, ys = [s["x"] for s in self.seed.stations.values()], [s["y"] for s in self.seed.stations.values()]
        window = max(e.window_s for e in EXTENSIONS)
        try:
            response = self.client.get_vehicle_map(
                (min(xs) - 0.1, min(ys) - 0.1), (max(xs) + 0.1, max(ys) + 0.1), now - window, now + window,
                without_coords=False, vehicle_types=["S_BAHN"],
            )
        except GtiAuthError:
            raise
        except (GtiPermissionError, GtiError) as exc:
            log.warning("getVehicleMap (Verlaengerungen): %s", exc)
            return []
        return [j for j in response.get("journeys", []) if extend(j, self.seed)]

    def _bus_journeys(self, now: int, window: int, *, wide: bool = False, without_coords: bool = False) -> list[dict]:
        """Fahrten der Metrobuslinien aus `self.bus` (Bus 5). Der Typ METROBUS umfasst alle Metrobusse (~500 Fahrten je Abruf), deshalb
        ein enges Gebiet und der Linienfilter; gleiche Abschnitte wie bei der Bahn, die Haltestellen und Gleise lernt die Karte mit."""
        if self.bus is None:
            return []
        lon1, lat1, lon2, lat2 = self.bus.bbox
        begin, end = (now - window, now + window) if wide else (now, now + window)
        try:
            response = self.client.get_vehicle_map(
                (lon1, lat1), (lon2, lat2), begin, end, without_coords=without_coords, vehicle_types=list(self.bus.vehicle_types)
            )
        except GtiAuthError:
            raise
        except (GtiPermissionError, GtiError) as exc:
            log.warning("getVehicleMap (%s): %s", self.bus.name, exc)
            return []
        return [j for j in response.get("journeys", []) if (j.get("line", {}).get("name") or "") in self.bus.lines]

    def vehicles(self) -> dict | None:
        """Aktueller Stand; veraltete Daten liefert der Cache weiter, waehrend genau ein Thread nachlaedt."""
        with self._state_lock:
            snapshot, age = self._snapshot, time.monotonic() - self._fetched_at
        if snapshot is not None and age < self.refresh_s:
            return snapshot
        if not self._fetch_lock.acquire(blocking=snapshot is None):
            return snapshot
        try:
            with self._state_lock:
                if self._snapshot is not None and time.monotonic() - self._fetched_at < self.refresh_s:
                    return self._snapshot
            try:
                fresh = self._fetch(first=snapshot is None)
            except GtiAuthError:
                raise
            except (GtiPermissionError, GtiError) as exc:
                log.error("getVehicleMap: %s", exc)
                return snapshot
            with self._state_lock:
                self._snapshot, self._fetched_at = fresh, time.monotonic()
                log.info("getVehicleMap: %d Fahrten, %d Gleisabschnitte", len(fresh["journeys"]), len(self.tracks))
            return fresh
        finally:
            self._fetch_lock.release()

    def course(self, journey_id: str, mode: str) -> dict | None:
        """Halteverlauf einer Fahrt. Ein Weitfensterabruf je Fahrzeugart wird kurz gecacht und bedient alle Klicks darauf."""
        vehicle_type = VEHICLE_TYPES.get(mode)
        bus = vehicle_type is not None and self.bus is not None and vehicle_type in self.bus.vehicle_types
        if vehicle_type not in self.vehicle_types and not bus:
            return None
        with self._course_lock:
            cached = self._courses.get(vehicle_type)
            if cached is None or time.monotonic() - cached[0] > COURSE_CACHE_S:
                now = int(time.time())
                if bus:
                    found = drop_ghosts(self._bus_journeys(now, COURSE_WINDOW_S, wide=True, without_coords=True))
                else:
                    (lon1, lat1, lon2, lat2) = self.bbox
                    response = self.client.get_vehicle_map(
                        (lon1, lat1), (lon2, lat2), now - COURSE_WINDOW_S, now + COURSE_WINDOW_S, without_coords=True, vehicle_types=[vehicle_type]
                    )
                    found = drop_ghosts(response.get("journeys", []))
                for candidate in found:
                    extend(candidate, self.seed)
                cached = self._courses[vehicle_type] = (time.monotonic(), found)
            best, journey = (0, 0), None
            for candidate in cached[1]:
                line = candidate.get("line", {}).get("name") or "?"
                segments = candidate.get("segments", [])
                score = (self.trips.match(journey_id, line, segments), max_delay(segments))
                if score[0] > best[0] or (score[0] == best[0] and score[0] > 0 and score[1] > best[1]):
                    best, journey = score, candidate
        course = build_course(journey) if journey else None
        if course:
            course["id"] = journey_id
        return course

    def tracks_payload(self) -> tuple[int, bytes]:
        """(Version, gzip-JSON) der Gleisgeometrie; wird je Version nur einmal gepackt."""
        with self._state_lock:
            if self._tracks_gz is None or self._tracks_gz[0] != self.version:
                body = json.dumps({"v": self.version, "tracks": self.tracks, "stations": self.stations}, separators=(",", ":")).encode()
                self._tracks_gz = (self.version, gzip.compress(body, 6))
            return self._tracks_gz


class Handler(BaseHTTPRequestHandler):
    server_version = "hvv-map/0.1"
    protocol_version = "HTTP/1.1"
    app: "MapApp"

    def log_message(self, fmt, *args):
        log.debug("%s %s", self.address_string(), fmt % args)

    def _send(self, status: int, body: bytes, content_type: str, extra: dict[str, str] | None = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, obj, status: int = 200) -> None:
        body = json.dumps(obj, separators=(",", ":")).encode()
        headers = {"Cache-Control": "no-store", "Vary": "Accept-Encoding"}
        if len(body) > 1024 and "gzip" in self.headers.get("Accept-Encoding", ""):  # Routen sind 20+ KB, gepackt etwa ein Siebtel
            body = gzip.compress(body, 5)
            headers["Content-Encoding"] = "gzip"
        self._send(status, body, "application/json; charset=utf-8", headers)

    def do_HEAD(self):
        self.do_GET()

    def do_POST(self):
        path = unquote(urlsplit(self.path).path)
        if path not in ("/api/reroute", "/api/variants") and path not in PUSH_PATHS:
            return self._json({"error": "nicht gefunden"}, HTTPStatus.NOT_FOUND)
        try:
            size = int(self.headers.get("Content-Length") or 0)
            if not 0 < size <= MAX_POST_BYTES:
                return self._json({"error": "ungueltige Eingabe"}, HTTPStatus.BAD_REQUEST)
            body = json.loads(self.rfile.read(size))
            if not isinstance(body, dict):
                raise ValueError
        except (ValueError, UnicodeDecodeError):
            return self._json({"error": "ungueltige Eingabe"}, HTTPStatus.BAD_REQUEST)
        if path in PUSH_PATHS:
            return self._push(path, body)
        try:
            self._planner(path, body)
        except GtiAuthError as exc:
            log.error("GTI-Zugang abgelehnt: %s", exc)
            self._json({"error": "GTI-Zugang abgelehnt"}, HTTPStatus.BAD_GATEWAY)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _push(self, path: str, body: dict) -> None:
        push = self.app.push
        if push is None:
            return self._json({"error": "Push ist nicht eingerichtet"}, HTTPStatus.NOT_FOUND)
        if not self.app.limiter.allow(client_ip(self.client_address[0], self.headers.get("X-Forwarded-For"))):
            return self._json({"error": "Zu viele Anfragen – bitte kurz warten."}, HTTPStatus.TOO_MANY_REQUESTS)
        try:
            (push.watch if path == "/api/push/watch" else push.unwatch)(body)
        except (ValueError, KeyError, TypeError, AttributeError):
            return self._json({"error": "ungueltige Eingabe"}, HTTPStatus.BAD_REQUEST)
        self._json({"ok": True})

    def do_GET(self):
        path = unquote(urlsplit(self.path).path)
        try:
            if not self.app.live and path in LIVE_PATHS:  # die Kacheln braucht auch die Routenkarte im Planer
                return self._json({"error": "Live-Karte ist deaktiviert"}, HTTPStatus.NOT_FOUND)
            if path == "/api/vehicles":
                data = self.app.feed.vehicles()
                if data is None:
                    return self._json({"error": "keine Fahrzeugdaten verfuegbar"}, HTTPStatus.SERVICE_UNAVAILABLE)
                return self._json({**data, "server": time.time()})  # "server": Uhrzeit der Antwort, nicht des (gecachten) Abrufs
            if path == "/api/journey":
                query = parse_qs(urlsplit(self.path).query)
                journey_id, mode = (query.get(k, [""])[0] for k in ("id", "m"))
                try:
                    course = self.app.feed.course(journey_id, mode)
                except GtiAuthError:
                    raise
                except GtiError as exc:
                    log.error("Halteverlauf: %s", exc)
                    return self._json({"error": "Halteverlauf derzeit nicht abrufbar"}, HTTPStatus.BAD_GATEWAY)
                if course is None:
                    return self._json({"error": "Fahrt nicht mehr in den Daten"}, HTTPStatus.NOT_FOUND)
                return self._json(course)
            if path == "/api/tracks":
                self.app.feed.vehicles()
                version, body = self.app.feed.tracks_payload()
                etag = f'"{version}"'
                if self.headers.get("If-None-Match") == etag:
                    return self._send(HTTPStatus.NOT_MODIFIED, b"", "application/json", {"ETag": etag})
                return self._send(200, body, "application/json; charset=utf-8", {"Content-Encoding": "gzip", "ETag": etag, "Cache-Control": "no-cache"})
            if path == "/api/config":
                return self._json({"tiles": self.app.tiles_file().exists(), "tilesUrl": "/tiles/hamburg.pmtiles", "refreshS": self.app.feed.refresh_s, "xbus": "XPRESSBUS" in self.app.feed.vehicle_types, "bus": [l for l in (self.app.feed.bus.lines if self.app.feed.bus else ())]})
            if path in ("/api/stations", "/api/places", "/api/departures", "/api/route", "/api/alternatives", "/api/reverse", "/api/course"):
                return self._planner(path)
            if path == "/api/push/key":  # oeffentlicher VAPID-Schluessel; 404 = der Server verschickt keine Push-Nachrichten
                if self.app.push is None:
                    return self._json({"error": "Push ist nicht eingerichtet"}, HTTPStatus.NOT_FOUND)
                return self._json({"key": self.app.push.public_key})
            if path in ("/api/flow", "/api/flow/info", "/api/flow/shape"):
                return self._flow(path)
            if path == "/api/colors":
                return self._json(self.app.icons.colors())
            if path == "/healthz":
                return self._send(200, b"ok", "text/plain")
            if path.startswith("/icon/"):
                return self._icon(path[len("/icon/"):])
            if path == "/tiles/rail.json":  # Nahverkehrsgleise (S, U, RB, RE) aus der gelernten Gleisgeometrie
                _, etag, body, packed = self.app.feed.rail_json()
                headers = {"ETag": etag, "Cache-Control": "public, max-age=3600", "Vary": "Accept-Encoding"}
                if self.headers.get("If-None-Match") == etag:
                    return self._send(304, b"", "application/geo+json", headers)
                if "gzip" in self.headers.get("Accept-Encoding", ""):
                    headers["Content-Encoding"] = "gzip"
                    return self._send(200, packed, "application/geo+json", headers)
                return self._send(200, body, "application/geo+json", headers)
            if path == "/tiles/places.json":  # Orts- und Stadtteilnamen (scripts/extract_places.py), von der Routenkarte beschriftet
                return self._file(self.app.data_dir / "places.json", "application/json", cache="public, max-age=86400")
            if (tile := re.fullmatch(r"/tiles/r/(\d{1,2})/(\d{1,6})/(\d{1,6})\.png", path)):  # Rasterkacheln der Planer-Karte (Grafana-Geomap)
                png = self.app.raster_tiles().png(*map(int, tile.groups()))
                if png is None:
                    return self._send(404, b"not found", "text/plain")
                return self._send(200, png, "image/png", {"Cache-Control": "public, max-age=3600"})
            if path == "/tiles/hamburg.pmtiles":
                # cachebar: jede Routenkarte ist eine eigene MapLibre-Instanz und holte sonst dieselben Kachelbereiche (~200 KB) erneut
                return self._file(self.app.tiles_file(), "application/octet-stream", ranged=True, cache="public, max-age=86400")
            return self._static(path)
        except GtiAuthError as exc:
            log.error("GTI-Zugang abgelehnt: %s", exc)
            return self._json({"error": "GTI-Zugang abgelehnt"}, HTTPStatus.BAD_GATEWAY)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _flow(self, path: str) -> None:
        """Verspaetungskarte: /api/flow/info (Zeitraum, Linien), /api/flow/shape (Abschnitte als GeoJSON), /api/flow?period=&day=&part=&lines=&mode="""
        flow = self.app.flow
        if flow is None:
            return self._json({"error": "Verspaetungskarte nicht verfuegbar"}, HTTPStatus.NOT_FOUND)
        if path == "/api/flow/shape":
            feed = self.app.feed
            flow.topology.refresh()
            version = (feed.version, flow.topology.signature())
            cached = self.app._flow_shape
            if cached is None or cached[0] != version:
                with feed._state_lock:
                    tracks, stations = feed.tracks, feed.stations
                    body = json.dumps(flow.shapes(tracks, stations), separators=(",", ":")).encode()
                cached = self.app._flow_shape = (version, f'"f{version[0]}-{version[1]}-{len(body):x}"', body, gzip.compress(body, 6))
            _, etag, body, packed = cached
            headers = {"ETag": etag, "Cache-Control": "no-cache", "Vary": "Accept-Encoding"}
            if self.headers.get("If-None-Match") == etag:
                return self._send(304, b"", "application/geo+json", headers)
            if "gzip" in self.headers.get("Accept-Encoding", ""):
                headers["Content-Encoding"] = "gzip"
                return self._send(200, packed, "application/geo+json", headers)
            return self._send(200, body, "application/geo+json", headers)
        if not self.app.limiter.allow(client_ip(self.client_address[0], self.headers.get("X-Forwarded-For"))):
            return self._json({"error": "Zu viele Anfragen – bitte kurz warten."}, HTTPStatus.TOO_MANY_REQUESTS)
        if path == "/api/flow/info":
            return self._json(flow.info())
        query = parse_qs(urlsplit(self.path).query)
        arg = lambda name: (query.get(name, [""])[0] or "").strip()
        try:
            period = int(arg("period") or 30)
            day = None if arg("day") in ("", "all") else int(arg("day"))
            part = None if arg("part") in ("", "all") else int(arg("part"))
            lines = {x for x in arg("lines").split(",") if x}
            modes = {x for x in arg("mode").split(",") if x}
            if not 1 <= period <= 365 or (day is not None and not 0 <= day <= 1) or (part is not None and not 0 <= part <= 4) or len(lines) > 40:
                raise ValueError
            if not all(re.fullmatch(r"[SU]\d{1,3}", l) for l in lines) or not modes <= {"S", "U"}:
                raise ValueError
        except ValueError:
            return self._json({"error": "ungueltige Eingabe"}, HTTPStatus.BAD_REQUEST)
        return self._json(flow.select(period, day, part, lines or None, modes or None))

    def _planner(self, path: str, body: dict | None = None) -> None:
        planner = self.app.planner
        if planner is None:
            return self._json({"error": "Routenplaner nicht verfuegbar"}, HTTPStatus.NOT_FOUND)
        if not self.app.limiter.allow(client_ip(self.client_address[0], self.headers.get("X-Forwarded-For"))):
            return self._json({"error": "Zu viele Anfragen – bitte kurz warten."}, HTTPStatus.TOO_MANY_REQUESTS)
        query = parse_qs(urlsplit(self.path).query)
        arg = lambda name: (query.get(name, [""])[0] or "").strip()
        station = re.compile(r"^[A-Za-z0-9_.:-]{1,40}$")
        try:
            if path == "/api/stations":
                text = arg("q")
                return self._json({"stations": planner.stations(text) if len(text) >= 2 else []})
            if path == "/api/places":
                text = arg("q")[:80]
                return self._json({"places": planner.places(text) if len(text) >= 2 else []})
            if path == "/api/departures":
                if not station.match(arg("id")):
                    return self._json({"error": "ungueltige Station"}, HTTPStatus.BAD_REQUEST)
                return self._json(planner.departures(arg("id"), min(40, max(1, int(arg("n") or 20)))))
            if path == "/api/reverse":
                return self._json({"place": planner.reverse(float(arg("x")), float(arg("y")))})
            if path == "/api/alternatives":
                if not station.match(arg("station")) or not 0 < len(arg("line")) <= 20 or len(arg("dir")) > 120:
                    return self._json({"error": "ungueltige Eingabe"}, HTTPStatus.BAD_REQUEST)
                return self._json(planner.alternatives(arg("station"), arg("line"), arg("dir"), float(arg("after") or time.time()), min(8, max(1, int(arg("n") or 5))), arg("all") == "1"))
            if path == "/api/course":
                line_id = arg("line")
                service = arg("service")
                if not station.match(arg("station")) or not re.match(r"^[A-Za-z0-9_.:-]{1,60}$", line_id) or len(arg("dir")) > 120 or (service and not service.isdigit()):
                    return self._json({"error": "ungueltige Eingabe"}, HTTPStatus.BAD_REQUEST)
                return self._json(planner.course(line_id, arg("station"), float(arg("time")), arg("dir"), int(service) if service else None))
            if path == "/api/reroute":
                return self._reroute(planner, body or {})
            if path == "/api/variants":
                return self._variants(planner, body or {})
            start, dest = parse_place(arg("from")), parse_place(arg("to"))  # Haltestellen-ID oder Adresse/Standort als JSON
            if _same_place(start, dest):
                return self._json({"error": "Start und Ziel sind identisch. Bitte ein anderes Ziel wählen."}, HTTPStatus.BAD_REQUEST)
            when = datetime.now(ZoneInfo("Europe/Berlin"))
            if arg("when"):
                when = datetime.fromisoformat(arg("when")).replace(tzinfo=ZoneInfo("Europe/Berlin"))
            exclude = arg("no")
            if not re.fullmatch(r"[BXSURZ]{0,6}", exclude):
                raise ValueError("no")
            result = planner.route(start, dest, when, arg("arrive") == "1", exclude=exclude)
            if self.app.stats:
                self.app.stats.view("suche")
                self.app.stats.route(result)
            return self._json(result)
        except (ValueError, KeyError, TypeError, AttributeError, IndexError):
            return self._json({"error": "ungueltige Eingabe"}, HTTPStatus.BAD_REQUEST)
        except GtiAuthError:
            raise
        except GtiError as exc:
            log.error("Planer: %s", exc)
            return self._json({"error": "HVV-Schnittstelle derzeit nicht erreichbar"}, HTTPStatus.BAD_GATEWAY)
        except (BrokenPipeError, ConnectionResetError):
            return  # der Browser hat die Anfrage abgebrochen (Seite gewechselt, neue Suche): nichts mehr zu senden, kein Fehler
        except OSError as exc:
            log.error("Planer (Influx): %s", exc)
            return self._json({"error": "Messdaten derzeit nicht erreichbar"}, HTTPStatus.BAD_GATEWAY)

    def _reroute(self, planner, body: dict) -> None:
        """Verbindung mit einer anderen Abfahrt eines Fahrtabschnitts: {prefix, leg, planned, to, tail} -> {route}."""
        prefix, leg = body.get("prefix"), body.get("leg")
        if not isinstance(prefix, list) or len(prefix) > 12 or not all(isinstance(item, dict) for item in prefix) or not isinstance(leg, dict):
            raise ValueError("Abschnitte")
        planned = float(body["planned"])
        dest = parse_place(str(body.get("to") or ""))
        try:
            route = planner.reroute(prefix, leg, planned, dest, bool(body.get("tail")))
        except LookupError as exc:
            return self._json({"error": str(exc)}, HTTPStatus.NOT_FOUND)
        return self._json({"route": route})

    def _variants(self, planner, body: dict) -> None:
        """Andere Umstiegshalte fuer die erste Fahrt einer Verbindung: {prefix, leg, to, before} -> {routes}."""
        prefix, leg = body.get("prefix"), body.get("leg")
        if not isinstance(prefix, list) or len(prefix) > 12 or not all(isinstance(item, dict) for item in prefix) or not isinstance(leg, dict):
            raise ValueError("Abschnitte")
        dest = parse_place(str(body.get("to") or ""))
        return self._json({"routes": planner.variants(prefix, leg, dest, float(body["before"]))})

    def _icon(self, filename: str) -> None:
        name, _, fmt = filename.rpartition(".")
        try:
            path = self.app.icons.get(name, fmt)
        except GtiError as exc:
            log.warning("Linienindex nicht ladbar: %s", exc)
            path = None
        if path is None:
            return self._send(404, b"unbekannte Linie", "text/plain")
        self._file(path, CONTENT_TYPES[fmt], cache="public, max-age=86400")

    def _static(self, path: str) -> None:
        rel = "index.html" if path in ("", "/") else path.lstrip("/")
        if not self.app.live and rel in LIVE_FILES:
            return self._send(404, b"Live-Karte ist deaktiviert", "text/plain")
        if rel in STATION_FILES:
            return self._send(404, b"3D-Bahnhoefe sind deaktiviert", "text/plain")
        # Bahnhofsmodelle (scripts/build_stations.py) und 3D-Fahrzeuge fuer die 3D-Ansicht liegen als Startdaten im Image, nicht unter static/
        folder = rel.split("/", 1)[0]
        if folder in ("stations", "models"):
            root, rel = (SEED_DIR / folder).resolve(), rel[len(folder) + 1:]
        else:
            root = self.app.static_dir.resolve()
        target = (root / rel).resolve()
        if root not in target.parents and target != root:
            return self._send(404, b"not found", "text/plain")
        ctype = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
        if not target.is_file():
            return self._send(404, b"not found", "text/plain")
        stat = target.stat()
        etag = f'"{stat.st_mtime_ns:x}-{stat.st_size:x}"'
        # vendor/ und Icons aendern sich praktisch nie (1 MB MapLibre nicht bei jedem Aufruf neu laden); alles andere wird nur nachgefragt (304)
        cache = "public, max-age=86400" if rel.startswith("vendor/") or rel.endswith((".png", ".svg")) else "no-cache"
        # route.css/route.js tragen in der Startseite ?v=<Version>: Proxys und Browser (Cloudflare setzt sonst 4 h max-age) laden bei jeder Aenderung neu
        versioned = rel in VERSIONED_ASSETS and "v=" in urlsplit(self.path).query
        if versioned:
            cache = "public, max-age=31536000, immutable"
        index_body = None
        if rel == "index.html":
            ver = self.app.asset_version()
            index_body = _versioned_index(target.read_bytes(), ver)
            etag = f'"{ver}-{len(index_body):x}"'
            if self.app.stats:
                self.app.stats.view("start")
        headers = {"ETag": etag, "Cache-Control": cache, "Vary": "Accept-Encoding"}
        if self.headers.get("If-None-Match") == etag:
            return self._send(304, b"", ctype, headers)
        body = index_body if index_body is not None else (target.read_bytes() if stat.st_size <= STATIC_GZIP_MAX else None)
        if body is not None and ctype.split(";")[0] in COMPRESSIBLE and len(body) > 1024 and "gzip" in self.headers.get("Accept-Encoding", ""):
            body = _gzipped(target, etag, body)
            headers["Content-Encoding"] = "gzip"
        if body is None:
            return self._file(target, ctype, cache=cache)
        self._send(200, body, ctype, headers)

    def _file(self, path: Path, content_type: str, *, ranged: bool = False, cache: str = "no-cache") -> None:
        if not path.is_file():
            return self._send(404, b"not found", "text/plain")
        stat = path.stat()
        size = stat.st_size
        etag = f'"{stat.st_mtime_ns:x}-{size:x}"'  # pmtiles.js erkennt daran eine neu gebaute Kacheldatei und laedt neu
        header = self.headers.get("Range") if ranged else None
        if not header and self.headers.get("If-None-Match") == etag:
            return self._send(304, b"", content_type, {"ETag": etag, "Cache-Control": cache})
        if not header and content_type in COMPRESSIBLE and size <= STATIC_GZIP_MAX and "gzip" in self.headers.get("Accept-Encoding", ""):
            packed = _gzipped(path, etag, path.read_bytes())  # places.json: 95 KB -> 33 KB
            return self._send(200, packed, content_type, {"ETag": etag, "Cache-Control": cache, "Content-Encoding": "gzip", "Vary": "Accept-Encoding"})
        start, end, status = 0, size - 1, 200
        if header and header.startswith("bytes="):
            first, _, last = header[6:].split(",")[0].partition("-")
            try:
                if first == "":
                    start = max(0, size - int(last))
                else:
                    start = int(first)
                    end = min(size - 1, int(last)) if last else size - 1
            except ValueError:
                start, end = 0, size - 1
            if start > end or start >= size:
                return self._send(416, b"", "text/plain", {"Content-Range": f"bytes */{size}"})
            status = 206
        length = end - start + 1
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(length))
        self.send_header("Cache-Control", cache)
        self.send_header("ETag", etag)
        if ranged:
            self.send_header("Accept-Ranges", "bytes")
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        if self.command == "HEAD":
            return
        with path.open("rb") as fh:
            fh.seek(start)
            remaining = length
            while remaining > 0:
                chunk = fh.read(min(65536, remaining))
                if not chunk:
                    break
                self.wfile.write(chunk)
                remaining -= len(chunk)


STATIC_GZIP_MAX = 2_000_000
COMPRESSIBLE = {"text/html", "text/css", "text/javascript", "application/javascript", "application/json", "image/svg+xml", "application/manifest+json", "application/x-javascript"}
_GZ_CACHE: dict[str, tuple[str, bytes]] = {}  # Pfad -> (ETag, komprimierter Inhalt): jede Datei nur einmal packen


def _same_place(a, b) -> bool:
    """Start und Ziel meinen denselben Ort: gleiche Haltestellen-ID bzw. gleiche ID, oder (ohne ID) nahezu gleiche Koordinate."""
    ida = a if isinstance(a, str) else (a or {}).get("id")
    idb = b if isinstance(b, str) else (b or {}).get("id")
    if ida and idb:
        return ida == idb
    if isinstance(a, dict) and isinstance(b, dict):
        try:
            return abs(float(a["x"]) - float(b["x"])) < 0.0001 and abs(float(a["y"]) - float(b["y"])) < 0.0001  # ca. 10 m
        except (KeyError, TypeError, ValueError):
            return False
    return False


VERSIONED_ASSETS = ("route.css", "route.js")


def _versioned_index(html: bytes, ver: str) -> bytes:
    """Startseite mit Versionsparameter an den eigenen CSS/JS-Dateien (Cache-Busting)."""
    for name in VERSIONED_ASSETS:
        html = html.replace(f'"{name}"'.encode(), f'"{name}?v={ver}"'.encode())
    return html


def _gzipped(path: Path, etag: str, body: bytes) -> bytes:
    hit = _GZ_CACHE.get(str(path))
    if hit and hit[0] == etag:
        return hit[1]
    packed = gzip.compress(body, 6)
    _GZ_CACHE[str(path)] = (etag, packed)
    return packed


PROXY_NETWORKS = [ipaddress.ip_network(n) for n in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7")]  # Adressen, hinter denen ein Proxy steht


class RateLimiter:
    """Begrenzt Anfragen je Schluessel (Client-IP) auf `limit` pro `window_s` Sekunden. Schuetzt das gemeinsame GTI-Konto, wenn die
    Karte oeffentlich erreichbar ist: Abfahrten, Routen und Stationssuche loesen je einen GTI-Aufruf aus."""

    def __init__(self, limit: int, window_s: float = 60.0):
        self.limit, self.window_s = limit, window_s
        self._hits: dict[str, list[float]] = {}
        self._lock = threading.Lock()

    def allow(self, key: str, now: float | None = None) -> bool:
        if self.limit <= 0:
            return True
        now = time.monotonic() if now is None else now
        with self._lock:
            recent = [t for t in self._hits.get(key, []) if now - t < self.window_s]
            allowed = len(recent) < self.limit
            if allowed:
                recent.append(now)
            if recent:
                self._hits[key] = recent
            else:
                self._hits.pop(key, None)
            if len(self._hits) > 5000:  # Speicher begrenzen
                self._hits = {k: v for k, v in self._hits.items() if now - v[-1] < self.window_s}
            return allowed


def client_ip(peer: str, forwarded: str | None) -> str:
    """Hinter einem Reverse Proxy (privater/lokaler Peer) gilt die letzte Adresse aus X-Forwarded-For, die nicht selbst zu einem Proxy
    gehoert. Proxys (Traefik, Cloudflare) haengen die Adresse an, die sie selbst gesehen haben; vorangestellte Eintraege stammen vom
    Client und sind faelschbar (sonst liesse sich das Limit je Adresse mit einem erfundenen ersten Eintrag umgehen)."""

    def is_proxy(text: str) -> bool:
        try:
            address = ipaddress.ip_address(text)
        except ValueError:
            return False
        return address.is_loopback or any(address in net for net in PROXY_NETWORKS if net.version == address.version)

    if forwarded and is_proxy(peer):
        for item in reversed([part.strip() for part in forwarded.split(",")]):
            try:
                address = ipaddress.ip_address(item)
            except ValueError:
                break  # unlesbarer Eintrag: nichts dahinter ist glaubwuerdig
            if not is_proxy(str(address)):
                return str(address)
    return peer


class MapApp:
    def __init__(self, feed: VehicleFeed, icons: IconStore, static_dir: Path, data_dir: Path, planner=None, planner_rate: int = 60, live: bool = True, flow=None):
        self.feed, self.icons, self.static_dir, self.data_dir, self.planner = feed, icons, static_dir, data_dir, planner
        self.flow = flow  # Verspaetungskarte (hvv_gti/planer/flow.py), None = ausgeschaltet
        self._flow_shape: tuple | None = None
        self.live = live  # False: nur Routenplaner, keine Fahrzeugabrufe (getVehicleMap) fuer die Karte
        self.limiter = RateLimiter(planner_rate)
        self.stats = None  # WebStats (hvv_gti/planer/webstats.py), wenn HVV_STATS_DB_URL gesetzt ist
        self.push = None  # PushWatch (hvv_gti/planer/push.py), wenn HVV_PUSH_CONTACT gesetzt ist
        self._raster, self._raster_lock = None, threading.Lock()

    def asset_version(self) -> str:
        """Kurze Version der Planer-Dateien (aus Aenderungszeit und Groesse), ändert sich bei jedem Neubau."""
        parts = []
        for name in (*VERSIONED_ASSETS, "index.html"):
            try:
                st = (self.static_dir / name).stat()
                parts.append(f"{st.st_mtime_ns}:{st.st_size}")
            except OSError:
                parts.append("-")
        return hashlib.sha1("|".join(parts).encode()).hexdigest()[:10]

    def tiles_file(self) -> Path:
        return self.data_dir / "hamburg.pmtiles"

    def raster_tiles(self):
        from .rastertiles import RasterTiles  # Pillow wird nur fuer Grafana gebraucht

        with self._raster_lock:
            if self._raster is None:
                self._raster = RasterTiles(self.tiles_file(), self.feed.rail_json, self.data_dir / "places.json")
            return self._raster


class QuietServer(ThreadingHTTPServer):
    """Wie ThreadingHTTPServer, aber ohne Fehlertext fuer Verbindungen, die der Client (Browser, Proxy, Health-Check) selbst
    abbricht: das ist Alltag hinter einem Reverse Proxy und sonst eine Tracebackflut im Log."""

    daemon_threads = True
    request_queue_size = 128  # Standard 5: bei Lastspitzen verwirft der Kernel Verbindungen, Browser warten dann bis zu 60 s

    def handle_error(self, request, client_address):
        if isinstance(sys.exc_info()[1], (ConnectionError, TimeoutError)):  # Reset, Abbruch, gebrochene Leitung
            return
        super().handle_error(request, client_address)


def serve(app: MapApp, host: str, port: int, stop: threading.Event) -> None:
    handler = type("BoundHandler", (Handler,), {"app": app})
    httpd = QuietServer((host, port), handler)
    httpd.daemon_threads = True
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    log.info("%s laeuft auf http://%s:%d (Daten %s)", "Live-Karte" if app.live else "Routenplaner", host, port, app.data_dir)
    try:
        stop.wait()
    finally:
        httpd.shutdown()
        app.feed._save(force=True)
