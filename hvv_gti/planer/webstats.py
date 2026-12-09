"""Nutzungsstatistik des Routenplaners fuer das Admin-Dashboard (Grafana unter /admin/). Anonym: nur Zaehler.

Gespeichert werden Seitenaufrufe und Suchen je Stunde, die GTI-Aufrufe des Planers je Sekunde und Endpunkt (Limit 0,8/s) sowie je Tag
die Strecke (Einstieg der ersten bis Ausstieg der letzten Fahrt der besten Verbindung), ihre Haltestellen (Start, Ziel, Umstiege) und
die Linien ihrer Fahrten und die Rasterzellen (ca. 200 m), durch die sie fuehren (Heatmap der Routen; Fusswege nicht, sie enden an Adressen). Keine IP,
keine Kennung, keine Adressen oder Standorte: die Zaehler lassen sich keiner Person zuordnen. Nach RETENTION_DAYS werden sie
geloescht, die Sekundenwerte der GTI-Aufrufe nach GTI_RETENTION_DAYS.
"""

import datetime as dt
import logging
import threading
from collections import Counter
from zoneinfo import ZoneInfo

log = logging.getLogger("hvv_gti.webstats")

TZ = ZoneInfo("Europe/Berlin")
RETENTION_DAYS = 365
GTI_RETENTION_DAYS = 90  # Sekundenwerte: bis zu 0,8 Zeilen/s, nur fuer den Betrieb
CELL = (0.003, 0.002)  # Rasterzelle der Routen-Heatmap in Grad Laenge/Breite, in Hamburg rund 200 x 220 m
FLUSH_S = 60

UPSERTS = {
    "views": "insert into web_views (time, page, n) values (%s, %s, %s) on conflict (time, page) do update set n = web_views.n + excluded.n",
    "gti": "insert into web_gti (time, endpoint, status, n, latency_ms) values (%s, %s, %s, %s, %s) "
           "on conflict (time, endpoint, status) do update set n = web_gti.n + excluded.n, latency_ms = web_gti.latency_ms + excluded.latency_ms",
    "routes": "insert into web_routes (day, from_id, to_id, from_name, to_name, n) values (%s, %s, %s, %s, %s, %s) "
              "on conflict (day, from_id, to_id) do update set n = web_routes.n + excluded.n, from_name = excluded.from_name, to_name = excluded.to_name",
    "stops": "insert into web_stops (day, stop_id, role, name, x, y, n) values (%s, %s, %s, %s, %s, %s, %s) "
             "on conflict (day, stop_id, role) do update set n = web_stops.n + excluded.n, name = excluded.name, x = excluded.x, y = excluded.y",
    "lines": "insert into web_lines (day, line, mode, n) values (%s, %s, %s, %s) on conflict (day, line) do update set n = web_lines.n + excluded.n, mode = excluded.mode",
    "cells": "insert into web_cells (day, gx, gy, n) values (%s, %s, %s, %s) on conflict (day, gx, gy) do update set n = web_cells.n + excluded.n",
}
RETENTION = [f"delete from {t} where {c} < now() - interval '{days} days'" for t, c, days in
             (("web_views", "time", RETENTION_DAYS), ("web_gti", "time", GTI_RETENTION_DAYS), ("web_routes", "day", RETENTION_DAYS),
              ("web_stops", "day", RETENTION_DAYS), ("web_cells", "day", RETENTION_DAYS), ("web_lines", "day", RETENTION_DAYS))]


def _hour(now: dt.datetime | None = None) -> dt.datetime:
    return (now or dt.datetime.now(TZ)).replace(minute=0, second=0, microsecond=0)


def cells(shape: list[float]) -> set[tuple[int, int]]:
    """Rasterzellen, durch die ein Verlauf [x, y, x, y, ...] fuehrt; lange Abschnitte werden in halben Zellen abgetastet."""
    pts = list(zip(shape[0::2], shape[1::2]))
    out = {(round(x / CELL[0]), round(y / CELL[1])) for x, y in pts[:1]}
    for (x0, y0), (x1, y1) in zip(pts, pts[1:]):
        steps = max(1, int(2 * max(abs(x1 - x0) / CELL[0], abs(y1 - y0) / CELL[1])))
        for k in range(1, steps + 1):
            t = k / steps
            out.add((round((x0 + (x1 - x0) * t) / CELL[0]), round((y0 + (y1 - y0) * t) / CELL[1])))
    return out


