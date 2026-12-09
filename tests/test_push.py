import json
import tempfile
import unittest
from datetime import datetime
from pathlib import Path

from hvv_gti.planer import push
from hvv_gti.gemeinsam.client import GtiError
from hvv_gti.planer.planner import TZ

T0 = datetime(2026, 11, 20, 17, 0, tzinfo=TZ).timestamp()
SUB = {"endpoint": "https://fcm.googleapis.com/fcm/send/abc", "keys": {"p256dh": "BPubKey_-1", "auth": "authKey_-1"}}


def leg(line, start, end, dep, arr, **extra):
    return {"line": line, "from": {"name": start}, "to": {"name": end}, "dep": T0 + dep * 60, "arr": T0 + arr * 60, "depDelayMin": 0, "arrDelayMin": 0, **extra}


def trip(feeder_delay=0, cancelled=False, late=0):
    """S5 A-B (feeder_delay min zu spaet), 3 min Umstieg, S7 B-C; `late`: Verspaetung am Ziel."""
    legs = [leg("S5", "A", "B", 0, 30, arrDelayMin=feeder_delay), leg("S7", "B", "C", 33, 90, arrDelayMin=late, cancelled=cancelled, transfer={"waitMin": 3, "walkMin": 0})]
    return {"plannedDep": T0, "plannedArr": T0 + 90 * 60, "realArr": T0 + (90 + max(late, feeder_delay)) * 60, "legs": legs}


def body(**over):
    return {"subscription": SUB, "from": "Master:1", "to": "Master:2", "key": push.trip_key(trip()), "dep": T0, "arr": T0 + 90 * 60, "minT": 0, **over}


class FakePlanner:
    def __init__(self, *trips):
        self.trips, self.calls, self.error, self.board = list(trips), 0, None, []

    def watch_routes(self, start, dest, when):
        self.calls += 1
        if self.error:
            raise self.error
        return self.trips

    def alternatives(self, station_id, line, direction, not_before, limit=5, cancelled=False):
        return {"alternatives": [d for d in self.board if d["line"] == line and d["station"] == station_id]}


class SubscriptionTest(unittest.TestCase):
    def test_only_push_services_of_the_browsers_are_accepted(self):
        for host in ("fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com", "wns2-par02p.notify.windows.com"):
            self.assertEqual(push.clean_subscription({**SUB, "endpoint": f"https://{host}/x"})["endpoint"], f"https://{host}/x")
        for endpoint in ("http://fcm.googleapis.com/x", "https://evil.example/x", "https://fcm.googleapis.com.evil.example/x", "https://fcm.googleapis.com@evil.example/x", "https://fcm.googleapis.com:8443/x", "https://127.0.0.1/x", ""):
            with self.assertRaises(ValueError, msg=endpoint):
                push.clean_subscription({**SUB, "endpoint": endpoint})
        for keys in ({}, {"p256dh": "x y", "auth": "a"}, {"p256dh": "a" * 300, "auth": "a"}, {"p256dh": "a"}):
            with self.assertRaises(ValueError):
                push.clean_subscription({**SUB, "keys": keys})
        with self.assertRaises(ValueError):
            push.clean_subscription("irgendwas")


