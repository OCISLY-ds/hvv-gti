"""Rasterkacheln (PNG) der Routenplaner-Karte fuer Grafana: dessen Geomap-Panel kann keine Vektorkacheln.

Liest map/data/hamburg.pmtiles (PMTiles v3, gzip, MVT) und zeichnet sie mit den Farben von mapStyle() in map/static/route.js
(Hellmodus) plus den Nahverkehrsgleisen. Ueber Zoom 14 wird die Kachel der Stufe 14 vergroessert.
"""

from __future__ import annotations

import gzip
import json
import math
import struct
import threading
from functools import lru_cache
from io import BytesIO
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

CANVAS = 512  # gezeichnet wird doppelt so gross und dann auf 256 verkleinert (Kantenglaettung)
COLORS = {
    "bg": "#f2efe9", "green": "#d3e6c3", "ind": "#e4e1da", "land": "#ebe8e1", "water": "#a9d3f0",
    "bld": "#dedad2", "road": "#ffffff", "rail": "#5d6b7d",
}
GREEN, INDUSTRIAL = {"park", "wood", "grass", "scrub", "national_park"}, {"industrial", "parking"}
# Ortsnamen wie im Routenplaner (PLACE_MINZOOM in route.js, dort gilt eine 512er Kachelgroesse: eine Stufe hoeher als hier), Schriftgroesse auf der 512er Zeichenflaeche
PLACE_MINZOOM = {"c": 0, "t": 8, "a": 9, "s": 10, "q": 11, "n": 11.8, "v": 11.5, "h": 13}
PLACE_RANK = {"c": 0, "t": 1, "a": 2, "s": 3, "q": 4, "v": 5, "n": 6, "h": 7}
PLACE_SIZE = {"c": 28, "t": 28, "a": 26, "s": 24, "q": 24, "v": 20, "n": 20, "h": 20}
PLACE_PAD = 200  # Namen, deren Mittelpunkt bis so weit ausserhalb der Kachel liegt, werden mitgezeichnet (die Nachbarkachel zeichnet den Rest)
FONTS = Path(__file__).parent / "fonts"
NOT_ROAD = {"path", "major_rail", "minor_rail"}


def stops(zoom: float, points: list[tuple[float, float]]) -> float:
    """Linienbreite je Zoomstufe wie `interpolate linear` in MapLibre."""
    if zoom <= points[0][0]:
        return points[0][1]
    for (z0, v0), (z1, v1) in zip(points, points[1:]):
        if zoom <= z1:
            return v0 + (v1 - v0) * (zoom - z0) / (z1 - z0)
    return points[-1][1]


def tile_id(z: int, x: int, y: int) -> int:
    """Hilbert-Kennung der Kachel (PMTiles v3)."""
    acc = (4**z - 1) // 3
    s = 1 << z >> 1
    while s:
        rx, ry = int(bool(x & s)), int(bool(y & s))
        acc += s * s * ((3 * rx) ^ ry)
        if not ry:
            if rx:
                x, y = s - 1 - x, s - 1 - y
            x, y = y, x
        s >>= 1
    return acc


def varint(buf: bytes, pos: int) -> tuple[int, int]:
    result = shift = 0
    while True:
        byte = buf[pos]
        pos += 1
        result |= (byte & 0x7F) << shift
        if byte < 0x80:
            return result, pos
        shift += 7


def read_dir(raw: bytes) -> list[tuple[int, int, int, int]]:
    """Verzeichnis -> [(Kachel-ID, Offset, Laenge, Lauflaenge)]; Lauflaenge 0 = Eintrag verweist auf ein Unterverzeichnis."""
    n, pos = varint(raw, 0)
    ids, runs, lens, offs = [], [], [], []
    last = 0
    for _ in range(n):
        d, pos = varint(raw, pos)
        last += d
        ids.append(last)
    for _ in range(n):
        v, pos = varint(raw, pos)
        runs.append(v)
    for _ in range(n):
        v, pos = varint(raw, pos)
        lens.append(v)
    for i in range(n):
        v, pos = varint(raw, pos)
        offs.append(offs[i - 1] + lens[i - 1] if v == 0 and i else v - 1)
    return list(zip(ids, offs, lens, runs))


