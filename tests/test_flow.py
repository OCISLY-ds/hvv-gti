import json
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from datetime import date, datetime
from pathlib import Path

from hvv_gti.planer import flow, web

TZ = flow.TZ


def ts(day, hour, minute=0):
    return datetime(day.year, day.month, day.day, hour, minute, tzinfo=TZ).timestamp()


def edge(a="A", b="B", line="S1", direction="Z", offs=(120,), last=False, tk="t1", amb=False):
    return {"id": flow.edge_id(line, direction, a, b, last), "line": line, "dir": direction, "a": a, "b": b, "last": last, "offs": list(offs),
            "ska": f"Master:{a}", "skb": f"Master:{b}", "tk": tk, "amb": amb}


def rows_for(day, trips, a="A", b="B", line="S1", direction="Z", offset=120, kind_b="departure"):
    """trips: [(Stunde, Minute, Verspaetung in A (min), Verspaetung in B (min))]"""
    out = []
    for hour, minute, da, db in trips:
        t = ts(day, hour, minute)
        out.append((t, line, direction, a, "departure", da * 60))
        out.append((t + offset, line, direction, b, kind_b, db * 60))
    return out


class CalendarTest(unittest.TestCase):
    def test_parts_of_the_day(self):
        self.assertEqual([flow.part_of(h) for h in (0, 4, 5, 8, 9, 14, 15, 18, 19, 21, 22, 23)], [0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 0, 0])

    def test_day_types_with_hamburg_holidays(self):
        self.assertEqual(flow.daytype_of(date(2026, 12, 2)), 0)  # Mittwoch
        self.assertEqual(flow.daytype_of(date(2026, 12, 5)), 1)  # Samstag, Sonntag und Feiertage sind eine Kategorie
        self.assertEqual(flow.daytype_of(date(2026, 12, 6)), 1)  # Sonntag
        self.assertEqual(flow.daytype_of(date(2026, 11, 2)), 0)  # Montag ohne Feiertag
        self.assertEqual(flow.daytype_of(date(2026, 12, 25)), 1)
        self.assertEqual(flow.daytype_of(date(2026, 4, 3)), 1)  # Karfreitag 2026
        self.assertEqual(flow.daytype_of(date(2026, 4, 6)), 1)  # Ostermontag 2026
        self.assertEqual(flow.daytype_of(date(2026, 5, 14)), 1)  # Himmelfahrt 2026
        self.assertEqual(flow.daytype_of(date(2026, 10, 30)), 0)  # Freitag vor dem Reformationstag (Samstag 31.10.)


