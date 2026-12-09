"""Push-Nachrichten zur gemerkten Reise: der Server prueft sie alle paar Minuten und meldet Ausfall, verpassten Anschluss und Verspaetung
(ab 1 min am Ziel). Waehrend der Fahrt erinnert er ausserdem kurz vor Abfahrt, Umstieg und Ankunft.

Der Browser schickt sein Push-Abo zusammen mit der Reise (Start, Ziel, Abfahrt, Schluessel der Verbindung); beides liegt in data/push.json.
Eingeschaltet wird das nur mit HVV_PUSH_CONTACT (Kontakt fuer die Push-Dienste, z. B. https://planer.example) und installiertem pywebpush.
"""

import base64
import json
import logging
import os
import re
import threading
import time
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit

from ..gemeinsam.client import GtiError
from .planner import TZ, parse_place

log = logging.getLogger("hvv_gti.push")

CHECK_S = 180  # Abstand der Pruefungen je Reise (jede ist ein GTI-Aufruf, das Konto erlaubt 1/s)
CHECK_TRAVEL_S = 60  # waehrend der Fahrt oefter, damit die Erinnerungen auf aktuellen Zeiten beruhen
TRAVEL_LEAD_S = 900  # die Fahrt zaehlt ab 15 min vor der Abfahrt ...
TRAVEL_TAIL_S = 600  # ... bis 10 min nach der geplanten Ankunft
LEAD_S = 3600  # erst eine Stunde vor der Abfahrt pruefen
TAIL_S = 1800  # bis eine halbe Stunde nach der Ankunft, dann wird die Reise vergessen
TICK_S = 30
MAX_WATCHES = 500
DELAY_MIN = 1  # ab 1 min Verspaetung am Ziel melden
DELAY_STEP_MIN = 5  # danach bei jeweils 5 min mehr
BOARD_LEAD_S = 300  # "Gleich Abfahrt": 5 min vor der Abfahrt der ersten Fahrt
CHANGE_LEAD_S = 120  # "Gleich umsteigen/aussteigen": 2 min vor der Ankunft
GRACE_S = 180  # eine Erinnerung, die schon so lange faellig ist, kommt nicht mehr (die Reise wurde erst spaeter gemerkt oder der Server stand)
TTL_STEP_S = 120  # Erinnerungen verfallen schnell, ein "Gleich umsteigen" nach einer halben Stunde waere falsch
# Nur zu den Push-Diensten der Browser darf der Server senden, sonst liesse er sich auf beliebige Adressen schicken
PUSH_HOSTS = ("fcm.googleapis.com", "push.services.mozilla.com", "push.apple.com", "notify.windows.com")
B64URL = re.compile(r"^[A-Za-z0-9_-]{1,200}$")


class Gone(Exception):
    """Das Push-Abo ist abgelaufen oder widerrufen (HTTP 404/410)."""


def clean_subscription(sub) -> dict:
    """Das Abo aus dem Browser (`PushSubscription.toJSON()`), geprueft. Wirft ValueError."""
    if not isinstance(sub, dict) or not isinstance(sub.get("keys"), dict):
        raise ValueError("Abo")
    endpoint = str(sub.get("endpoint") or "")
    url = urlsplit(endpoint)
    host = url.hostname or ""
    if url.scheme != "https" or url.port not in (None, 443) or len(endpoint) > 600 or not any(host == h or host.endswith("." + h) for h in PUSH_HOSTS):
        raise ValueError("Push-Dienst")
    keys = {name: sub["keys"].get(name) for name in ("p256dh", "auth")}
    if not all(isinstance(value, str) and B64URL.match(value) for value in keys.values()):
        raise ValueError("Schluessel")
    return {"endpoint": endpoint, "keys": keys}


def trip_key(trip: dict) -> str:
    """Wie `routeKey` in route.js: Plan-Abfahrt der ersten Fahrt und die Linien."""
    rides = [leg for leg in trip["legs"] if leg.get("line")]
    dep = rides[0]["dep"] if rides else trip["plannedDep"]
    return f"{'null' if dep is None else int(dep)}|{','.join(leg['line'] for leg in rides)}"


