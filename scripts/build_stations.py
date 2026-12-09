"""Baut die Bahnhofsmodelle (3D-Ansicht, Umsteigewege) aus OpenStreetMap nach map/seed/stations/<id>.json.

Pro Bahnhof eine Overpass-Abfrage (Bahnsteige, Fusswege, Treppen, Aufzuege, Eingaenge, Raeume, Gebaeudeteile, Gleise); die
Rohdaten werden in map/data/osm-cache/ abgelegt (gitignored), damit ein erneuter Lauf ohne Netz geht (`--offline`).
Aufruf: python3 scripts/build_stations.py [--offline] [id ...]   (ohne id alle Bahnhoefe unten)
"""

import json
import math
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from hvv_gti.planer.stationctx import Context  # noqa: E402
from hvv_gti.planer.stationmap import Station  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / "map" / "data" / "osm-cache"
OUT = ROOT / "map" / "seed" / "stations"
SERVERS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"]
AGENT = "hvv-gti/0.1 (private S-Bahn live map)"

# id, Name, (Sued, West, Nord, Ost): grosse Umsteigebahnhoefe; ALIASES: weitere GTI-Haltestellennamen desselben Komplexes
ALIASES = {"hamburg-hbf": ["Hauptbahnhof Nord", "Hauptbahnhof Süd", "Hauptbahnhof/Mönckebergstraße", "Mönckebergstraße", "Hamburg Hauptbahnhof"]}
STATIONS = [
    ("hamburg-hbf", "Hamburg Hbf", (53.5500, 10.0000, 53.5560, 10.0140)),
    ("berliner-tor", "Berliner Tor", (53.5500, 10.0190, 53.5545, 10.0290)),
    ("jungfernstieg", "Jungfernstieg", (53.5515, 9.9855, 53.5555, 9.9955)),
    ("altona", "Altona", (53.5490, 9.9290, 53.5545, 9.9400)),
    ("barmbek", "Barmbek", (53.5845, 10.0395, 53.5895, 10.0490)),
    ("landungsbruecken", "Landungsbrücken", (53.5430, 9.9650, 53.5480, 9.9760)),
    ("ohlsdorf", "Ohlsdorf", (53.6150, 10.0120, 53.6215, 10.0260)),
    ("dammtor", "Dammtor", (53.5585, 9.9850, 53.5630, 9.9930)),
]

QUERY = """[out:json][timeout:90];
(
  way["railway"="platform"]({b});
  way["public_transport"="platform"]({b});
  way["highway"~"^(footway|steps|corridor|elevator|pedestrian|path)$"]({b});
  way["indoor"]({b});
  way["conveying"]({b});
  way["building:part"]({b});
  way["railway"~"^(subway|rail|light_rail)$"]({b});
  node["railway"="subway_entrance"]({b});
  node["public_transport"="entrance"]({b});
  node["highway"="elevator"]({b});
);
out body geom;"""


CONTEXT_QUERY = """[out:json][timeout:120];
(
  way["highway"]({b});
  way["building"]({b});
  way["building:part"]({b});
  node["natural"="tree"]({b});
  way["natural"~"^(tree_row|wood|water|scrub|grassland)$"]({b});
  way["leisure"~"^(park|garden|playground|common|pitch)$"]({b});
  way["landuse"~"^(grass|forest|recreation_ground|village_green|meadow|basin)$"]({b});
  way["waterway"="riverbank"]({b});
  node["name"]["amenity"]({b});
  node["name"]["shop"]({b});
  node["name"]["tourism"]({b});
  node["name"]["historic"]({b});
  node["highway"="bus_stop"]({b});
  node["highway"~"^(street_lamp|traffic_signals|crossing)$"]({b});
  node["amenity"="bench"]({b});
  way["name"]["amenity"~"^(theatre|cinema|museum|arts_centre|library|hospital|townhall)$"]({b});
  way["name"]["tourism"]({b});
  way["name"]["historic"]({b});
);
out body geom;"""


# Bahnnetz rund um den Bahnhof (Tunnel und offene Strecke): zeigt, wo die Gleise ausserhalb des Bahnhofsausschnitts unter der Erde weiterlaufen
RAILNET_QUERY = """[out:json][timeout:120];
way["railway"~"^(subway|rail|light_rail)$"]({b});
out body geom;"""
NET_PAD = (0.004, 0.0075)  # Grad Sued/Nord und West/Ost um den Ausschnitt (ca. 450 m)


def railnet(elements: list[dict], center: tuple[float, float]) -> list[dict]:
    """Linienzuege des Bahnnetzes: {g: [[lon, lat]...], t: 1 im Tunnel, b: 1 auf Bruecke, l: layer, r: Art}; Dienstgleise weg, Punkte auf ca. 2 m ausgeduennt."""
    out = []
    kx = 111320 * math.cos(math.radians(center[1]))
    for el in elements:
        tags = el.get("tags", {})
        if el.get("type") != "way" or tags.get("service") in ("yard", "siding", "crossover", "spur") or not el.get("geometry"):
            continue
        pts, last = [], None
        for p in el["geometry"]:
            if last is None or math.hypot((p["lon"] - last[0]) * kx, (p["lat"] - last[1]) * 110574) >= 2.0:
                pts.append([round(p["lon"], 6), round(p["lat"], 6)])
                last = (p["lon"], p["lat"])
        if len(pts) < 2:
            continue
        try:
            layer = float(tags.get("layer", "0"))
        except ValueError:
            layer = 0.0
        tunnel = tags.get("tunnel") in ("yes", "culvert", "building_passage")
        bridge = tags.get("bridge") not in (None, "no", "covered")
        out.append({"g": pts, "r": tags.get("railway"), "l": layer if layer or not tunnel else -1.0, **({"t": 1} if tunnel else {}), **({"b": 1} if bridge else {})})
    return out