class PairingTest(unittest.TestCase):
    day = date(2026, 11, 18)

    def pair(self, rows, edges, **kw):
        lo, hi = flow.day_bounds(self.day)
        return flow.pair_day(rows, edges, lo, hi)

    def test_delay_change_is_b_minus_a_per_trip(self):
        e = edge()
        rows = rows_for(self.day, [(8, 0, 0, 2), (8, 10, 1, 1), (8, 20, 3, 0)])  # +2, 0, -3 min
        out = self.pair(rows, [e])[e["id"]][1]  # 8 Uhr = Tageszeit "Früh"
        self.assertEqual(out, [3, -60, 120 ** 2 + 180 ** 2, 1, 1])

    def test_trips_without_match_in_b_are_skipped(self):
        e = edge()
        rows = rows_for(self.day, [(8, 0, 0, 1)]) + [(ts(self.day, 8, 10), "S1", "Z", "A", "departure", 0)]  # B der zweiten Fahrt fehlt (kein Echtzeitwert)
        self.assertEqual(self.pair(rows, [e])[e["id"]][1][0], 1)

    def test_two_possible_partners_are_dropped(self):
        # Zuege im Abstand der Fahrzeit: offs 120 und 240 treffen beide, die Zuordnung waere geraten
        e = edge(offs=(120, 240))
        t = ts(self.day, 9)
        rows = [(t, "S1", "Z", "A", "departure", 0), (t + 120, "S1", "Z", "B", "departure", 60), (t + 240, "S1", "Z", "B", "departure", 120)]
        self.assertNotIn(e["id"], self.pair(rows, [e]))

    def test_end_stop_uses_the_arrival(self):
        e = edge(last=True)
        rows = rows_for(self.day, [(9, 0, 0, 1)], kind_b="arrival")
        self.assertEqual(self.pair(rows, [e])[e["id"]][2][:2], [1, 60])
        rows = rows_for(self.day, [(9, 0, 0, 1)], kind_b="departure")  # eine Abfahrt am Endhalt zaehlt nicht
        self.assertNotIn(e["id"], self.pair(rows, [e]))

    def test_other_direction_and_line_do_not_mix(self):
        e = edge()
        rows = rows_for(self.day, [(9, 0, 0, 5)], direction="Y") + rows_for(self.day, [(9, 0, 0, 5)], line="S3")
        self.assertEqual(self.pair(rows, [e]), {})

    def test_trip_across_midnight_counts_for_the_day_of_a(self):
        e = edge()
        late = ts(self.day, 23, 59)
        rows = [(late, "S1", "Z", "A", "departure", 0), (late + 120, "S1", "Z", "B", "departure", 60)]
        self.assertEqual(self.pair(rows, [e])[e["id"]][0][0], 1)  # Nacht
        nxt = date(2026, 11, 19)
        lo, hi = flow.day_bounds(nxt)
        self.assertEqual(flow.pair_day(rows, [e], lo, hi), {})  # der Folgetag zaehlt die Fahrt nicht noch einmal

    def test_gain_and_loss_counters_use_one_minute_threshold(self):
        e = edge()
        rows = rows_for(self.day, [(10, 0, 3, 1), (10, 10, 0, 1), (10, 20, 0, 0)])
        s = self.pair(rows, [e])[e["id"]][2]
        self.assertEqual((s[3], s[4]), (1, 1))  # -2 min = gewonnen, +1 min = verloren, 0 weder noch


