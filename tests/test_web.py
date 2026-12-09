import gzip
import json
import re
import tempfile
import time
import unittest
from pathlib import Path

from hvv_gti.planer import icons, web


class FakeClient:
    def __init__(self, response):
        self.response = response
        self.calls = 0

    def get_vehicle_map(self, *args, **kwargs):
        self.calls += 1
        return self.response


def journey(line="S1", start=2_000_000_000, vehicle_type="S_BAHN", journey_id="j1"):
    return {
        "journeyID": journey_id,
        "line": {"name": line, "direction": "Wedel"},
        "vehicleType": vehicle_type,
        "realtime": True,
        "segments": [
            {
                "startStopPointKey": "A:1", "endStopPointKey": "B:1", "startStationKey": "SA", "endStationKey": "SB",
                "startStationName": "Alpha", "endStationName": "Beta", "startDateTime": start, "endDateTime": start + 60,
                "realtimeDelay": 1, "isLast": False, "track": {"track": [10.0, 53.5, 10.1, 53.6]},
            }
        ],
    }


class QuietServerTest(unittest.TestCase):
    def _errors(self, exc):
        import contextlib
        import io

        server = web.QuietServer(("127.0.0.1", 0), web.Handler)
        self.addCleanup(server.server_close)
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            try:
                raise exc
            except Exception:
                server.handle_error(None, ("127.0.0.1", 1))
        return err.getvalue()

    def test_client_aborts_are_silent_but_real_errors_are_reported(self):
        for exc in (ConnectionResetError("reset"), BrokenPipeError("pipe"), ConnectionAbortedError("abort"), TimeoutError("slow")):
            self.assertEqual(self._errors(exc), "")
        self.assertIn("ValueError", self._errors(ValueError("kaputt")))


class RateLimitTest(unittest.TestCase):
    def test_limits_per_key_within_the_window_and_recovers(self):
        limiter = web.RateLimiter(3, window_s=60)
        self.assertEqual([limiter.allow("a", now=t) for t in (0, 1, 2, 3)], [True, True, True, False])
        self.assertTrue(limiter.allow("b", now=3))  # anderer Client unberuehrt
        self.assertTrue(limiter.allow("a", now=61))  # Fenster vorbei
        self.assertTrue(web.RateLimiter(0).allow("x"))  # 0 = aus

    def test_client_ip_trusts_forwarded_for_only_behind_a_private_proxy(self):
        self.assertEqual(web.client_ip("10.99.0.1", "203.0.113.7, 10.99.0.1"), "203.0.113.7")
        self.assertEqual(web.client_ip("127.0.0.1", None), "127.0.0.1")
        self.assertEqual(web.client_ip("198.51.100.9", "203.0.113.7"), "198.51.100.9")  # oeffentlicher Peer: Header nicht glaubwuerdig
        self.assertEqual(web.client_ip("10.0.0.1", "kein-ip"), "10.0.0.1")
        # Cloudflare/Traefik haengen die echte Adresse hinten an: ein erfundener erster Eintrag zaehlt nicht
        self.assertEqual(web.client_ip("127.0.0.1", "6.6.6.6, 203.0.113.7"), "203.0.113.7")
        self.assertEqual(web.client_ip("127.0.0.1", "6.6.6.6, 203.0.113.7, 10.0.0.2"), "203.0.113.7")
        self.assertEqual(web.client_ip("127.0.0.1", "10.0.0.5, 192.168.1.4"), "127.0.0.1")  # nur Proxy-Adressen: Peer
        self.assertEqual(web.client_ip("127.0.0.1", "6.6.6.6, kaputt"), "127.0.0.1")


class IconIndexTest(unittest.TestCase):
    def test_train_beats_bus_and_missing_keys_are_skipped(self):
        lines = [
            {"name": "S1", "id": "bus", "type": {"simpleType": "BUS"}},
            {"name": "S1", "id": "train", "type": {"simpleType": "TRAIN"}},
            {"name": "U1", "id": None},
            {"name": "X", "id": "gone", "exists": False},
        ]
        self.assertEqual(icons.build_index(lines), {"S1": "train"})

    def test_unsafe_names_are_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = icons.IconStore(tmp)
            for name in ("../x", "a/b", "", "S1;rm"):
                self.assertIsNone(store.get(name))
            self.assertIsNone(store.get("S1", "exe"))


