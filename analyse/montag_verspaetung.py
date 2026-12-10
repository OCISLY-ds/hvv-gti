#!/usr/bin/env python3
"""Verspaetung der S-Bahn ueber den Betriebstag eines "klassischen Montags", ein Chart je S-Bahn-Linie.

X: Uhrzeit von Betriebsbeginn bis Betriebsende (Montag ~04:00 bis Dienstag ~01:30), Y: Verspaetung in Minuten
(Messwerte `delay_s` der S-Bahn-Halte aus hvv_network_stop). Je Montag der Mittelwert pro Zeitfenster (duenne Linien),
darueber Mittelwert und 90. Perzentil ueber alle Montage. Der Betriebstag reicht von Montag 03:00 bis Dienstag 03:00
(Ortszeit), so gehoert die Nachtfahrt nach Mitternacht noch zum Montag und die Sonntagnacht nicht dazu.
Aufruf (aus dem Repo, .env mit INFLUX_URL/INFLUX_ORG/INFLUX_BUCKET/INFLUX_READ_TOKEN):

    PYTHONPATH=<matplotlib-Ordner> python3 analyse/montag_verspaetung.py analyse/diagramme/montag-verspaetung [Fenster in Minuten]
"""
import csv
import io
import os
import sys
import urllib.request
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt

TZ = ZoneInfo("Europe/Berlin")
UTC = timezone.utc
DAY_START_H = 3  # Betriebstag: Montag 03:00 bis Dienstag 03:00 (nachts faehrt zwischen ca. 01:30 und 04:00 nichts)
MIN_POOLED = 10  # Mindestzahl Messwerte je Fenster ueber alle Montage
MIN_DAY = 3  # ... und je Fenster eines einzelnen Montags
MIN_MONDAYS = 3  # Linien mit Daten an weniger Montagen sind kein "klassischer Montag" und werden uebersprungen


def load_env() -> dict:
    env = dict(os.environ)
    path = Path(__file__).resolve().parent.parent / ".env"
    for line in path.read_text().splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            key, value = line.split("=", 1)
            env.setdefault(key.strip(), value.strip().strip('"').strip("'"))
    return env


def query(env: dict, flux: str) -> list[dict]:
    request = urllib.request.Request(
        f"{env['INFLUX_URL']}/api/v2/query?org={env['INFLUX_ORG']}",
        data=flux.encode(),
        headers={"Authorization": f"Token {env['INFLUX_READ_TOKEN']}", "Content-Type": "application/vnd.flux", "Accept": "application/csv"},
    )
    with urllib.request.urlopen(request, timeout=300) as response:
        text = response.read().decode()
    return [row for row in csv.DictReader(io.StringIO("\n".join(l for l in text.splitlines() if l.strip()))) if row.get("_time")]


def first_day(env: dict) -> date:
    flux = (f'from(bucket:"{env["INFLUX_BUCKET"]}") |> range(start: 2026-01-01T00:00:00Z) '
            '|> filter(fn:(r)=> r._measurement=="hvv_network_stop" and r._field=="delay_s" and r.mode=="S") |> group() |> first()')
    return datetime.fromisoformat(query(env, flux)[0]["_time"].replace("Z", "+00:00")).astimezone(TZ).date()


def operating_day(env: dict, monday: date) -> list[tuple[str, float, float]]:
    """(Linie, Minuten seit Montag 00:00, Verspaetung in Minuten) aller S-Bahn-Halte des Montag-Betriebstags."""
    midnight = datetime.combine(monday, datetime.min.time(), TZ)
    start = midnight + timedelta(hours=DAY_START_H)
    stop = midnight + timedelta(days=1, hours=DAY_START_H)
    iso = lambda d: d.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    flux = (f'from(bucket:"{env["INFLUX_BUCKET"]}") |> range(start: {iso(start)}, stop: {iso(stop)}) '
            '|> filter(fn:(r)=> r._measurement=="hvv_network_stop" and r._field=="delay_s" and r.mode=="S") '
            '|> keep(columns:["_time","_value","line"]) |> group()')
    out = []
    for row in query(env, flux):
        moment = datetime.fromisoformat(row["_time"].replace("Z", "+00:00"))
        out.append((row["line"], (moment - midnight.astimezone(UTC)).total_seconds() / 60, float(row["_value"]) / 60))
    return out


def percentile(values: list[float], p: float) -> float:
    ordered = sorted(values)
    pos = (len(ordered) - 1) * p
    low = int(pos)
    high = min(low + 1, len(ordered) - 1)
    return ordered[low] + (ordered[high] - ordered[low]) * (pos - low)