class TopologyTest(unittest.TestCase):
    @staticmethod
    def seg(a, b, start, end, delay=0, **kw):
        return {"startStopPointKey": f"{a}:1", "endStopPointKey": f"{b}:1", "startStationKey": f"M:{a}", "endStationKey": f"M:{b}", "startStationName": a, "endStationName": b,
                "startDateTime": start, "endDateTime": end, "realtimeDelay": delay, **kw}

    def response(self, delay=0):
        t = 1_800_000_000
        segs = [self.seg("A", "B", t + delay * 60, t + 100 + delay * 60, delay), self.seg("B", "C", t + 130 + delay * 60, t + 250 + delay * 60, delay), self.seg("C", "D", t + 280 + delay * 60, t + 400 + delay * 60, delay, isLast=True)]
        return {"journeys": [{"line": {"name": "S1", "direction": "D"}, "segments": segs}, {"line": {"name": "X7", "direction": "D"}, "segments": segs}]}

    def test_learns_departure_pairs_and_the_arrival_at_the_end_stop(self):
        with tempfile.TemporaryDirectory() as tmp:
            topo = flow.Topology(Path(tmp) / "edges.json")
            self.assertEqual(topo.learn(self.response()), 3)
            got = {(e["a"], e["b"], e["last"]): e["offs"] for e in topo.edges.values()}
            self.assertEqual(got, {("A", "B", False): [130], ("B", "C", False): [150], ("C", "D", True): [120]})  # X7 (Bus) bleibt draussen

    def test_delay_does_not_change_the_planned_offsets(self):
        with tempfile.TemporaryDirectory() as tmp:
            topo = flow.Topology(Path(tmp) / "edges.json")
            topo.learn(self.response(0))
            self.assertEqual(topo.learn(self.response(5)), 0)

    def test_merge_save_and_reload(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "edges.json"
            one = flow.Topology(path)
            one.learn(self.response())
            one.save()
            two = flow.Topology(Path(tmp) / "other.json", seed=path)
            self.assertEqual(two.signature(), 3)
            # ein anderer Prozess lernt dazu: refresh() uebernimmt es
            one.learn({"journeys": [{"line": {"name": "U1", "direction": "Q"}, "segments": [self.seg("Q", "R", 1_800_000_000, 1_800_000_090), self.seg("R", "S", 1_800_000_120, 1_800_000_200, isLast=True)]}]})
            one.save()
            two.path = path
            self.assertTrue(two.refresh())
            self.assertEqual(two.signature(), 5)

    def test_ring_lines_are_marked_ambiguous(self):
        with tempfile.TemporaryDirectory() as tmp:
            topo = flow.Topology(Path(tmp) / "edges.json")
            t = 1_800_000_000
            ring = lambda *names: {"line": {"name": "U3", "direction": "Barmbek"}, "segments": [self.seg(a, b, t + 100 * i, t + 100 * i + 60) for i, (a, b) in enumerate(zip(names, names[1:]))]}
            topo.learn({"journeys": [ring("A", "B", "C", "D"), ring("D", "C", "B", "A")]})
            amb = {(e["a"], e["b"]): e["amb"] for e in topo.edges.values()}
            self.assertEqual(amb, {("A", "B"): False, ("B", "C"): True, ("D", "C"): False, ("C", "B"): True})  # nur die Abschnitte, die es in beiden Richtungen gibt


class ReasonsTest(unittest.TestCase):
    day = date(2026, 12, 3)

    def test_category_mapping(self):
        c = flow.category_of
        self.assertEqual(c("ROADWORKS", True), 3)
        self.assertEqual(c("ROAD_CLOSED", True), 3)  # geplante Sperrung = Bauarbeiten
        self.assertEqual(c("ROAD_CLOSED", False), 1)
        self.assertEqual((c("ROUTE_BLOCKAGE", False), c("SERVICE_FAILURE", False), c("CONGESTION", False)), (1, 0, 0))
        self.assertEqual((c("POLICE_REQUEST", False), c("FIRE_BRIGADE_SAFETY_CHECKS", False), c("DEMONSTRATION", False)), (4, 4, 4))
        self.assertEqual((c("SPECIAL_EVENT", False), c("SOMETHING_NEW", False)), (7, 7))  # Unbekanntes: Sonstiges
        self.assertEqual((c("STAFF_ABSENCE", False), c("WEATHER_CONDITIONS", False), c("VEHICLE_ON_THE_LINE", False)), (5, 8, 2))
        self.assertEqual(c("ICE_ON_TRACK", False), 8)  # Wortanfang: ICE (Eis) ja, POLICE nein
        self.assertIsNone(c("UNDEFINED_PROBLEM", False))  # kein Grund genannt (Aufzug, Fahrplandaten ...)

    def rows(self, *items):
        """items: (Stunde, Minute, Linie, Verspaetung s)"""
        return [(ts(self.day, h, m), line, "Z", "A", "departure", delay) for h, m, line, delay in items]

    def test_counts_only_delayed_stops_and_assigns_every_active_reason(self):
        lo, hi = flow.day_bounds(self.day)
        ann = [(ts(self.day, 8, 0), "S1", "ROADWORKS", False), (ts(self.day, 8, 2), "S1", "POLICE_REQUEST", False), (ts(self.day, 8, 0), "S3", "STAFF_ABSENCE", False),
               (ts(self.day, 12, 0), "S1", "ROADWORKS", True)]  # geplante Meldungen zaehlen nicht
        rows = self.rows((8, 0, "S1", 300), (8, 0, "S1", 120), (8, 0, "S3", 300), (12, 0, "S1", 900))  # 2. Halt nur 2 min spaet
        out = flow.reasons_day(rows, ann, lo, hi, self.day)
        cell = out["S1"][2]  # 8 Uhr = Frueh? Tageszeit 1; 12 Uhr = Tagsueber 2
        self.assertEqual(out["S1"][1][:1], [1])
        self.assertEqual((out["S1"][1][1 + 3], out["S1"][1][1 + 4], out["S1"][1][1 + flow.NONE]), (1, 1, 0))  # Bauarbeiten und Einsaetze
        self.assertEqual((cell[0], cell[1 + flow.NONE]), (1, 1))  # um 12 Uhr war keine Meldung aktiv
        self.assertEqual(out["S3"][1][1 + 5], 1)  # Personal

    def test_lines_without_recording_do_not_count(self):
        lo, hi = flow.day_bounds(date(2026, 12, 2))
        rows = [(ts(date(2026, 12, 2), 9), "S1", "Z", "A", "departure", 600), (ts(date(2026, 12, 2), 9), "S5", "Z", "A", "departure", 600)]
        out = flow.reasons_day(rows, [], lo, hi, date(2026, 12, 2))
        self.assertEqual(set(out), {"S5"})  # S1 wird erst ab 3.12. erfasst: "nicht erfasst" ist nicht "Keine Angabe"

    def test_match_window_uses_actual_time(self):
        lo, hi = flow.day_bounds(self.day)
        ann = [(ts(self.day, 8, 10), "S1", "ROUTE_BLOCKAGE", False)]
        early = flow.reasons_day(self.rows((8, 0, "S1", 300)), ann, lo, hi, self.day)  # tatsaechlich 8:05, Meldung 8:10 liegt innerhalb von 330 s
        late = flow.reasons_day(self.rows((7, 0, "S1", 300)), ann, lo, hi, self.day)
        self.assertEqual(early["S1"][1][1 + 1], 1)
        self.assertEqual(late["S1"][1][1 + flow.NONE], 1)


class InfluxReaderRowsTest(unittest.TestCase):
    def test_queries_keep_the_value_column_so_the_csv_header_is_recognised(self):
        """InfluxReader.query erkennt die Kopfzeile an `_value`; ohne diese Spalte kaemen keine Zeilen zurueck (Fehler vom 02.12.2026)."""
        from hvv_gti.planer.planner import InfluxReader

        seen = []
        reader = InfluxReader("http://x", "org", "hvv", "t")
        reader.query = lambda flux: seen.append(flux) or [{"_time": "2026-12-01T08:00:00Z", "line": "S5", "reason": "POLICE_REQUEST", "planned": "false", "direction": "D", "station": "A", "kind": "departure", "_value": "300"}]
        self.assertEqual(reader.announcement_rows(0, 3600), [(1796112000.0, "S5", "POLICE_REQUEST", False)])
        self.assertEqual(reader.stop_rows(0, 3600)[0][5], 300.0)
        self.assertTrue(all('"_value"' in flux for flux in seen))


class FlowSelectTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.topo = flow.Topology(self.dir / "edges.json")
        self.e1 = edge("A", "B", line="S1", direction="Z")
        self.e2 = edge("A", "B", line="S3", direction="Y")  # dasselbe Gleis, andere Linie
        self.end = edge("B", "C", line="S1", direction="Z", last=True, tk="t2")
        for e in (self.e1, self.e2, self.end):
            self.topo.edges[e["id"]] = e
        self.flow = flow.Flow(self.dir, self.topo)

    def write(self, day, data, rows=100):
        (self.dir / f"{day.isoformat()}.json").write_text(json.dumps({"v": 1, "date": day.isoformat(), "rows": rows, "e": data}))

    def test_sums_lines_on_the_same_track_and_reports_mean_and_error(self):
        # Fahrten: 10 mit +60 s, 10 mit -60 s auf S1; 20 mit +30 s auf S3
        self.write(date(2026, 11, 18), {self.e1["id"]: {"2": [20, 0, 20 * 3600, 10, 10]}, self.e2["id"]: {"2": [20, 600, 20 * 900, 0, 0]}})
        out = self.flow.select(30, None, None, None, None)
        self.assertEqual(out["days"], 1)
        (g,) = [e for e in out["edges"] if e["k"] == "Master:A>Master:B"]
        self.assertEqual((g["n"], g["mean"]), (40, 15.0))
        self.assertEqual((g["gain"], g["loss"]), (25, 25))
        self.assertEqual([x[0] for x in g["by"]], ["S1", "S3"])
        self.assertAlmostEqual(g["se"], round(((((20 * 3600 + 20 * 900) / 40) - 15 ** 2) / 40) ** 0.5, 1), 1)

    def test_filters_for_line_mode_daytype_part_and_period(self):
        wed, sat = date(2026, 11, 18), date(2026, 11, 14)  # Mittwoch, Samstag
        self.write(wed, {self.e1["id"]: {"1": [4, 240, 14400, 0, 4], "2": [6, -60, 3600, 1, 0]}})
        self.write(sat, {self.e1["id"]: {"2": [10, 0, 0, 0, 0]}})
        ok = lambda **kw: {k: v for k, v in self.flow.select(**{"period": 30, "daytype": None, "part": None, "lines": None, "modes": None, **kw}).items() if k != "edges"}
        self.assertEqual(self.flow.select(30, 0, None, None, None)["edges"][0]["n"], 10)  # nur Werktag
        self.assertEqual(self.flow.select(30, None, 1, None, None)["edges"][0]["n"], 4)  # nur Frueh
        self.assertEqual(self.flow.select(30, None, None, {"S3"}, None)["edges"], [])  # S3 hat hier keine Werte
        self.assertEqual(self.flow.select(30, None, None, None, {"U"})["edges"], [])
        self.assertEqual(self.flow.select(3, None, None, None, None)["days"], 1)  # Zeitraum zaehlt ab dem neuesten Tag: 14.11. liegt 4 Tage zurueck
        self.assertEqual(ok()["days"], 2)

    def test_departure_values_win_over_arrival_values_on_one_track(self):
        dep = edge("B", "C", line="S3", direction="Y", tk="t3")  # anderes Bahnsteiggleis, dasselbe Haltestellenpaar
        self.topo.edges[dep["id"]] = dep
        self.write(date(2026, 11, 18), {self.end["id"]: {"2": [10, 600, 36000, 0, 10]}, dep["id"]: {"2": [10, -100, 1000, 0, 0]}})
        (g,) = [e for e in self.flow.select(30, None, None, None, None)["edges"] if e["k"] == "Master:B>Master:C"]
        self.assertEqual((g["mean"], g["end"]), (-10.0, False))
        self.write(date(2026, 11, 18), {self.end["id"]: {"2": [10, 600, 36000, 0, 10]}})
        self.flow._cache.clear()
        (g,) = [e for e in self.flow.select(30, None, None, None, None)["edges"] if e["k"] == "Master:B>Master:C"]
        self.assertEqual((g["mean"], g["end"]), (60.0, True))

    def test_reasons_follow_the_filters_and_report_coverage(self):
        cells = lambda delayed, **cat: [delayed] + [cat.get(str(i), 0) for i in range(len(flow.CATEGORIES))]
        day = date(2026, 12, 3)
        data = {"S1": {"1": cells(10, **{"3": 4, "9": 6})}, "S5": {"1": cells(5, **{"3": 5})}}
        (self.dir / f"{day.isoformat()}.json").write_text(json.dumps({"v": 2, "rows": 9, "r": data, "e": {}}))
        for line in ("S1", "S5"):
            self.topo.edges[line] = edge("A", "B", line=line)
        r = self.flow.select(30, None, None, None, None)["reasons"]
        self.assertEqual((r["delayed"], dict(r["items"])["Bauarbeiten"], dict(r["items"])["Keine Angabe"]), (15, 9, 6))
        self.assertEqual((r["lines"], r["asof"]), (["S1", "S3", "S5"], "2026-12-03"))  # S3 steht in der Abschnittsliste des Tests
        only = self.flow.select(30, None, None, {"S5"}, None)["reasons"]
        self.assertEqual((only["delayed"], only["lines"]), (5, ["S5"]))
        self.assertEqual(self.flow.select(30, None, 2, None, None)["reasons"]["delayed"], 0)

    def test_weekend_and_holidays_are_one_daytype(self):
        sun, sat, mon = date(2026, 11, 22), date(2026, 11, 21), date(2026, 11, 23)
        for d, n in ((sun, 3), (sat, 4), (mon, 5)):
            self.write(d, {self.e1["id"]: {"2": [n, 0, 0, 0, 0]}})
        self.assertEqual(self.flow.select(30, 1, None, None, None)["edges"][0]["n"], 7)
        self.assertEqual(self.flow.select(30, 0, None, None, None)["edges"][0]["n"], 5)

    def test_cache_notices_new_day_files(self):
        self.write(date(2026, 11, 18), {self.e1["id"]: {"2": [10, 0, 0, 0, 0]}})
        self.assertEqual(self.flow.select(30, None, None, None, None)["days"], 1)
        self.write(date(2026, 11, 19), {self.e1["id"]: {"2": [10, 600, 36000, 0, 10]}})  # heute neu gerechnet
        out = self.flow.select(30, None, None, None, None)
        self.assertEqual((out["days"], out["edges"][0]["n"]), (2, 20))

    def test_shape_takes_geometry_from_any_edge_of_the_station_pair(self):
        other = edge("A", "B", line="U1", direction="Q", tk="t9")  # gleiches Haltestellenpaar, nur dieser Gleisabschnitt ist bekannt
        self.topo.edges[other["id"]] = other
        tracks = {"t9": {"p": [10.0, 53.5, 10.05, 53.55, 10.1, 53.6]}}
        by = {f["properties"]["k"]: f for f in self.flow.shapes(tracks, {})["features"]}
        self.assertEqual(len(by["Master:A>Master:B"]["geometry"]["coordinates"]), 2)  # Gerade bleibt Gerade nach der Vereinfachung
        self.assertEqual(by["Master:A>Master:B"]["geometry"]["coordinates"][-1], [10.1, 53.6])

    def test_empty_days_are_not_counted(self):
        self.write(date(2026, 11, 18), {}, rows=0)
        self.assertEqual(self.flow.select(30, None, None, None, None)["days"], 0)

    def test_shapes_use_track_geometry_else_a_straight_line(self):
        tracks = {"t1": {"p": [10.0, 53.5, 10.001, 53.5005, 10.002, 53.501]}}
        stations = {"Master:B": {"x": 10.0, "y": 53.5}, "Master:C": {"x": 10.1, "y": 53.6}}
        shapes = self.flow.shapes(tracks, stations)
        by = {f["properties"]["k"]: f for f in shapes["features"]}
        self.assertEqual(set(by), {"Master:A>Master:B", "Master:B>Master:C"})  # S1 und S3 teilen sich den Abschnitt A -> B
        self.assertEqual(by["Master:A>Master:B"]["geometry"]["coordinates"][0], [10.0, 53.5])
        self.assertEqual(by["Master:B>Master:C"]["geometry"]["coordinates"], [[10.0, 53.5], [10.1, 53.6]])
        self.assertEqual(by["Master:A>Master:B"]["properties"]["a"], "A")


class FlowJobTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.topo = flow.Topology(self.dir / "edges.json")
        e = edge()
        self.topo.edges[e["id"]] = e
        self.day = date(2026, 11, 18)

        class Reader:
            calls = []

            def stop_rows(inner, lo, hi):
                inner.calls.append((lo, hi))
                return rows_for(self.day, [(8, 0, 0, 1)]) if lo <= ts(self.day, 8) < hi else []

        self.reader = Reader()
        self.now = ts(date(2026, 11, 20), 12)
        self.job = flow.FlowJob(self.reader, self.topo, self.dir / "flow", now=lambda: self.now)

    def test_computes_a_day_and_marks_old_days_final(self):
        body = self.job.compute_day(self.day)
        self.assertTrue(body["final"])
        self.assertEqual(body["rows"], 2)
        saved = json.loads((self.dir / "flow" / "2026-11-18.json").read_text())
        self.assertEqual(list(saved["e"].values())[0]["1"][:2], [1, 60])

    def test_today_and_yesterday_are_recomputed_and_old_final_days_are_not(self):
        self.job.BACKFILL_DAYS = 6
        self.job.run_once(sleep=lambda s: None, pause=0)
        first = len(self.reader.calls)
        self.assertEqual(first, 6)  # sechs fehlende Tage
        self.job.run_once(sleep=lambda s: None, pause=0)
        self.assertEqual(len(self.reader.calls) - first, 2)  # heute und gestern

    def test_new_edges_make_stale_days_recompute_a_few_at_a_time(self):
        self.job.BACKFILL_DAYS = 4
        self.job.run_once(sleep=lambda s: None, pause=0)
        before = len(self.reader.calls)
        extra = edge("X", "Y")
        self.topo.edges[extra["id"]] = extra
        # nur der 18. hat Messzeilen und ist abgeschlossen: er ist der einzige veraltete Tag; dazu heute und gestern
        self.assertEqual(self.job.todo()[1], [self.day])
        self.job.run_once(sleep=lambda s: None, pause=0)
        self.assertEqual(len(self.reader.calls) - before, 3)
        self.job.run_once(sleep=lambda s: None, pause=0)
        self.assertEqual(len(self.reader.calls) - before, 3 + 2)  # jetzt nur noch heute und gestern

    def test_stale_days_per_pass_are_capped(self):
        self.job.BACKFILL_DAYS = 8
        self.reader.stop_rows = lambda lo, hi: [(lo + 3600, "S1", "Z", "A", "departure", 0)]  # jeder Tag hat Zeilen
        self.job.run_once(sleep=lambda s: None, pause=0)
        extra = edge("X", "Y")
        self.topo.edges[extra["id"]] = extra
        self.assertEqual(len(self.job.todo()[1]), 6)
        self.job.STALE_PER_PASS = 3
        calls = []
        self.reader.stop_rows = lambda lo, hi: calls.append(lo) or [(lo + 3600, "S1", "Z", "A", "departure", 0)]
        self.job.run_once(sleep=lambda s: None, pause=0)
        self.assertEqual(len(calls), 2 + 3)

    def test_budget_limits_a_pass(self):
        self.job.BACKFILL_DAYS = 10
        self.assertEqual(self.job.run_once(sleep=lambda s: None, pause=0, budget=3), 3)


class FlowApiTest(unittest.TestCase):
    def setUp(self):
        from hvv_gti.planer import icons
        from tests.test_web import FakeClient

        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        topo = flow.Topology(root / "flow" / "edges.json")
        e = edge()
        topo.edges[e["id"]] = e
        (root / "flow").mkdir()
        (root / "flow" / "2026-11-18.json").write_text(json.dumps({"v": 1, "rows": 9, "e": {e["id"]: {"2": [40, 400, 40 * 200, 0, 5]}}}))
        self.flow = flow.Flow(root / "flow", topo)
        feed = web.VehicleFeed(FakeClient({"journeys": []}), root)
        feed.tracks = {"t1": {"p": [10.0, 53.5, 10.1, 53.6]}}
        feed.stations = {}
        app = web.MapApp(feed, icons.IconStore(root / "icons", FakeClient({})), root, root, None, 100, live=False, flow=self.flow)
        httpd = web.QuietServer(("127.0.0.1", 0), type("H", (web.Handler,), {"app": app}))
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        self.addCleanup(lambda: (httpd.shutdown(), httpd.server_close()))
        self.base = f"http://127.0.0.1:{httpd.server_address[1]}"

    def get(self, path, headers=None):
        req = urllib.request.Request(self.base + path, headers=headers or {})
        try:
            with urllib.request.urlopen(req, timeout=5) as r:
                return r.status, r.read().decode(), r.headers
        except urllib.error.HTTPError as exc:
            return exc.code, exc.read().decode(), exc.headers

    def test_info_shape_and_values(self):
        status, body, _ = self.get("/api/flow/info")
        info = json.loads(body)
        self.assertEqual((status, info["lines"], info["parts"][1]), (200, ["S1"], "Früh"))
        self.assertEqual(info["partHours"][1], "5–9 Uhr")
        self.assertEqual(info["partHours"][0], "22–5 Uhr")
        status, body, headers = self.get("/api/flow/shape")
        shape = json.loads(body)
        self.assertEqual((status, shape["features"][0]["properties"]["k"]), (200, "Master:A>Master:B"))
        self.assertEqual(self.get("/api/flow/shape", {"If-None-Match": headers["ETag"]})[0], 304)
        status, body, _ = self.get("/api/flow?period=30&day=0&part=2&lines=S1")
        data = json.loads(body)
        self.assertEqual((status, data["days"], data["edges"][0]["mean"], data["edges"][0]["loss"]), (200, 1, 10.0, 12))

    def test_bad_input_is_rejected(self):
        for query in ("period=0", "period=x", "day=2", "part=9", "lines=BUS5", "lines=S1;drop", "mode=X"):
            self.assertEqual(self.get("/api/flow?" + query)[0], 400, query)


if __name__ == "__main__":
    unittest.main()