class PMTiles:
    def __init__(self, path: Path):
        self.path, self._lock = path, threading.Lock()
        with open(path, "rb") as f:
            head = f.read(127)
        if head[:7] != b"PMTiles" or head[7] != 3:
            raise ValueError("kein PMTiles v3")
        (self.root_off, self.root_len, _, _, self.leaf_off, _, self.data_off, _, *_rest) = struct.unpack("<11Q", head[8:96])
        self.internal_gzip, self.tile_gzip = head[97] == 2, head[98] == 2
        self.max_zoom = head[101]

    def _read(self, offset: int, length: int) -> bytes:
        with self._lock, open(self.path, "rb") as f:
            f.seek(offset)
            return f.read(length)

    def _dir(self, offset: int, length: int) -> list[tuple[int, int, int, int]]:
        raw = self._read(offset, length)
        return read_dir(gzip.decompress(raw) if self.internal_gzip else raw)

    def tile(self, z: int, x: int, y: int) -> bytes | None:
        want = tile_id(z, x, y)
        offset, length = self.root_off, self.root_len
        for _ in range(4):
            entries, lo, hi = self._dir(offset, length), 0, 0
            hi = len(entries) - 1
            found = None
            while lo <= hi:  # letzter Eintrag mit Kennung <= want
                mid = (lo + hi) // 2
                if entries[mid][0] <= want:
                    found, lo = entries[mid], mid + 1
                else:
                    hi = mid - 1
            if found is None:
                return None
            eid, off, ln, run = found
            if run == 0:
                offset, length = self.leaf_off + off, ln
                continue
            if want - eid >= run:
                return None
            raw = self._read(self.data_off + off, ln)
            return gzip.decompress(raw) if self.tile_gzip else raw
        return None


def _fields(buf: bytes):
    """Protobuf-Nachricht -> (Feldnummer, Wert); Wert ist int (Typ 0) oder bytes (Typ 2)."""
    pos = 0
    while pos < len(buf):
        key, pos = varint(buf, pos)
        kind = key & 7
        if kind == 0:
            value, pos = varint(buf, pos)
        elif kind == 2:
            n, pos = varint(buf, pos)
            value, pos = buf[pos : pos + n], pos + n
        elif kind == 1:
            value, pos = buf[pos : pos + 8], pos + 8
        elif kind == 5:
            value, pos = buf[pos : pos + 4], pos + 4
        else:
            raise ValueError("Protobuf-Typ")
        yield key >> 3, value


def _packed(buf: bytes) -> list[int]:
    out, pos = [], 0
    while pos < len(buf):
        v, pos = varint(buf, pos)
        out.append(v)
    return out


def _value(buf: bytes):
    for field, v in _fields(buf):
        if field == 1:
            return v.decode("utf-8", "replace")
        if field in (4, 5):
            return v
        if field == 6:
            return (v >> 1) ^ -(v & 1)
    return None


def decode_tile(buf: bytes) -> dict[str, tuple[int, list[dict]]]:
    """MVT -> {Ebene: (Ausdehnung, [{type, tags, geom}])}; geom = Liste von Punktlisten (Linien bzw. Ringe)."""
    layers = {}
    for field, raw in _fields(buf):
        if field != 3:
            continue
        name, extent, keys, values, feats = "", 4096, [], [], []
        for f, v in _fields(raw):
            if f == 1:
                name = v.decode()
            elif f == 2:
                feats.append(v)
            elif f == 3:
                keys.append(v.decode())
            elif f == 4:
                values.append(_value(v))
            elif f == 5:
                extent = v
        out = []
        for raw_feature in feats:
            kind, tags, geometry = 0, [], []
            for f, v in _fields(raw_feature):
                if f == 2:
                    tags = _packed(v)
                elif f == 3:
                    kind = v
                elif f == 4:
                    geometry = _packed(v)
            props = {keys[tags[i]]: values[tags[i + 1]] for i in range(0, len(tags) - 1, 2)}
            out.append({"type": kind, "tags": props, "geom": _geometry(geometry)})
        layers[name] = (extent, out)
    return layers