class WebStats:
    def __init__(self, dsn: str, client=None):
        self.dsn, self.client = dsn, client  # client: GtiClient, dessen Aufrufprotokoll hier geleert und gezaehlt wird
        self._lock = threading.Lock()
        self._views: Counter = Counter()
        self._routes: Counter = Counter()
        self._stops: dict[tuple, list] = {}  # (Tag, ID, Rolle) -> [n, Name, x, y]
        self._gti: dict[tuple, list] = {}  # (Sekunde, Endpunkt, Status) -> [n, Latenzsumme ms]
        self._cells: Counter = Counter()  # (Tag, gx, gy) -> Suchen, deren Fahrten durch die Zelle fuehren
        self._lines: Counter = Counter()  # (Tag, Linie, Modus) -> Suchen, deren beste Verbindung die Linie nutzt

    def view(self, page: str) -> None:
        with self._lock:
            self._views[(_hour(), page)] += 1

    def route(self, result: dict) -> None:
        """Eine Routensuche: Strecke und Haltestellen der besten Verbindung zaehlen (Haltestellen statt der gesuchten Adressen)."""
        routes = result.get("routes") or []
        rides = [leg for leg in (routes[0].get("legs") or []) if leg.get("line")] if routes else []
        if not rides:
            return
        a, b = rides[0].get("from") or {}, rides[-1].get("to") or {}
        if not a.get("id") or not b.get("id"):
            return
        day = dt.datetime.now(TZ).date()
        changes = [r.get("from") or {} for r in rides[1:] if not (r.get("transfer") or {}).get("stay")]  # Zug faehrt weiter: kein Umstieg
        grid = set().union(*(cells(r.get("shape") or []) for r in rides))  # je Suche jede Zelle einmal
        with self._lock:
            self._routes[(day, a["id"], b["id"], a.get("name") or "", b.get("name") or "")] += 1
            for role, stop in [("start", a), ("ziel", b)] + [("umstieg", s) for s in changes if s.get("id")]:
                self._add_stop((day, stop["id"], role), 1, stop.get("name") or "", stop.get("x"), stop.get("y"))
            self._cells.update((day, gx, gy) for gx, gy in grid)
            self._lines.update({(day, r["line"], r.get("mode") or "") for r in rides})  # je Suche jede Linie einmal

    def _add_stop(self, key, n, name, x, y) -> None:
        old = self._stops.get(key)
        self._stops[key] = [n + (old[0] if old else 0), name, x, y]

    def _take(self):
        calls = self.client.take_calls() if self.client else []
        with self._lock:
            for c in calls:
                agg = self._gti.setdefault((dt.datetime.fromtimestamp(c.started_ns // 1_000_000_000, TZ), c.endpoint, c.status), [0, 0])
                agg[0] += 1
                agg[1] += round(c.latency_s * 1000)
            taken = (self._views, self._routes, self._stops, self._gti, self._cells, self._lines)
            self._views, self._routes, self._stops, self._gti, self._cells, self._lines = Counter(), Counter(), {}, {}, Counter(), Counter()
        return taken

    def _put_back(self, views, routes, stops, gti, grid, lines) -> None:
        with self._lock:
            self._views.update(views)
            self._routes.update(routes)
            self._cells.update(grid)
            self._lines.update(lines)
            for key, (n, name, x, y) in stops.items():
                self._add_stop(key, n, name, x, y)
            for key, (n, ms) in gti.items():
                agg = self._gti.setdefault(key, [0, 0])
                agg[0] += n
                agg[1] += ms

    def flush(self) -> None:
        views, routes, stops, gti, grid, lines = self._take()
        if not (views or routes or stops or gti or grid or lines):
            return
        import psycopg

        try:
            with psycopg.connect(self.dsn, connect_timeout=10) as conn, conn.cursor() as cur:
                cur.executemany(UPSERTS["views"], [(*k, n) for k, n in views.items()])
                cur.executemany(UPSERTS["gti"], [(*k, n, ms) for k, (n, ms) in gti.items()])
                cur.executemany(UPSERTS["routes"], [(*k, n) for k, n in routes.items()])
                cur.executemany(UPSERTS["stops"], [(*k, name, x, y, n) for k, (n, name, x, y) in stops.items()])
                cur.executemany(UPSERTS["cells"], [(*k, n) for k, n in grid.items()])
                cur.executemany(UPSERTS["lines"], [(*k, n) for k, n in lines.items()])
                for stmt in RETENTION:
                    cur.execute(stmt)
        except (psycopg.Error, OSError) as exc:  # Datenbank kurz weg: Zaehler behalten und beim naechsten Mal schreiben
            log.warning("Nutzungsstatistik nicht geschrieben: %s", exc)
            self._put_back(views, routes, stops, gti, grid, lines)

    def start(self, stop: threading.Event) -> None:
        def loop():
            while not stop.wait(FLUSH_S):
                self.flush()
            self.flush()

        threading.Thread(target=loop, name="webstats", daemon=True).start()