def two_stop_journey(journey_id, now, delay=0, line="S1", first=True):
    """Fahrt A -> B -> C; die Zeiten enthalten die Verspaetung, die Planzeit bleibt gleich."""
    def seg(a, b, start, end, **extra):
        return {
            "startStopPointKey": f"{a}:1", "endStopPointKey": f"{b}:1", "startStationKey": a, "endStationKey": b,
            "startStationName": f"Halt {a}", "endStationName": f"Halt {b}", "startDateTime": start + 60 * delay, "endDateTime": end + 60 * delay,
            "realtimeDelay": delay, "isFirst": False, "isLast": False, "track": {"track": [10.0, 53.5, 10.1, 53.6]}, **extra,
        }

    return {
        "journeyID": journey_id,
        "line": {"name": line, "direction": "Halt C", "origin": "Halt A"},
        "vehicleType": "S_BAHN",
        "realtime": True,
        "segments": [seg("A", "B", now - 10, now + 110, isFirst=first), seg("B", "C", now + 140, now + 260, isLast=True)],
    }


class TripIdsTest(unittest.TestCase):
    def fetch(self, feed, journeys):
        feed.client.response = {"journeys": journeys}
        return feed._fetch(first=False)["journeys"]

    def test_id_survives_a_changed_journey_id_and_a_changed_delay(self):
        now = int(time.time())
        with tempfile.TemporaryDirectory() as tmp:
            feed = web.VehicleFeed(FakeClient({}), Path(tmp))
            first = self.fetch(feed, [two_stop_journey("S1:Fahrt 0", now)])
            # naechster Abruf: GTI nennt dieselbe Fahrt anders und meldet eine Minute Verspaetung
            second = self.fetch(feed, [two_stop_journey("S1:Fahrt 1", now, delay=1)])
        self.assertEqual(len(first), 1)
        self.assertEqual(first[0]["id"], second[0]["id"])

    def test_following_trains_do_not_swap_ids(self):
        now = int(time.time())
        with tempfile.TemporaryDirectory() as tmp:
            feed = web.VehicleFeed(FakeClient({}), Path(tmp))
            ahead, behind = two_stop_journey("x", now), two_stop_journey("y", now + 120)
            ids = {j["s"][0]["a"]: j["id"] for j in self.fetch(feed, [ahead, behind])}
            # die GTI vertauscht die Namen der beiden Fahrten
            again = {j["s"][0]["a"]: j["id"] for j in self.fetch(feed, [two_stop_journey("y", now), two_stop_journey("x", now + 120)])}
        self.assertEqual(ids, again)
        self.assertEqual(len(set(ids.values())), 2)

    def test_duplicate_journeys_are_shown_once(self):
        now = int(time.time())
        with tempfile.TemporaryDirectory() as tmp:
            feed = web.VehicleFeed(FakeClient({}), Path(tmp))
            shown = self.fetch(feed, [two_stop_journey("a", now), two_stop_journey("b", now)])
        self.assertEqual(len(shown), 1)

    def test_same_planned_time_on_another_line_is_another_trip(self):
        now = int(time.time())
        with tempfile.TemporaryDirectory() as tmp:
            feed = web.VehicleFeed(FakeClient({}), Path(tmp))
            shown = self.fetch(feed, [two_stop_journey("a", now, line="S3"), two_stop_journey("b", now, line="S5")])
        self.assertEqual(len(shown), 2)

    def test_course_is_found_again_under_a_new_journey_id(self):
        now = int(time.time())
        with tempfile.TemporaryDirectory() as tmp:
            client = FakeClient({"journeys": [two_stop_journey("narrow", now, delay=2)]})
            feed = web.VehicleFeed(client, Path(tmp))
            uid = feed._fetch(first=False)["journeys"][0]["id"]
            client.response = {"journeys": [two_stop_journey("wide-1", now + 3000), two_stop_journey("wide-2", now, delay=2)]}
            course = feed.course(uid, "S")
        self.assertEqual(course["id"], uid)
        self.assertEqual(
            [(s["n"], s["ad"], s["d"]) for s in course["stops"]],
            [("Halt A", None, 2), ("Halt B", 2, 2), ("Halt C", 2, None)],  # Ursprung nur Abfahrt, Ziel nur Ankunft
        )
        self.assertEqual((course["o"], course["dir"]), ("Halt A", "Halt C"))
        self.assertEqual(course["dep"], (now - 10) // 60 * 60)  # Planabfahrt am Ursprung ohne Verspaetung

    def test_course_of_unknown_trip_is_none(self):
        with tempfile.TemporaryDirectory() as tmp:
            feed = web.VehicleFeed(FakeClient({"journeys": [two_stop_journey("a", int(time.time()))]}), Path(tmp))
            self.assertIsNone(feed.course("t999", "S"))
            self.assertIsNone(feed.course("t1", "Q"))


class BuildCourseTest(unittest.TestCase):
    def test_gap_between_segments_adds_the_missing_stop(self):
        now = 2_000_000_000
        a, b = two_stop_journey("g", now), None
        a["segments"][1]["startStationKey"] = "X"  # zweiter Abschnitt beginnt nicht dort, wo der erste endet
        a["segments"][1]["startStationName"] = "Halt X"
        stops = web.build_course(a)["stops"]
        self.assertEqual([s["n"] for s in stops], ["Halt A", "Halt B", "Halt X", "Halt C"])
        # B: nur Ankunft (der Abschnitt danach fehlt), X: nur Abfahrt
        self.assertEqual([(s["a"] is not None, s["t"] is not None) for s in stops], [(False, True), (True, False), (False, True), (True, False)])

    def test_no_planned_departure_when_the_journey_does_not_start_here(self):
        self.assertIsNone(web.build_course(two_stop_journey("m", 2_000_000_000, first=False))["dep"])


class VehicleFeedTest(unittest.TestCase):
    def test_learn_reads_the_past_and_the_future_window_and_saves(self):
        class Recording(FakeClient):
            def get_vehicle_map(self, *args, **kwargs):
                self.windows = getattr(self, "windows", []) + [args[2:4]]
                return super().get_vehicle_map(*args, **kwargs)

        soon = int(time.time()) + 10
        with tempfile.TemporaryDirectory() as tmp:
            client = Recording({"journeys": [journey("S5", soon)]})
            feed = web.VehicleFeed(client, Path(tmp))
            self.assertEqual(feed.learn(span_s=600), 1)
            (b1, e1), (b2, e2) = client.windows
            self.assertEqual((e1 - b1, e2 - b2, e1 <= b2 + 1), (600, 600, True))  # zurueck und voraus, lueckenlos
            self.assertIn("A:1>B:1", json.loads((Path(tmp) / "tracks.json").read_text())["tracks"])

    def test_signals_fall_back_to_the_seed_file_in_the_repo(self):
        with tempfile.TemporaryDirectory() as tmp:
            feed = web.VehicleFeed(FakeClient({}), Path(tmp))
        self.assertIsNotNone(feed.signals)
        self.assertGreater(len(feed.signals.signals), 1000)

    def _gap_journey(self, line, soon, a="SA", b="SB", sp_a="A:2", sp_b="B:2"):
        seg = journey(line, soon)["segments"][0]
        seg.update({"startStationKey": a, "endStationKey": b, "startStopPointKey": sp_a, "endStopPointKey": sp_b, "track": None})
        return {"journeyID": f"gap-{line}", "line": {"name": line, "direction": "Wedel"}, "vehicleType": "S_BAHN", "realtime": True, "segments": [seg]}

    def test_segment_without_geometry_joins_the_existing_track_between_the_same_stops(self):
        soon = int(time.time()) + 10
        with tempfile.TemporaryDirectory() as tmp:
            feed = web.VehicleFeed(FakeClient({"journeys": [journey("S5", soon)]}), Path(tmp))
            feed._fetch(first=False)  # lernt Gleis A:1>B:1 und die Halte SA, SB
            feed.client = FakeClient({"journeys": [self._gap_journey("S3", soon)]})
            data = feed._fetch(first=False)
        self.assertEqual(sorted(feed.tracks["A:1>B:1"]["l"]), ["S3", "S5"])
        self.assertEqual(data["journeys"][0]["s"][0]["k"], "A:1>B:1")  # der Zug laesst sich dort animieren
        self.assertNotIn("A:2>B:2", feed.tracks)

    def test_segment_without_geometry_and_without_track_gets_a_straight_stand_in_that_real_data_replaces(self):
        soon = int(time.time()) + 10
        with tempfile.TemporaryDirectory() as tmp:
            feed = web.VehicleFeed(FakeClient({"journeys": [journey("S5", soon)]}), Path(tmp))
            feed._fetch(first=False)
            feed.client = FakeClient({"journeys": [self._gap_journey("S3", soon, a="SB", b="SA", sp_a="B:9", sp_b="A:9")]})
            feed._fetch(first=False)
            stand_in = feed.tracks["B:9>A:9"]
            self.assertTrue(stand_in["v"])
            self.assertEqual((stand_in["p"], stand_in["l"]), ([10.1, 53.6, 10.0, 53.5], ["S3"]))
            real = journey("S3", soon)["segments"][0]
            real.update({"startStationKey": "SB", "endStationKey": "SA", "startStopPointKey": "B:9", "endStopPointKey": "A:9", "track": {"track": [10.1, 53.6, 10.05, 53.55, 10.0, 53.5]}})
            feed.client = FakeClient({"journeys": [{"journeyID": "real", "line": {"name": "S3", "direction": "x"}, "vehicleType": "S_BAHN", "realtime": True, "segments": [real]}]})
            feed._fetch(first=False)
        self.assertNotIn("v", feed.tracks["B:9>A:9"])
        self.assertEqual(len(feed.tracks["B:9>A:9"]["p"]), 6)

    def test_xbus_is_on_by_default_with_tracks_and_stops(self):
        self.assertIn("XPRESSBUS", web.VehicleFeed(FakeClient({}), Path("/nonexistent")).vehicle_types)

    def test_xbus_draws_tracks_and_stops(self):
        soon = int(time.time()) + 10
        with tempfile.TemporaryDirectory() as tmp:
            feed = web.VehicleFeed(FakeClient({"journeys": [journey("X22", soon, "XPRESSBUS")]}), Path(tmp), vehicle_types=("XPRESSBUS",))
            data = feed._fetch(first=False)
        self.assertEqual((len(feed.tracks), set(feed.stations)), (1, {"SA", "SB"}))
        self.assertEqual([j["m"] for j in data["journeys"]], ["X"])

    def test_bus_5_is_fetched_separately_with_its_own_area_and_only_its_line(self):
        soon = int(time.time()) + 10

        class ByType:
            def __init__(self):
                self.calls = []

            def get_vehicle_map(self, lower_left, upper_right, begin, end, **kwargs):
                types = kwargs.get("vehicle_types")
                self.calls.append((types, lower_left, upper_right))
                if types == ["METROBUS"]:  # die GTI liefert alle Metrobusse, die Karte behaelt nur die 5
                    return {"journeys": [journey("5", soon, "METROBUS", "b5"), journey("15", soon, "METROBUS", "b15")]}
                return {"journeys": [journey("S1", soon)]}

        with tempfile.TemporaryDirectory() as tmp:
            client = ByType()
            feed = web.VehicleFeed(client, Path(tmp))
            data = feed._fetch(first=False)
        self.assertEqual(sorted((j["l"], j["m"]) for j in data["journeys"]), [("5", "B"), ("S1", "S")])
        main = [c for c in client.calls if c[0] != ["METROBUS"] and c[0] != ["S_BAHN"]]
        self.assertNotIn("METROBUS", main[0][0])  # nicht im grossen Hauptabruf
        bus = [c for c in client.calls if c[0] == ["METROBUS"]]
        self.assertEqual(bus[0][1:], ((web.BUS5.bbox[0], web.BUS5.bbox[1]), (web.BUS5.bbox[2], web.BUS5.bbox[3])))

    def test_bus_can_be_switched_off(self):
        client = FakeClient({"journeys": []})
        with tempfile.TemporaryDirectory() as tmp:
            feed = web.VehicleFeed(client, Path(tmp), bus=None)
            feed._fetch(first=False)
        self.assertEqual(client.calls, 2)

    def test_all_re_and_rb_lines_of_the_regional_trains_are_shown(self):
        soon = int(time.time()) + 10
        trains = [journey("RE4", soon, "R_BAHN"), journey("RE5", soon, "R_BAHN"), journey("RB81", soon, "R_BAHN"), journey("IC", soon, "R_BAHN"), journey("S1", soon)]
        with tempfile.TemporaryDirectory() as tmp:
            feed = web.VehicleFeed(FakeClient({"journeys": trains}), Path(tmp))
            data = feed._fetch(first=False)
        self.assertEqual(sorted(j["l"] for j in data["journeys"]), ["RB81", "RE4", "RE5", "S1"])
        self.assertEqual({j["m"] for j in data["journeys"]}, {"R", "S"})

    def test_fetch_builds_journeys_tracks_and_stations(self):
        with tempfile.TemporaryDirectory() as tmp:
            feed = web.VehicleFeed(FakeClient({"journeys": [journey(start=2_000_000_000)]}), Path(tmp))
            data = feed._fetch(first=True)
            feed._fetch(first=True)
            self.assertEqual(len(feed.tracks), 1)
            self.assertEqual(set(feed.stations), {"SA", "SB"})
            self.assertEqual(feed.tracks["A:1>B:1"]["l"], ["S1"])
            self.assertEqual(data["journeys"], [])  # liegt weit in der Zukunft, ausserhalb des Fensters

    def test_current_segment_is_kept(self):
        import time

        now = int(time.time())
        with tempfile.TemporaryDirectory() as tmp:
            feed = web.VehicleFeed(FakeClient({"journeys": [journey(start=now - 10)]}), Path(tmp))
            data = feed._fetch(first=False)
            j = data["journeys"][0]
            self.assertEqual((j["l"], j["m"], j["s"][0]["k"], j["s"][0]["d"]), ("S1", "S", "A:1>B:1", 1))

    def test_tracks_persist_across_restarts(self):
        with tempfile.TemporaryDirectory() as tmp:
            feed = web.VehicleFeed(FakeClient({"journeys": [journey()]}), Path(tmp))
            feed._fetch(first=True)
            feed._save(force=True)
            again = web.VehicleFeed(FakeClient({}), Path(tmp))
            self.assertEqual(again.tracks, feed.tracks)
            self.assertEqual(json.loads(Path(tmp, "tracks.json").read_text())["stations"]["SA"]["n"], "Alpha")

    def test_vehicles_are_cached_between_refreshes(self):
        with tempfile.TemporaryDirectory() as tmp:
            client = FakeClient({"journeys": []})
            feed = web.VehicleFeed(client, Path(tmp), refresh_s=60)
            feed.vehicles()
            feed.vehicles()
            self.assertEqual(client.calls, 3)  # ein Abruf fuer die Karte, je einer fuer die ergaenzten Abschnitte (S5 Dollern - Stade) und Bus 5


class PlannerOnlyServerTest(unittest.TestCase):
    """Ohne --live-map liefert der Server Routenplaner und Orte, aber keine Fahrzeugdaten und keine Karte."""

    def _serve(self, live):
        import threading
        from urllib.request import urlopen  # noqa: F401  (nur zur Klarheit: der Test nutzt urllib unten)

        from .fakes import FakeGti
        from .test_integration import client_for
        from hvv_gti.planer.planner import Planner, Reliability

        gti = FakeGti(responses={
            "checkName": {"returnCode": "OK", "results": [{"id": "25636", "type": "ADDRESS", "name": "Leuschnerstraße 12", "city": "Hamburg", "combinedName": "Leuschnerstraße 12, Hamburg", "coordinate": {"x": 10.2, "y": 53.49}}]},
            "getRoute": {"returnCode": "OK", "realtimeSchedules": []},
        })
        gti.__enter__()
        self.addCleanup(gti.__exit__, None, None, None)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        client = client_for(gti)
        feed = web.VehicleFeed(FakeClient({"journeys": []}), Path(tmp.name))
        static = Path(tmp.name) / "static"
        static.mkdir()
        self._static_dir = static
        for name in ("index.html", "live.html", "app.js"):
            (static / name).write_text(name)
        app = web.MapApp(feed, icons.IconStore(Path(tmp.name) / "icons", client), static, Path(tmp.name), Planner(client, Reliability(None)), 100, live=live)
        self._app = app
        stop = threading.Event()
        httpd = web.QuietServer(("127.0.0.1", 0), type("H", (web.Handler,), {"app": app}))
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(lambda: (httpd.shutdown(), httpd.server_close()))
        return f"http://127.0.0.1:{httpd.server_address[1]}", gti, feed

    def _get(self, base, path):
        import urllib.error
        import urllib.request

        try:
            with urllib.request.urlopen(base + path, timeout=5) as r:
                return r.status, r.read().decode()
        except urllib.error.HTTPError as exc:
            return exc.code, exc.read().decode()

    def test_live_map_is_off_without_the_flag_but_the_planner_works(self):
        base, gti, feed = self._serve(live=False)
        for path in ("/api/vehicles", "/api/journey?id=t1&m=S", "/api/tracks", "/api/config", "/live.html", "/app.js"):
            self.assertEqual(self._get(base, path)[0], 404, path)
        self.assertEqual(self._get(base, "/")[1], "index.html")
        status, body = self._get(base, "/api/places?q=Leuschner")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["places"][0]["type"], "ADDRESS")
        self.assertEqual([path for path, _, _ in gti.requests if "getVehicleMap" in path], [])

    def test_push_endpoints_are_off_without_setup_and_validate_their_input_when_on(self):
        import time
        import urllib.error
        import urllib.request

        from hvv_gti.planer.push import PushWatch

        base, _, _ = self._serve(live=False)

        def call(path, data=None):
            req = urllib.request.Request(base + path, data=None if data is None else json.dumps(data).encode(), headers={"Content-Type": "application/json"})
            try:
                with urllib.request.urlopen(req, timeout=5) as r:
                    return r.status, json.loads(r.read())
            except urllib.error.HTTPError as exc:
                return exc.code, json.loads(exc.read())

        sub = {"endpoint": "https://fcm.googleapis.com/fcm/send/abc", "keys": {"p256dh": "BPubKey_-1", "auth": "authKey_-1"}}
        now = time.time()
        trip = {"subscription": sub, "from": "Master:1", "to": "Master:2", "key": "1763650000|S5", "dep": now + 600, "arr": now + 3600, "minT": 1}
        self.assertEqual(call("/api/push/key")[0], 404)
        self.assertEqual(call("/api/push/watch", trip)[0], 404)
        self._app.push = PushWatch(Path(self._static_dir) / "push.json", None, lambda *args: None, "PUBLICKEY")
        self.assertEqual(call("/api/push/key"), (200, {"key": "PUBLICKEY"}))
        self.assertEqual(call("/api/push/watch", {"subscription": sub})[0], 400)
        self.assertEqual(call("/api/push/watch", {**trip, "subscription": {**sub, "endpoint": "https://evil.example/x"}})[0], 400)
        self.assertEqual(self._app.push.watches, {})
        self.assertEqual(call("/api/push/watch", trip), (200, {"ok": True}))
        self.assertEqual(list(self._app.push.watches), [sub["endpoint"]])
        self.assertEqual(call("/api/push/unwatch", {"endpoint": sub["endpoint"]}), (200, {"ok": True}))
        self.assertEqual(self._app.push.watches, {})
        self.assertEqual(call("/api/push/other", {})[0], 404)

    def test_static_files_are_validated_cached_and_compressed(self):
        import urllib.error
        import urllib.request

        base, _, _ = self._serve(live=False)
        (Path(self._static_dir) / "vendor").mkdir(exist_ok=True)
        (Path(self._static_dir) / "vendor" / "lib.js").write_text("x" * 5000)
        (Path(self._static_dir) / "route.js").write_text("y" * 5000)

        def fetch(path, **headers):
            req = urllib.request.Request(base + path, headers=headers)
            try:
                with urllib.request.urlopen(req, timeout=5) as r:
                    return r.status, dict(r.headers), r.read()
            except urllib.error.HTTPError as exc:
                return exc.code, dict(exc.headers), b""

        status, headers, body = fetch("/route.js", **{"Accept-Encoding": "gzip"})
        self.assertEqual((status, headers["Content-Encoding"], headers["Cache-Control"]), (200, "gzip", "no-cache"))
        self.assertEqual(gzip.decompress(body), b"y" * 5000)
        self.assertEqual(fetch("/route.js", **{"If-None-Match": headers["ETag"]})[0], 304)
        status, headers, body = fetch("/route.js")  # ohne Accept-Encoding unkomprimiert
        self.assertEqual((status, headers.get("Content-Encoding"), body), (200, None, b"y" * 5000))
        self.assertEqual(fetch("/vendor/lib.js")[1]["Cache-Control"], "public, max-age=86400")

    def test_place_names_are_gzipped_and_map_tiles_cacheable_with_etag(self):
        import urllib.error
        import urllib.request

        base, _, _ = self._serve(live=False)
        data = Path(self._app.data_dir)
        (data / "places.json").write_text(json.dumps([["Altona", 9.93, 53.55, "s"]] * 300))
        (data / "hamburg.pmtiles").write_bytes(bytes(range(256)) * 4)

        def fetch(path, **headers):
            try:
                with urllib.request.urlopen(urllib.request.Request(base + path, headers=headers), timeout=5) as r:
                    return r.status, dict(r.headers), r.read()
            except urllib.error.HTTPError as exc:
                return exc.code, dict(exc.headers), b""

        status, headers, body = fetch("/tiles/places.json", **{"Accept-Encoding": "gzip"})
        self.assertEqual((status, headers["Content-Encoding"]), (200, "gzip"))
        self.assertEqual(json.loads(gzip.decompress(body))[0][0], "Altona")
        self.assertEqual(fetch("/tiles/places.json", **{"If-None-Match": headers["ETag"]})[0], 304)
        status, headers, body = fetch("/tiles/hamburg.pmtiles", Range="bytes=4-7")
        self.assertEqual((status, body, headers["Cache-Control"]), (206, bytes([4, 5, 6, 7]), "public, max-age=86400"))
        self.assertTrue(headers["ETag"])  # pmtiles.js merkt so, wenn die Kacheldatei neu gebaut wurde

    def test_large_api_answers_are_gzipped_only_when_asked_for(self):
        import urllib.request

        base, gti, _ = self._serve(live=False)
        gti.responses["checkName"] = {"returnCode": "OK", "results": [
            {"id": str(i), "type": "ADDRESS", "name": f"Leuschnerstraße {i}", "city": "Hamburg", "combinedName": f"Leuschnerstraße {i}, Hamburg", "coordinate": {"x": 10.2, "y": 53.49}}
            for i in range(30)]}

        def fetch(**headers):
            with urllib.request.urlopen(urllib.request.Request(base + "/api/places?q=Leuschner", headers=headers), timeout=5) as r:
                return dict(r.headers), r.read()

        plain_headers, plain = fetch()
        packed_headers, packed = fetch(**{"Accept-Encoding": "gzip"})
        self.assertGreater(len(plain), 1024)
        self.assertIsNone(plain_headers.get("Content-Encoding"))
        self.assertEqual(packed_headers["Content-Encoding"], "gzip")
        self.assertEqual(packed_headers["Vary"], "Accept-Encoding")
        self.assertEqual(gzip.decompress(packed), plain)
        self.assertLess(len(packed), len(plain) / 2)

    def test_station_models_are_served_from_the_seed_folder_only(self):
        import urllib.request

        base, _, _ = self._serve(live=False)
        (Path(self._static_dir) / "station.html").write_text("station")

        def fetch(path, **headers):
            try:
                with urllib.request.urlopen(urllib.request.Request(base + path, headers=headers), timeout=5) as r:
                    return r.status, dict(r.headers), r.read()
            except urllib.error.HTTPError as exc:
                return exc.code, dict(exc.headers), b""

        status, headers, body = fetch("/stations/index.json")
        self.assertEqual(status, 200)
        self.assertIn("hamburg-hbf", [s["id"] for s in json.loads(body)])
        status, headers, body = fetch("/stations/hamburg-hbf.json", **{"Accept-Encoding": "gzip"})  # mehrere hundert KB: gepackt ausliefern
        self.assertEqual((status, headers.get("Content-Encoding")), (200, "gzip"))
        model = json.loads(gzip.decompress(body))
        self.assertTrue(model["platforms"] and model["paths"] and model["features"]["features"])
        self.assertEqual(fetch("/stations/../signals.json")[0], 404)  # nicht aus dem Stationsordner heraus
        self.assertEqual(fetch("/stations/nicht-da.json")[0], 404)
        self.assertEqual(fetch("/station.html")[0], 404)  # 3D-Bahnhoefe abgeschaltet (STATION_FILES)

    def test_start_page_links_imprint_and_privacy_pages_that_exist(self):
        static = Path(__file__).resolve().parent.parent / "map" / "static"
        index = (static / "index.html").read_text(encoding="utf-8")
        for page in ("impressum.html", "datenschutz.html", "changelog.html"):
            self.assertIn(f'href="{page}"', index)
            self.assertTrue((static / page).is_file())

    def test_version_on_the_start_page_is_the_newest_changelog_entry_and_not_yet_released(self):
        static = Path(__file__).resolve().parent.parent / "map" / "static"
        shown = re.search(r'class="ver">Version (\d+\.\d+\.\d+)<', (static / "index.html").read_text(encoding="utf-8")).group(1)
        listed = re.findall(r'<h2 id="v([\d.]+)">\1 · ', (static / "changelog.html").read_text(encoding="utf-8"))
        self.assertEqual(shown, listed[0])
        self.assertEqual(listed, sorted(listed, key=lambda v: tuple(map(int, v.split("."))), reverse=True))
        self.assertEqual(shown.split(".")[0], "0")  # 1.0 ist der Release

    def test_course_endpoint_returns_every_stop_of_the_trip(self):
        import urllib.parse

        base, gti, _ = self._serve(live=False)
        gti.responses["departureCourse"] = {
            "returnCode": "OK",
            "courseElements": [
                {"fromStation": {"id": "Master:1", "name": "A", "coordinate": {"x": 10.0, "y": 53.5}}, "toStation": {"id": "Master:2", "name": "B"}, "depTime": "2026-11-19T02:00:00.000+0100", "arrTime": "2026-11-19T02:03:00.000+0100", "arrDelay": 60},
                {"fromStation": {"id": "Master:2", "name": "B"}, "toStation": {"id": "Master:3", "name": "C"}, "depTime": "2026-11-19T02:04:00.000+0100", "depDelay": 120, "arrTime": "2026-11-19T02:08:00.000+0100", "fromPlatform": "2"},
            ],
        }
        query = urllib.parse.urlencode({"line": "de:hvv:641:", "station": "Master:2", "time": "1763514240", "dir": "C", "service": "108421"})
        status, body = self._get(base, "/api/course?" + query)
        self.assertEqual(status, 200)
        stops = json.loads(body)["stops"]
        self.assertEqual([s["name"] for s in stops], ["A", "B", "C"])
        self.assertEqual([s["arrDelayMin"] for s in stops], [None, 1, None])
        self.assertEqual((stops[1]["depDelayMin"], stops[1]["platform"], stops[0]["x"]), (2, "2", 10.0))
        sent = [payload for path, payload, _ in gti.requests if path.endswith("departureCourse")]
        self.assertEqual((sent[0]["lineId"], sent[0]["serviceId"], sent[0]["station"]["id"]), ("de:hvv:641:", 108421, "Master:2"))
        for bad in ({"line": "de:hvv:641:", "station": "x y", "time": "1"}, {"line": "a b", "station": "Master:2", "time": "1"}, {"line": "L", "station": "Master:2", "time": "abc"}):
            self.assertEqual(self._get(base, "/api/course?" + urllib.parse.urlencode(bad))[0], 400)

    def test_alternatives_and_reroute_endpoints_validate_their_input(self):
        import urllib.error
        import urllib.parse
        import urllib.request

        base, gti, _ = self._serve(live=False)
        status, body = self._get(base, "/api/alternatives?" + urllib.parse.urlencode({"station": "Master:1", "line": "4", "dir": "Osakaallee"}))
        self.assertEqual((status, json.loads(body)["alternatives"]), (200, []))
        self.assertEqual(self._get(base, "/api/alternatives?" + urllib.parse.urlencode({"station": "x y", "line": "4"}))[0], 400)

        def post(payload, raw=None):
            req = urllib.request.Request(base + "/api/reroute", data=raw if raw is not None else json.dumps(payload).encode(), method="POST", headers={"Content-Type": "application/json"})
            try:
                with urllib.request.urlopen(req, timeout=5) as r:
                    return r.status
            except urllib.error.HTTPError as exc:
                return exc.code

        self.assertEqual(post(None, raw=b"nope"), 400)
        self.assertEqual(post({"prefix": "x", "leg": {}, "planned": 1, "to": "Master:2"}), 400)
        self.assertEqual(post({"prefix": [], "leg": {"line": "4"}, "planned": 1, "to": "Master:2"}), 400)  # Abschnitt ohne Haltestellen
        self.assertEqual(post({"prefix": [], "leg": {"line": "4", "from": {"id": "Master:1"}, "to": {"id": "Master:2"}}, "planned": 1}), 400)  # ohne Ziel

    def test_variants_endpoint_validates_its_input(self):
        import urllib.error
        import urllib.request

        base, _, _ = self._serve(live=False)

        def post(payload):
            req = urllib.request.Request(base + "/api/variants", data=json.dumps(payload).encode(), method="POST", headers={"Content-Type": "application/json"})
            try:
                with urllib.request.urlopen(req, timeout=5) as r:
                    return r.status
            except urllib.error.HTTPError as exc:
                return exc.code

        self.assertEqual(post({"prefix": "x", "leg": {}, "to": "Master:2", "before": 1}), 400)
        self.assertEqual(post({"prefix": [], "leg": {"line": "RE5"}, "to": "Master:2", "before": 1}), 400)  # Fahrt ohne Haltestelle und Linien-ID
        self.assertEqual(post({"prefix": [], "leg": {"line": "RE5", "lineId": "de:hvv:RE5:", "from": {"id": "Master:1"}, "dep": 1}, "to": "Master:2"}), 400)  # ohne Ankunft

    def test_reverse_endpoint_returns_the_address_and_rejects_bad_coordinates(self):
        base, _, _ = self._serve(live=False)
        status, body = self._get(base, "/api/reverse?x=10.2&y=53.49")
        self.assertEqual(status, 200)
        self.assertIn("place", json.loads(body))
        self.assertEqual(self._get(base, "/api/reverse?x=abc&y=1")[0], 400)
        self.assertEqual(self._get(base, "/api/reverse?x=0&y=0")[0], 400)

    def test_live_map_can_be_switched_on(self):
        base, _, _ = self._serve(live=True)
        self.assertEqual(self._get(base, "/live.html"), (200, "live.html"))

    def test_route_accepts_a_json_address_and_rejects_garbage(self):
        import urllib.parse

        base, gti, _ = self._serve(live=False)
        place = json.dumps({"type": "ADDRESS", "id": "25636", "name": "Leuschnerstraße 12", "city": "Hamburg", "x": 10.2, "y": 53.49}, ensure_ascii=False)
        status, _ = self._get(base, "/api/route?" + urllib.parse.urlencode({"from": place, "to": "Master:2", "when": "2026-11-16T14:30"}))
        self.assertEqual(status, 200)
        sent = [body for path, body, _ in gti.requests if path.endswith("getRoute")][0]
        self.assertEqual((sent["start"]["type"], sent["start"]["coordinate"]), ("ADDRESS", {"x": 10.2, "y": 53.49}))
        for bad in ("nonsense here", json.dumps({"type": "ADDRESS", "x": 1, "y": 1, "name": "weit weg"})):
            status, _ = self._get(base, "/api/route?" + urllib.parse.urlencode({"from": bad, "to": "Master:2"}))
            self.assertEqual(status, 400, bad)