def fetch(sid: str, bbox: tuple, offline: bool, query: str = QUERY, suffix: str = "") -> list[dict]:
    cache = CACHE / f"{sid}{suffix}.json"
    if cache.exists():
        return json.loads(cache.read_text())["elements"]
    if offline:
        raise SystemExit(f"{sid}: kein Cache (--offline)")
    data = urllib.parse.urlencode({"data": query.format(b=",".join(str(x) for x in bbox))}).encode()
    for attempt in range(6):
        server = SERVERS[attempt % len(SERVERS)]
        try:
            req = urllib.request.Request(server, data=data, headers={"User-Agent": AGENT})
            with urllib.request.urlopen(req, timeout=120) as resp:
                raw = json.loads(resp.read())
            CACHE.mkdir(parents=True, exist_ok=True)
            cache.write_text(json.dumps(raw))
            time.sleep(3)  # hoeflich zum oeffentlichen Server
            return raw["elements"]
        except Exception as exc:
            wait = 5 * 2**attempt
            print(f"  {server}: {exc}; neuer Versuch in {wait} s", file=sys.stderr)
            time.sleep(wait)
    raise SystemExit("Overpass nicht erreichbar")


def _entry(sid: str, name: str, model: dict) -> dict:
    """Eintrag in index.json: Auswahl der 3D-Seite und Zuordnung der GTI-Gleise (hvv_gti/planer/stationmatch.py)."""
    return {"id": sid, "name": name, "names": ALIASES.get(sid, []), "center": model["center"], "levels": model["levels"],
            "platforms": [{k: p[k] for k in ("id", "label", "mode", "level")} for p in model["platforms"]]}


def main() -> None:
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    offline = "--offline" in sys.argv
    OUT.mkdir(parents=True, exist_ok=True)
    index = []
    for sid, name, (s, w, n, e) in STATIONS:
        if args and sid not in args:
            continue
        elements = fetch(sid, (s, w, n, e), offline)
        station = Station(sid, name, ((w + e) / 2, (s + n) / 2), elements, bounds=(s, w, n, e))
        model = station.model()
        (OUT / f"{sid}.json").write_text(json.dumps(model, separators=(",", ":"), ensure_ascii=False))
        if "--no-context" not in sys.argv:
            context = Context(((w + e) / 2, (s + n) / 2), fetch(sid, (s, w, n, e), offline, CONTEXT_QUERY, "-ctx"), (s, w, n, e)).model()
            (OUT / f"{sid}.ctx.json").write_text(json.dumps(context, separators=(",", ":"), ensure_ascii=False))
            print(f"  Umgebung: {len(context['roads'])} Strassen, {len(context['buildings'])} Gebaeude, {len(context['trees'])} Baeume, "
                  f"{len(context['green'])} Gruen, {len(context['water'])} Wasser, {len(context['pois'])} Orte, {len(context['labels'])} Strassennamen")
        if "--no-context" not in sys.argv:
            wide = (s - NET_PAD[0], w - NET_PAD[1], n + NET_PAD[0], e + NET_PAD[1])
            net = railnet(fetch(sid, wide, offline, RAILNET_QUERY, "-net"), ((w + e) / 2, (s + n) / 2))
            context["rails"] = net
            (OUT / f"{sid}.ctx.json").write_text(json.dumps(context, separators=(",", ":"), ensure_ascii=False))
            print(f"  Bahnnetz: {len(net)} Linienzuege, davon {sum(1 for r in net if r.get('t'))} im Tunnel; Moebel: "
                  f"{len(context['lamps'])} Laternen, {len(context['benches'])} Baenke, {len(context['signals'])} Ampeln, {len(context['crossings'])} Uebergaenge")
        size = (OUT / f"{sid}.json").stat().st_size // 1024
        index.append(_entry(sid, name, model))
        print(f"{name}: {len(model['platforms'])} Bahnsteige, Ebenen {model['levels']}, {len(model['features']['features'])} Objekte, "
              f"{len(model['entrances'])} Eingaenge, Wege {model['stats']}, {size} KB")
    # Index aus allen vorhandenen Bahnhofsdateien (auch wenn nur einzelne neu gebaut wurden)
    known = {i["id"]: i for i in index}
    for sid, name, _ in STATIONS:
        f = OUT / f"{sid}.json"
        if sid not in known and f.exists():
            m = json.loads(f.read_text())
            known[sid] = _entry(sid, name, m)
    # Nur Bahnhoefe mit mindestens zwei Bahnsteigen: ohne sie gibt es keinen Umstieg zu zeigen (Barmbek, Ohlsdorf: OSM hat keine verwertbaren Bahnsteige)
    ordered = [known[sid] for sid, _, _ in STATIONS if sid in known and len(known[sid]["platforms"]) >= 2]
    (OUT / "index.json").write_text(json.dumps(ordered, separators=(",", ":"), ensure_ascii=False))


if __name__ == "__main__":
    main()