class StatusTest(unittest.TestCase):
    def test_key_is_the_one_route_js_builds(self):
        self.assertEqual(push.trip_key(trip()), f"{int(T0)}|S5,S7")
        walk_first = {"plannedDep": T0, "legs": [{"line": None}, leg("S5", "A", "B", 5, 30)]}
        self.assertEqual(push.trip_key(walk_first), f"{int(T0 + 300)}|S5")

    def test_missed_connection_cancellation_and_delay_are_told_apart(self):
        self.assertIsNone(push.status(trip(0), 0))
        self.assertEqual(push.status(trip(2), 0)[:2], ([1, 0], "Verspätung"))  # 3 min Umstieg, 2 min Verspaetung: knapp, aber erreichbar, nur die Verspaetung
        self.assertEqual(push.status(trip(3), 0)[:2], ([1, 0], "Verspätung"))  # genau so viel Verspaetung wie Reserve: gerade noch erreicht
        sig, title, text = push.status(trip(4), 0)
        self.assertEqual((sig, title), ([2, 1], "Anschluss verpasst"))
        self.assertIn("Anschluss S7 in B laut Prognose verpasst (S5 4 min zu spät)", text)
        self.assertIsNotNone(push.status(trip(1), 3))  # gewaehlte Mindest-Umsteigezeit zaehlt mit
        sig, title, text = push.status(trip(0, cancelled=True), 0)
        self.assertEqual((sig, title, text), ([3, 1], "Fahrt fällt aus", "Die S7 um 17:33 ab B fällt aus."))
        sig, title, text = push.status(trip(late=7), 0)
        self.assertEqual((sig, title), ([1, 1], "Verspätung"))
        self.assertEqual(text, "Ankunft in C voraussichtlich 18:37 Uhr (+7 min).")
        self.assertEqual(push.status(trip(late=1), 0)[:2], ([1, 0], "Verspätung"))  # schon ab 1 min
        self.assertEqual(push.status(trip(late=4), 0)[0], [1, 0])  # 1 bis 4 min: eine Meldung, dann erst wieder bei 5, 10, ...
        self.assertEqual(push.status(trip(late=5), 0)[0], [1, 1])

    def test_staying_on_the_same_train_is_no_missed_connection(self):
        t = trip(5)
        t["legs"][1]["transfer"]["stay"] = True
        self.assertEqual(push.status(t, 0)[1], "Verspätung")  # nur die Verspaetung, kein verpasster Anschluss


class WatchTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "push.json"
        self.sent, self.payloads, self.gone = [], [], False
        self.now = T0 - 1800

    def send(self, sub, payload):
        if self.gone:
            raise push.Gone
        self.sent.append((sub["endpoint"], payload["title"]))
        self.payloads.append(payload)

    def make(self, planner):
        return push.PushWatch(self.path, planner, self.send)

    def test_nothing_is_checked_before_the_lead_time_and_every_change_is_told_once(self):
        planner = FakePlanner(trip(0))
        w = self.make(planner)
        w.watch(body(), now=T0 - 7200)
        w.tick(T0 - 7200)
        self.assertEqual(planner.calls, 0)  # mehr als eine Stunde vor der Abfahrt
        w.tick(self.now)
        self.assertEqual((planner.calls, self.sent), (1, []))  # alles in Ordnung: keine Meldung
        w.tick(self.now + 60)
        self.assertEqual(planner.calls, 1)  # erst nach CHECK_S wieder
        for minutes, delayed, expected in [(3, trip(late=6), ["Verspätung"]), (6, trip(late=7), []), (9, trip(late=11), ["Verspätung"]),
                                           (12, trip(feeder_delay=4), ["Anschluss verpasst"]), (15, trip(feeder_delay=4), []),
                                           (18, trip(cancelled=True), ["Fahrt fällt aus"]), (21, trip(0), []), (24, trip(late=6), ["Verspätung"])]:
            planner.trips = [delayed]
            before = len(self.sent)
            w.tick(self.now + minutes * 60)
            self.assertEqual([t for _, t in self.sent[before:]], expected, minutes)

    def test_a_delay_of_one_minute_is_told_once_and_does_not_repeat_when_it_wobbles(self):
        planner = FakePlanner(trip(late=1))
        w = self.make(planner)
        w.watch(body(), now=self.now)
        for n, t in enumerate([trip(late=1), trip(0), trip(late=2), trip(0), trip(late=1)]):
            planner.trips = [t]
            w.tick(self.now + n * push.CHECK_S)
        self.assertEqual([title for _, title in self.sent], ["Verspätung"])  # 1 -> 0 -> 2 -> 0 -> 1 min: nur die erste Meldung
        self.assertEqual((self.payloads[0]["tag"], self.payloads[0]["ttl"]), ("hvv-status", 3600))

    def reminders(self):
        return [(t, p["body"]) for (_, t), p in zip(self.sent, self.payloads) if p["tag"] == "hvv-step"]

    def test_reminders_for_departure_change_and_arrival_come_once_at_their_time(self):
        w = self.make(FakePlanner(trip(0)))
        w.watch(body(), now=self.now)
        # (Sekunden ab der Abfahrt, erwartete neue Erinnerungen): 5 min vor der Abfahrt, 2 min vor Ankunft am Umstieg und am Ziel
        for at, expected in [(-301, []), (-300, ["Gleich Abfahrt: S5 um 17:00"]), (-240, []), (28 * 60 - 1, []), (28 * 60, ["Gleich umsteigen in B"]), (29 * 60, []),
                             (88 * 60 - 1, []), (88 * 60, ["Gleich aussteigen in C"]), (89 * 60, [])]:
            before = len(self.reminders())
            w.tick(T0 + at)
            self.assertEqual([t for t, _ in self.reminders()[before:]], expected, at)
        self.assertEqual([b for _, b in self.reminders()], ["Ab A Richtung –.", "Weiter mit S7 ab B um 17:33, 3 min Umsteigezeit.", "Ankunft um 18:30."])
        self.assertEqual(self.payloads[-1]["ttl"], push.TTL_STEP_S)  # eine verspaetete Erinnerung nuetzt nichts mehr

    def test_reminders_follow_the_real_times_and_old_ones_are_skipped(self):
        late = trip(0)
        late["legs"][0].update(arrDelayMin=2)
        late["legs"][1].update(depDelayMin=2, arrDelayMin=2)
        late["realArr"] = T0 + 92 * 60
        planner = FakePlanner(late)
        w = self.make(planner)
        w.watch(body(), now=self.now)
        w.tick(T0 + 29 * 60)  # erst jetzt gemerkt: "Abfahrt" lag eine halbe Stunde zurueck, der Umstieg kommt erst um 17:30 (28 min + 2 min Verspaetung)
        self.assertEqual(self.reminders(), [])
        w.tick(T0 + 30 * 60)
        self.assertEqual(self.reminders(), [("Gleich umsteigen in B", "Weiter mit S7 ab B um 17:35, 3 min Umsteigezeit.")])  # echte Abfahrt 17:35
        w.tick(T0 + 40 * 60)
        self.assertEqual(len(self.reminders()), 1)  # und die uebersprungene Abfahrt kommt auch spaeter nicht mehr

    def test_a_failed_reminder_is_tried_again_until_it_is_too_old(self):
        planner = FakePlanner(trip(0))
        w = self.make(planner)
        w.watch(body(), now=self.now)
        calls = []
        def flaky(sub, payload):
            calls.append(payload["title"])
            if len(calls) == 1:
                raise OSError("Netz weg")
        w.send = flaky
        w.tick(T0 - 5 * 60)
        w.tick(T0 - 5 * 60 + push.TICK_S)
        self.assertEqual(calls, ["Gleich Abfahrt: S5 um 17:00"] * 2)
        w.tick(T0 - 5 * 60 + 2 * push.TICK_S)
        self.assertEqual(len(calls), 2)

    def test_during_the_trip_the_route_is_checked_every_minute(self):
        planner = FakePlanner(trip(0))
        w = self.make(planner)
        w.watch(body(), now=self.now)
        w.tick(T0 - 14 * 60)
        w.tick(T0 - 14 * 60 + push.CHECK_TRAVEL_S)
        self.assertEqual(planner.calls, 2)

    def test_other_connections_of_the_search_are_ignored(self):
        other = trip(0, cancelled=True)
        other["legs"][0]["line"] = "S3"
        w = self.make(FakePlanner(other))
        w.watch(body(), now=self.now)
        w.tick(self.now)
        self.assertEqual(self.sent, [])

    def test_a_trip_that_has_begun_is_followed_on_the_departure_boards(self):
        started = trip(0)
        for i, ride in enumerate(started["legs"]):
            ride["from"]["id"] = f"Master:{i}"
        planner = FakePlanner(started)
        w = self.make(planner)
        w.watch(body(), now=self.now)
        w.tick(self.now)
        planner.trips = []  # die GTI nennt die Verbindung nicht mehr, sobald sie begonnen hat
        planner.board = [{"station": "Master:1", "line": "S7", "planned": T0 + 33 * 60, "delayMin": 0, "cancelled": True}]
        w.tick(T0 + 10 * 60)
        self.assertEqual([t for _, t in self.sent if t == "Fahrt fällt aus"], ["Fahrt fällt aus"])

    def test_failures_keep_the_trip_and_a_revoked_subscription_drops_it(self):
        planner = FakePlanner(trip(cancelled=True))
        w = self.make(planner)
        w.watch(body(), now=self.now)
        planner.error = GtiError("down")
        w.tick(self.now)
        self.assertEqual((self.sent, len(w.watches)), ([], 1))
        planner.error = None
        self.gone = True
        w.tick(self.now + 600)
        self.assertEqual(len(w.watches), 0)

    def test_same_route_of_several_phones_is_one_gti_call_and_all_are_told(self):
        planner = FakePlanner(trip(cancelled=True))
        w = self.make(planner)
        w.watch(body(), now=self.now)
        w.watch(body(subscription={**SUB, "endpoint": "https://fcm.googleapis.com/fcm/send/other"}), now=self.now)
        w.tick(self.now)
        self.assertEqual((planner.calls, len(self.sent)), (1, 2))

    def test_saving_the_same_trip_again_does_not_repeat_and_unwatch_stops(self):
        planner = FakePlanner(trip(cancelled=True))
        w = self.make(planner)
        w.watch(body(), now=self.now)
        w.tick(self.now)
        w.watch(body(), now=self.now + 60)  # die Seite meldet beim Oeffnen dieselbe Reise noch einmal
        w.tick(self.now + 60 + push.CHECK_S)
        self.assertEqual(len(self.sent), 1)
        w.unwatch({"endpoint": SUB["endpoint"]})
        self.assertEqual(w.watches, {})

    def test_trips_are_forgotten_after_arrival_and_survive_a_restart(self):
        w = self.make(FakePlanner(trip(0)))
        w.watch(body(), now=self.now)
        again = self.make(FakePlanner(trip(0)))  # neuer Start liest push.json
        self.assertEqual(list(again.watches), [SUB["endpoint"]])
        self.assertEqual(oct(self.path.stat().st_mode & 0o777), "0o600")
        again.tick(T0 + 90 * 60 + push.TAIL_S + 1)
        self.assertEqual(again.watches, {})
        self.assertEqual(json.loads(self.path.read_text()), {})

    def test_invalid_trips_are_refused(self):
        w = self.make(FakePlanner())
        for bad in (body(key="ohne Strich"), body(minT=9), body(arr=T0 - 60), body(arr=T0 + 90 * 3600), body(**{"from": "kein Ort"}), body(subscription={**SUB, "endpoint": "https://evil.example/x"})):
            with self.assertRaises(ValueError):
                w.watch(bad, now=self.now)
        with self.assertRaises(ValueError):
            w.watch(body(arr=float("nan")), now=self.now)
        with self.assertRaises(KeyError):
            w.watch({"subscription": SUB}, now=self.now)
        self.assertEqual(w.watches, {})

    def test_the_number_of_watched_trips_is_capped(self):
        w = self.make(FakePlanner())
        for n in range(push.MAX_WATCHES):
            w.watches[f"https://fcm.googleapis.com/{n}"] = {}
        with self.assertRaises(ValueError):
            w.watch(body(), now=self.now)


class CreateTest(unittest.TestCase):
    def test_push_stays_off_without_contact(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertIsNone(push.create(Path(tmp), FakePlanner(), ""))
            self.assertEqual(list(Path(tmp).iterdir()), [])  # und legt dann auch keinen Schluessel an


if __name__ == "__main__":
    unittest.main()