def _geometry(commands: list[int]) -> list[list[tuple[int, int]]]:
    parts, current, x, y, i = [], [], 0, 0, 0
    while i < len(commands):
        cmd, count = commands[i] & 7, commands[i] >> 3
        i += 1
        if cmd == 7:  # ClosePath
            if current:
                current.append(current[0])
            continue
        for _ in range(count):
            dx, dy = commands[i], commands[i + 1]
            i += 2
            x += (dx >> 1) ^ -(dx & 1)
            y += (dy >> 1) ^ -(dy & 1)
            if cmd == 1:  # MoveTo beginnt ein neues Stueck
                if current:
                    parts.append(current)
                current = []
            current.append((x, y))
    if current:
        parts.append(current)
    return parts


def _area(ring: list[tuple[int, int]]) -> float:
    return sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(ring, ring[1:] + ring[:1]))


class RasterTiles:
    def __init__(self, pmtiles: Path, rail_json, places: Path | None = None):
        """`rail_json()` liefert (Version, Kennung, GeoJSON-Bytes, ...) wie VehicleFeed.rail_json; `places`: places.json mit Ortsnamen."""
        self.source, self._rail_json, self._places_path = PMTiles(pmtiles), rail_json, places
        self._places: list | None = None
        self._rail: tuple[str, list[list[tuple[float, float]]]] | None = None
        self._render = lru_cache(maxsize=512)(self._render_uncached)
        self._gate = threading.BoundedSemaphore(2)  # hoechstens zwei Kacheln gleichzeitig rechnen, der Rest wartet

    def _rail_lines(self) -> tuple[str, list[list[tuple[float, float]]]]:
        etag = self._rail_json()[1]
        if self._rail is None or self._rail[0] != etag:
            lines = []
            for feature in json.loads(self._rail_json()[2]).get("features", []):
                geometry = feature.get("geometry") or {}
                parts = geometry.get("coordinates") or []
                for part in [parts] if geometry.get("type") == "LineString" else parts:
                    lines.append([(lon, lat) for lon, lat, *_ in part])
            self._rail = (etag, lines)
        return self._rail

    def png(self, z: int, x: int, y: int) -> bytes | None:
        if not (0 <= z <= 19 and 0 <= x < 1 << z and 0 <= y < 1 << z):
            return None
        with self._gate:
            return self._render(z, x, y, self._rail_lines()[0])

    def _render_uncached(self, z: int, x: int, y: int, _rail_etag: str) -> bytes | None:
        src_z = min(z, self.source.max_zoom)
        d = z - src_z
        raw = self.source.tile(src_z, x >> d, y >> d)
        if raw is None:
            return None
        layers = decode_tile(raw)
        scale, ox, oy = CANVAS * (1 << d), (x & ((1 << d) - 1)), (y & ((1 << d) - 1))

        def px(extent: int, pt: tuple[int, int]) -> tuple[float, float]:
            return pt[0] * scale / extent - ox * CANVAS, pt[1] * scale / extent - oy * CANVAS

        image = Image.new("RGB", (CANVAS, CANVAS), COLORS["bg"])
        draw = ImageDraw.Draw(image)

        def fill(layer: str, colour_of):
            """Flaechen einer Ebene je Farbe in eine Maske zeichnen (Ringe mit negativer Flaeche sind Loecher), dann einfaerben."""
            extent, feats = layers.get(layer, (4096, []))
            masks: dict[str, Image.Image] = {}
            for feat in feats:
                colour = colour_of(feat["tags"])
                if feat["type"] != 3 or not colour:
                    continue
                mask = masks.setdefault(colour, Image.new("L", (CANVAS, CANVAS), 0))
                md = ImageDraw.Draw(mask)
                for ring in feat["geom"]:
                    if len(ring) >= 4:
                        md.polygon([px(extent, p) for p in ring], fill=0 if _area(ring) < 0 else 255)
            for colour, mask in masks.items():
                image.paste(colour, (0, 0), mask)

        def lines(layer: str, colour_of, width: float):
            extent, feats = layers.get(layer, (4096, []))
            for feat in feats:
                colour = colour_of(feat["tags"])
                if feat["type"] == 2 and colour:
                    for part in feat["geom"]:
                        if len(part) >= 2:
                            draw.line([px(extent, p) for p in part], fill=colour, width=max(1, round(width)), joint="curve")

        fill("landuse", lambda t: COLORS["green"] if t.get("class") in GREEN else COLORS["ind"] if t.get("class") in INDUSTRIAL else COLORS["land"])
        fill("water", lambda t: COLORS["water"])
        lines("waterway", lambda t: COLORS["water"], stops(z, [(8, 0.8), (14, 4)]))
        fill("building", lambda t: COLORS["bld"])
        lines("road", lambda t: None if t.get("class") in NOT_ROAD else COLORS["road"], stops(z, [(8, 0.5), (12, 1.2), (16, 4)]))
        self._draw_rail(draw, z, x, y, stops(z, [(7, 1.2), (12, 2.4), (16, 5)]))
        self._draw_places(draw, z, x, y)
        out = image.resize((256, 256), Image.LANCZOS)
        buf = BytesIO()
        out.save(buf, "PNG", optimize=False)
        return buf.getvalue()

    def _draw_rail(self, draw: ImageDraw.ImageDraw, z: int, x: int, y: int, width: float) -> None:
        n = 1 << z
        west, east = x / n * 360 - 180, (x + 1) / n * 360 - 180

        def lat_of(t: float) -> float:
            return math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * t / n))))

        north, south = lat_of(y), lat_of(y + 1)
        for line in self._rail_lines()[1]:
            lons, lats = [p[0] for p in line], [p[1] for p in line]
            if max(lons) < west or min(lons) > east or max(lats) < south or min(lats) > north:
                continue
            pts = []
            for lon, lat in line:
                mx = ((lon + 180) / 360 * n - x) * CANVAS
                my = ((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n - y) * CANVAS
                pts.append((mx, my))
            draw.line(pts, fill=COLORS["rail"], width=max(1, round(width)), joint="curve")

    def _place_list(self) -> list:
        if self._places is None:
            try:
                raw = json.loads(self._places_path.read_text()) if self._places_path else []
            except (OSError, ValueError):
                raw = []
            self._places = sorted((p for p in raw if p[3] in PLACE_RANK), key=lambda p: PLACE_RANK[p[3]])  # grosse Orte zuerst
        return self._places

    def _draw_places(self, draw: ImageDraw.ImageDraw, z: int, x: int, y: int) -> None:
        n, taken = 1 << z, []
        for name, lon, lat, kind in self._place_list():
            if z < PLACE_MINZOOM[kind] + 1:
                continue
            px = ((lon + 180) / 360 * n - x) * CANVAS
            py = ((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n - y) * CANVAS
            if not (-PLACE_PAD <= px <= CANVAS + PLACE_PAD and -PLACE_PAD <= py <= CANVAS + PLACE_PAD):
                continue
            font = _font(PLACE_SIZE[kind], kind in "ctas")
            box = draw.textbbox((px, py), name, font=font, anchor="mm")
            if any(box[0] < t[2] and box[2] > t[0] and box[1] < t[3] and box[3] > t[1] for t in taken):
                continue
            taken.append(box)
            draw.text((px, py), name, font=font, anchor="mm", fill="#5a4b4d", stroke_width=3, stroke_fill=COLORS["bg"])


@lru_cache(maxsize=8)
def _font(size: int, bold: bool) -> ImageFont.FreeTypeFont:
    return ImageFont.truetype(str(FONTS / ("Roboto-Bold.ttf" if bold else "Roboto-Medium.ttf")), size)  # Roboto, Apache-2.0