if __name__ == "__main__":
    unittest.main()


class VersionedIndexTest(unittest.TestCase):
    def test_index_links_get_a_version_so_proxy_caches_cannot_serve_stale_files(self):
        from hvv_gti.planer.web import _versioned_index

        html = b'<link rel="stylesheet" href="route.css"><script src="route.js"></script><link href="icon.svg">'
        out = _versioned_index(html, "abc123").decode()
        self.assertIn('href="route.css?v=abc123"', out)
        self.assertIn('src="route.js?v=abc123"', out)
        self.assertIn('href="icon.svg"', out)


class SamePlaceTest(unittest.TestCase):
    def test_start_and_destination_must_differ(self):
        same = web._same_place
        self.assertTrue(same("Master:10950", "Master:10950"))
        self.assertFalse(same("Master:10950", "Master:8000089"))
        self.assertTrue(same({"id": "25636", "type": "ADDRESS"}, {"id": "25636", "type": "ADDRESS"}))
        self.assertTrue(same({"type": "COORDINATE", "x": 10.2, "y": 53.49}, {"type": "COORDINATE", "x": 10.20003, "y": 53.49002}))
        self.assertFalse(same({"type": "COORDINATE", "x": 10.2, "y": 53.49}, {"type": "COORDINATE", "x": 10.21, "y": 53.49}))