def find_problem(legs: list[dict], min_transfer: int) -> dict | None:
    """Wie `findProblem` in route.js: erster Abschnitt, der laut Prognose nicht zu schaffen ist (verpasster Anschluss oder Ausfall)."""
    feeder = None
    for index, leg in enumerate(legs):
        if not leg.get("line"):
            continue
        transfer = leg.get("transfer")
        if feeder and transfer and not transfer.get("stay") and feeder.get("arrDelayMin") is not None and not feeder.get("cancelled") and feeder.get("arr") is not None:
            reserve = transfer["waitMin"] - max(transfer.get("walkMin") or 0, min_transfer)
            if reserve + (leg.get("depDelayMin") or 0) - feeder["arrDelayMin"] < 0:
                return {"kind": "missed", "index": index, "leg": leg, "feeder": feeder}
        if leg.get("cancelled"):
            return {"kind": "cancelled", "index": index, "leg": leg}
        feeder = leg
    return None


def _clock(ts: float) -> str:
    return datetime.fromtimestamp(ts, TZ).strftime("%H:%M")


def status(trip: dict, min_transfer: int) -> tuple[list, str, str] | None:
    """(Kennung, Titel, Text) des schlimmsten Problems der Reise, None wenn alles in Ordnung ist.
    Die Kennung waechst mit der Schwere (Verspaetung < Anschluss < Ausfall), so wird jede Verschlimmerung genau einmal gemeldet."""
    clock = _clock
    problem = find_problem(trip["legs"], min_transfer)
    if problem and problem["kind"] == "cancelled":
        leg = problem["leg"]
        return [3, problem["index"]], "Fahrt fällt aus", f"Die {leg['line']} um {clock(leg['dep'])} ab {leg['from']['name']} fällt aus."
    if problem:
        leg, feeder = problem["leg"], problem["feeder"]
        return [2, problem["index"]], "Anschluss verpasst", f"Anschluss {leg['line']} in {leg['from']['name']} laut Prognose verpasst ({feeder['line']} {feeder['arrDelayMin']} min zu spät)."
    plan, real = trip.get("plannedArr"), trip.get("realArr")
    late = round((real - plan) / 60) if plan and real else 0
    if late >= DELAY_MIN:
        return [1, late // DELAY_STEP_MIN], "Verspätung", f"Ankunft in {trip['legs'][-1]['to']['name']} voraussichtlich {clock(real)} Uhr (+{late} min)."
    return None


def steps(trip: dict) -> list[dict]:
    """Erinnerungen entlang der Reise mit Zeitpunkt (`at`, nach den Echtzeiten): Abfahrt der ersten Fahrt, jeder Umstieg (oder Sitzenbleiben)
    und die Ankunft. Die Kennung bleibt je Reise gleich, so kommt jede Erinnerung nur einmal."""
    rides = [leg for leg in trip["legs"] if leg.get("line") and leg.get("dep") is not None and leg.get("arr") is not None]
    real_dep = lambda leg: leg["dep"] + (leg.get("depDelayMin") or 0) * 60
    real_arr = lambda leg: leg["arr"] + (leg.get("arrDelayMin") or 0) * 60
    plus = lambda minutes: f" ({'+' if minutes > 0 else '−'}{abs(minutes)} min)" if minutes else ""
    where = lambda place: place["name"] + (f", {place['platform']}" if place.get("platform") else "")
    out = []
    for i, leg in enumerate(rides):
        if leg.get("cancelled"):  # den Ausfall meldet status()
            continue
        if i == 0:
            out.append({"id": "board", "at": real_dep(leg) - BOARD_LEAD_S, "title": f"Gleich Abfahrt: {leg['line']} um {_clock(real_dep(leg))}",
                        "body": f"Ab {where(leg['from'])} Richtung {leg.get('direction') or '–'}{plus(leg.get('depDelayMin') or 0)}."})
            continue
        feeder, transfer = rides[i - 1], leg.get("transfer")
        if feeder.get("cancelled") or not transfer:
            continue
        if transfer.get("stay"):
            out.append({"id": f"change:{i}", "at": real_arr(feeder) - CHANGE_LEAD_S, "title": f"Nicht aussteigen in {feeder['to']['name']}",
                        "body": f"Die {leg['line']} fährt weiter bis {leg['to']['name']}."})
            continue
        wait = round((real_dep(leg) - real_arr(feeder)) / 60)
        if wait < 0:  # laut Prognose verpasst: das meldet status()
            continue
        out.append({"id": f"change:{i}", "at": real_arr(feeder) - CHANGE_LEAD_S, "title": f"Gleich umsteigen in {feeder['to']['name']}",
                    "body": f"Weiter mit {leg['line']} ab {where(leg['from'])} um {_clock(real_dep(leg))}, {wait} min Umsteigezeit."})
    if rides and not rides[-1].get("cancelled"):
        last = rides[-1]
        out.append({"id": "exit", "at": real_arr(last) - CHANGE_LEAD_S, "title": f"Gleich aussteigen in {last['to']['name']}",
                    "body": f"Ankunft um {_clock(real_arr(last))}{', ' + last['to']['platform'] if last['to'].get('platform') else ''}{plus(last.get('arrDelayMin') or 0)}."})
    return out


class PushWatch:
    """Beobachtete Reisen je Push-Abo (ein Abo = ein Handy = eine gemerkte Reise)."""

    def __init__(self, path: Path, planner, send, public_key: str = ""):
        self.path, self.planner, self.send, self.public_key = Path(path), planner, send, public_key
        self._lock = threading.Lock()
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            data = {}
        self.watches: dict[str, dict] = data if isinstance(data, dict) else {}

    def _save(self) -> None:  # unter self._lock
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.watches), encoding="utf-8")
        os.chmod(tmp, 0o600)  # die Abo-Adressen sind Zugangsdaten zum Handy
        tmp.replace(self.path)

    def watch(self, body: dict, now: float | None = None) -> None:
        """{subscription, from, to, key, dep, arr, minT}: Reise beobachten (ersetzt die bisherige dieses Handys). Wirft ValueError."""
        now = time.time() if now is None else now
        sub = clean_subscription(body.get("subscription"))
        key, dep, arr, min_t = body["key"], float(body["dep"]), float(body["arr"]), int(body.get("minT", 1))
        if not (isinstance(key, str) and 3 <= len(key) <= 300 and "|" in key and 0 <= min_t <= 5 and dep < arr < now + 48 * 3600 and arr > now - TAIL_S):
            raise ValueError("Reise")
        record = {"sub": sub, "from": parse_place(body["from"]), "to": parse_place(body["to"]), "key": key, "dep": dep, "arr": arr, "minT": min_t, "top": None, "checked": 0, "steps": [], "sent": [], "trip": None}
        with self._lock:
            old = self.watches.get(sub["endpoint"])
            if old is None and len(self.watches) >= MAX_WATCHES:
                raise ValueError("zu viele Reisen")
            if old and (old["key"], old["dep"]) == (key, dep):  # dieselbe Reise noch einmal gemeldet: schon Gemeldetes nicht wiederholen
                record.update({name: old.get(name, record[name]) for name in ("top", "checked", "steps", "sent", "trip")})
            self.watches[sub["endpoint"]] = record
            self._save()

    def unwatch(self, body: dict) -> None:
        with self._lock:
            if self.watches.pop(str(body["endpoint"]), None) is not None:
                self._save()

    def tick(self, now: float | None = None) -> None:
        """Faellige Reisen pruefen, abgelaufene vergessen."""
        now = time.time() if now is None else now
        with self._lock:
            expired = [e for e, w in self.watches.items() if now > w["arr"] + TAIL_S]
            for endpoint in expired:
                del self.watches[endpoint]
            if expired:
                self._save()
            due = [w for w in self.watches.values() if now >= w["dep"] - LEAD_S and now - w["checked"] >= self._interval(w, now)]
            active = list(self.watches.values())
        fetched: dict[str, list] = {}  # gleiche Strecke und Abfahrt: ein GTI-Aufruf fuer alle Handys
        for w in due:
            self._check(w, now, fetched)
        reminded = [self._remind(w, now) for w in active]
        if due or any(reminded):
            with self._lock:
                self._save()

    @staticmethod
    def _interval(w: dict, now: float) -> int:
        return CHECK_TRAVEL_S if w["dep"] - TRAVEL_LEAD_S <= now <= w["arr"] + TRAVEL_TAIL_S else CHECK_S

    def _notify(self, w: dict, title: str, body: str, tag: str, ttl: int) -> bool:
        """Schickt eine Nachricht; False, wenn sie nicht ankam (dann beim naechsten Mal noch einmal). Ein widerrufenes Abo faellt weg."""
        try:
            self.send(w["sub"], {"title": title, "body": body, "tag": tag, "ttl": ttl})
            return True
        except Gone:
            with self._lock:
                self.watches.pop(w["sub"]["endpoint"], None)
        except Exception:
            log.exception("Push nicht gesendet")
        return False

    def _remind(self, w: dict, now: float) -> bool:
        """Faellige Erinnerungen aus dem Stand der letzten Pruefung senden; was laenger als GRACE_S zurueckliegt, wird uebersprungen. True, wenn sich etwas geaendert hat."""
        sent, changed = w.setdefault("sent", []), False
        for step in w.get("steps", []):
            if step["id"] in sent or now < step["at"]:
                continue
            if now - step["at"] > GRACE_S or self._notify(w, step["title"], step["body"], "hvv-step", TTL_STEP_S):
                sent.append(step["id"])
                changed = True
        return changed

    def _check(self, w: dict, now: float, fetched: dict) -> None:
        w["checked"] = now  # auch bei Fehlern, damit ein kaputter Aufruf nicht jede Runde wiederholt wird
        try:
            where = json.dumps([w["from"], w["to"], w["dep"]], sort_keys=True)
            if where not in fetched:
                fetched[where] = self.planner.watch_routes(w["from"], w["to"], datetime.fromtimestamp(w["dep"], TZ))
            trip = next((r for r in fetched[where] if trip_key(r) == w["key"]), None)
            if trip:
                w["trip"] = trip
            elif w.get("trip"):  # eine schon begonnene Verbindung nennt die GTI nicht mehr: die restlichen Fahrten an ihren Abfahrtstafeln nachsehen
                trip = self._follow(w["trip"], now)
            if trip:
                w["steps"] = steps(trip)
            found = status(trip, w["minT"]) if trip else None
            if found is None:
                if w["top"] and w["top"][0] > 1:  # ein behobenes Problem darf wieder gemeldet werden, eine Verspaetung nicht bei jedem Schwanken um 1 min
                    w["top"] = None
            elif w["top"] is None or found[0] > w["top"]:
                if self._notify(w, found[1], found[2], "hvv-status", 3600):
                    w["top"] = found[0]
        except (GtiError, OSError) as exc:
            log.warning("Reise nicht geprueft: %s", exc)
        except Exception:  # eine kaputte Reise darf die anderen nicht aufhalten
            log.exception("Push-Pruefung fehlgeschlagen")

    def _follow(self, trip: dict, now: float) -> dict:
        """Ausfall und Verspaetung der noch nicht abgefahrenen Fahrten aus der Abfahrtstafel in `trip` uebernehmen."""
        for leg in trip["legs"]:
            if not leg.get("line") or not leg["from"].get("id") or leg["dep"] + (leg.get("depDelayMin") or 0) * 60 < now:
                continue
            board = self.planner.alternatives(leg["from"]["id"], leg["line"], leg.get("direction") or "", leg["dep"] - 60, 8, cancelled=True)["alternatives"]
            dep = next((d for d in board if abs(d["planned"] - leg["dep"]) < 60), None)
            if dep:
                leg["cancelled"] = dep["cancelled"]
                if dep["delayMin"] is not None:
                    leg["depDelayMin"] = leg["arrDelayMin"] = dep["delayMin"]  # shortcut: Ankunft mit der Abfahrtsverspaetung geschaetzt, genauer waere departureCourse
        rides = [leg for leg in trip["legs"] if leg.get("line")]
        if rides and trip.get("plannedArr"):
            trip["realArr"] = trip["plannedArr"] + (rides[-1].get("arrDelayMin") or 0) * 60
        return trip

    def run(self, stop: threading.Event) -> None:
        while not stop.wait(TICK_S):
            try:
                self.tick()
            except Exception:
                log.exception("Push-Runde fehlgeschlagen")