def build_series(per_day: dict[date, dict[int, list[float]]], pooled: dict[int, list[float]], window: int, first: float, last: float) -> dict:
    """Alle Kurven einer Linie als Listen ueber die Fenster von `first` bis `last` (Minuten seit Montag 00:00); NaN = zu wenige Werte."""
    nan = float("nan")
    xs = list(range(int(first) // window * window, int(last) // window * window + window, window))
    return {
        "xs": xs,
        "days": {d: [sum(b[x]) / len(b[x]) if len(b.get(x, ())) >= MIN_DAY else nan for x in xs] for d, b in sorted(per_day.items())},
        "p90": [percentile(pooled[x], 0.9) if len(pooled.get(x, ())) >= MIN_POOLED else nan for x in xs],
        "mean": [sum(pooled[x]) / len(pooled[x]) if len(pooled.get(x, ())) >= MIN_POOLED else nan for x in xs],
    }


def peak(series: dict) -> float:
    values = [v for curve in (*series["days"].values(), series["p90"], series["mean"]) for v in curve if v == v]
    return max(values, default=0.0)


def draw_chart(line: str, series: dict, first: float, last: float, window: int, total: int, ymax: float, target: Path) -> None:
    centers = [(x + window / 2) / 60 for x in series["xs"]]  # ein Fenster steht an seiner Mitte
    fig, ax = plt.subplots(figsize=(13, 6))
    for monday, curve in series["days"].items():
        ax.plot(centers, curve, color="0.75", linewidth=0.9, label=f"Montag {monday:%d.%m.%Y}")
    ax.plot(centers, series["p90"], color="tab:red", linestyle="--", linewidth=1.6, label="90. Perzentil (alle Montage)")
    ax.plot(centers, series["mean"], color="tab:blue", linewidth=2.4, label="Mittelwert (alle Montage)")
    ax.set_xlim(first / 60, last / 60)  # erster bis letzter beobachteter Halt
    ticks = range(-(-int(first) // 60), int(last) // 60 + 1)
    ax.set_xticks(list(ticks))
    ax.set_xticklabels([f"{h % 24:02d}:00" for h in ticks], rotation=45)
    ax.set_xlabel("Uhrzeit (erster bis letzter Halt, Montag bis Dienstag früh)")
    ax.set_ylabel("Verspätung in Minuten")
    ax.set_ylim(0, ymax)  # bei allen Linien gleich
    ax.grid(alpha=0.3)
    ax.legend(loc="upper center", bbox_to_anchor=(0.5, -0.16), ncol=4, frameon=False)
    days = list(series["days"])
    ax.set_title(f"{line}: Verspätung an einem klassischen Montag ({len(days)} Montage, {days[0]:%d.%m.%Y} bis {days[-1]:%d.%m.%Y}, "
                 f"Fenster {window} min, {total} Messwerte)")
    fig.tight_layout()
    fig.savefig(target, dpi=150)
    plt.close(fig)


def main(target_dir: str, window: int) -> None:
    env = load_env()
    day = first_day(env)
    today = datetime.now(TZ).date()
    mondays = []
    while day <= today:
        if day.weekday() == 0:
            mondays.append(day)
        day += timedelta(days=1)

    # Linie -> Montag -> Fenster -> Werte, Linie -> Fenster -> Werte ueber alle Montage, Linie -> (erster, letzter Halt)
    per_line_day: dict[str, dict[date, dict[int, list[float]]]] = defaultdict(lambda: defaultdict(lambda: defaultdict(list)))
    per_line_pooled: dict[str, dict[int, list[float]]] = defaultdict(lambda: defaultdict(list))
    span: dict[str, list[float]] = {}
    for monday in mondays:
        rows = operating_day(env, monday)
        print(monday, len(rows), "Messwerte", file=sys.stderr)
        for line, minute, delay in rows:
            b = int(minute) // window * window
            per_line_day[line][monday][b].append(delay)
            per_line_pooled[line][b].append(delay)
            low_high = span.setdefault(line, [minute, minute])
            low_high[0], low_high[1] = min(low_high[0], minute), max(low_high[1], minute)

    lines = []
    for line in sorted(per_line_pooled):
        if len(per_line_day[line]) < MIN_MONDAYS:
            print(f"uebersprungen: {line} (nur {len(per_line_day[line])} Montag(e) mit Daten)", file=sys.stderr)
        else:
            lines.append(line)

    built = {line: build_series(per_line_day[line], per_line_pooled[line], window, *span[line]) for line in lines}
    ymax = float(int(max(peak(s) for s in built.values())) + 1)  # gemeinsame Y-Achse: hoechster Wert aller Linien, aufgerundet
    print(f"gemeinsame Y-Achse: 0 bis {ymax:g} min", file=sys.stderr)

    out = Path(target_dir)
    out.mkdir(parents=True, exist_ok=True)
    for line in lines:
        first, last = span[line]
        total = sum(len(v) for v in per_line_pooled[line].values())
        draw_chart(line, built[line], first, last, window, total, ymax, out / f"{line}.png")
        print(f"gespeichert: {out / f'{line}.png'}  erster Halt {int(first) // 60 % 24:02d}:{int(first) % 60:02d}, "
              f"letzter Halt {int(last) // 60 % 24:02d}:{int(last) % 60:02d}, {total} Messwerte", file=sys.stderr)


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "montag-verspaetung", int(sys.argv[2]) if len(sys.argv) > 2 else 10)
