"""Frischt map/seed/flow-edges.json auf: die Streckenabschnitte der S-/U-Bahn fuer die Verspaetungskarte (hvv_gti/planer/flow.py).

Ein getVehicleMap-Abruf (naechste Stunde) wird mit den vorhandenen Abschnitten vereinigt. Die GTI liefert keine Fahrten fuer spaetere
Zeitfenster; was nachts oder nur im Berufsverkehr faehrt, lernt der Dienst `hvv-flow` im Betrieb stuendlich dazu (data/flow/edges.json).
Dieses Skript ist nur fuer die Startdatei im Image gedacht (neue Maschine ohne Vorlauf): am besten mehrmals zu verschiedenen Tageszeiten
ausfuehren.

Aufruf: python3 scripts/build_flow_edges.py   (braucht GTI-Zugangsdaten in .env)
"""

import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from hvv_gti.__main__ import _client  # noqa: E402
from hvv_gti.gemeinsam.config import Config, load_dotenv  # noqa: E402
from hvv_gti.planer.flow import Topology  # noqa: E402

SEED = ROOT / "map" / "seed" / "flow-edges.json"


def main() -> int:
    load_dotenv(ROOT / ".env")
    client = _client(Config.from_env())
    topology = Topology(SEED)
    now = int(time.time())
    response = client.get_vehicle_map((9.40, 53.30), (10.40, 53.80), now, now + 3600, vehicle_types=["S_BAHN", "U_BAHN"])
    changed = topology.learn(response)
    topology.save()
    print(f"{len(response.get('journeys', []))} Fahrten, {changed} neu oder erweitert, {topology.signature()} Abschnitte -> {SEED}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
