import unittest
from types import SimpleNamespace

try:
    import psycopg
except ImportError:
    psycopg = None

from hvv_gti.planer.webstats import WebStats

ALTONA = {"name": "Altona", "id": "Master:80953", "x": 9.93, "y": 53.55}
HBF = {"name": "Hamburg Hbf", "id": "Master:9910950", "x": 10.0, "y": 53.55}
BERLINER_TOR = {"name": "Berliner Tor", "id": "Master:10951", "x": 10.02, "y": 53.56}
HOME = {"name": "Leuschnerstraße 12", "type": "ADDRESS", "x": 10.2, "y": 53.49}  # Adresse ohne Haltestellen-ID


def result(*legs):
    return {"routes": [{"legs": list(legs)}, {"legs": [{"from": HOME, "to": HOME, "line": "X"}]}]}


class WebStatsTests(unittest.TestCase):
    def test_route_counts_stops_of_best_connection_and_no_address(self):
        stats = WebStats("")
        stats.route(result(
            {"from": HOME, "to": ALTONA},  # Fussweg von der Adresse
            {"from": ALTONA, "to": HBF, "line": "S1", "shape": [9.93, 53.55, 10.0, 53.55]},
            {"from": HBF, "to": BERLINER_TOR, "line": "U3"},
            {"from": BERLINER_TOR, "to": HOME},
        ))
        stats.route(result({"from": ALTONA, "to": BERLINER_TOR, "line": "S1"}, {"from": BERLINER_TOR, "to": BERLINER_TOR, "line": "S1", "transfer": {"stay": True}}))
        routes = {(k[1], k[2]): n for k, n in stats._routes.items()}
        self.assertEqual(routes, {("Master:80953", "Master:10951"): 2})
        stops = {(k[1], k[2]): v[0] for k, v in stats._stops.items()}
        self.assertEqual(stops, {("Master:80953", "start"): 2, ("Master:10951", "ziel"): 2, ("Master:9910950", "umstieg"): 1})
        self.assertNotIn("Leuschnerstraße", repr((stats._routes, stats._stops)))
        grid = {(gx, gy) for _, gx, gy in stats._cells}
        self.assertEqual({gx for gx, _ in grid}, set(range(round(9.93 / 0.003), round(10.0 / 0.003) + 1)))  # 5 km in 0,003-Grad-Zellen, ohne Luecke
        self.assertEqual({gy for _, gy in grid}, {round(53.55 / 0.002)})
        self.assertEqual(max(stats._cells.values()), 1)  # je Suche jede Zelle einmal
        self.assertEqual({(k[1], k[2]): n for k, n in stats._lines.items()}, {("S1", ""): 2, ("U3", ""): 1})  # S1 zweimal gesucht, je Suche einmal gezaehlt

    def test_route_without_ride_counts_nothing(self):
        stats = WebStats("")
        stats.route({"routes": []})
        stats.route(result({"from": HOME, "to": ALTONA}))
        self.assertFalse(stats._routes or stats._stops)

    @unittest.skipUnless(psycopg, "psycopg fehlt")
    def test_failed_flush_keeps_counts_and_gti_calls_are_aggregated(self):
        calls = [SimpleNamespace(endpoint="getRoute", status="OK", started_ns=1_795_000_000_000_000_000, latency_s=s) for s in (1.0, 0.5)]
        stats = WebStats("postgresql://nobody@127.0.0.1:1/none", SimpleNamespace(take_calls=lambda: calls))
        stats.view("start")
        stats.view("start")
        stats.flush()  # Datenbank nicht erreichbar
        self.assertEqual(list(stats._views.values()), [2])
        self.assertEqual(list(stats._gti.values()), [[2, 1500]])


if __name__ == "__main__":
    unittest.main()