def webpush_sender(vapid, contact: str):
    from pywebpush import WebPushException, webpush

    def send(sub: dict, payload: dict) -> None:
        payload = dict(payload)
        ttl = payload.pop("ttl", 3600)  # wie lange der Push-Dienst die Nachricht fuer ein ausgeschaltetes Handy hebt
        try:
            webpush(sub, json.dumps(payload), vapid_private_key=vapid, vapid_claims={"sub": contact}, ttl=ttl, headers={"Urgency": "high"}, timeout=10)
        except WebPushException as exc:
            code = getattr(exc, "status_code", None) or getattr(getattr(exc, "response", None), "status_code", None)
            if code in (404, 410):
                raise Gone from exc
            raise

    return send


def create(data_dir: Path, planner, contact: str) -> PushWatch | None:
    """None, wenn Push nicht eingerichtet ist: kein HVV_PUSH_CONTACT oder pywebpush fehlt."""
    if not contact:
        return None
    try:
        from cryptography.hazmat.primitives import serialization
        from py_vapid import Vapid
    except ImportError:
        log.warning("Push ist aus: pywebpush ist nicht installiert")
        return None
    key_file = Path(data_dir) / "vapid.pem"
    if key_file.is_file():
        vapid = Vapid.from_file(str(key_file))
    else:
        vapid = Vapid()
        vapid.generate_keys()
        vapid.save_key(str(key_file))
        os.chmod(key_file, 0o600)
    raw = vapid.public_key.public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    public = base64.urlsafe_b64encode(raw).rstrip(b"=").decode()
    return PushWatch(Path(data_dir) / "push.json", planner, webpush_sender(vapid, contact), public)
