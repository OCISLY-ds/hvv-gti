#!/usr/bin/env python3
"""Verspaetung der S-Bahn ueber den Tag fuer einen "klassischen Montag" (alle Montage mit Daten).

X: Uhrzeit (Betriebszeit), Y: Verspaetung in Minuten (Messwerte `delay_s` der S-Bahn-Halte aus hvv_network_stop).
Je Montag der Mittelwert pro 10-Minuten-Fenster (duenne Linien), darueber der Mittelwert und das 90. Perzentil ueber
alle Montage. Aufruf (aus dem Repo, .env mit INFLUX_URL/INFLUX_ORG/INFLUX_BUCKET/INFLUX_READ_TOKEN):

    PYTHONPATH=<matplotlib-Ordner> python3 scripts/plot_montag_verspaetung.py docs/montag-verspaetung-s-bahn.png
"""
import csv
import io
import os
import sys
import urllib.request
from collections import defaultdict
from datetime import date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt

TZ = ZoneInfo("Europe/Berlin")
BIN_MIN = 10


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


def day_delays(env: dict, day: date) -> list[tuple[int, float]]:
    """(Minute des Tages, Verspaetung in Minuten) aller S-Bahn-Halte dieses Tages (Ortszeit)."""
    start = datetime.combine(day, datetime.min.time(), TZ)
    stop = datetime.combine(day + timedelta(days=1), datetime.min.time(), TZ)
    iso = lambda d: d.astimezone(ZoneInfo("UTC")).strftime("%Y-%m-%dT%H:%M:%SZ")
    flux = (f'from(bucket:"{env["INFLUX_BUCKET"]}") |> range(start: {iso(start)}, stop: {iso(stop)}) '
            '|> filter(fn:(r)=> r._measurement=="hvv_network_stop" and r._field=="delay_s" and r.mode=="S") '
            '|> keep(columns:["_time","_value"]) |> group()')
    out = []
    for row in query(env, flux):
        local = datetime.fromisoformat(row["_time"].replace("Z", "+00:00")).astimezone(TZ)
        out.append((local.hour * 60 + local.minute, float(row["_value"]) / 60))
    return out


def percentile(values: list[float], p: float) -> float:
    ordered = sorted(values)
    pos = (len(ordered) - 1) * p
    low = int(pos)
    high = min(low + 1, len(ordered) - 1)
    return ordered[low] + (ordered[high] - ordered[low]) * (pos - low)


def main(target: str) -> None:
    env = load_env()
    day = first_day(env)
    today = datetime.now(TZ).date()
    mondays = []
    while day <= today:
        if day.weekday() == 0:
            mondays.append(day)
        day += timedelta(days=1)

    per_day: dict[date, dict[int, list[float]]] = {}
    pooled: dict[int, list[float]] = defaultdict(list)
    for monday in mondays:
        bins: dict[int, list[float]] = defaultdict(list)
        for minute, delay in day_delays(env, monday):
            bins[minute // BIN_MIN * BIN_MIN].append(delay)
            pooled[minute // BIN_MIN * BIN_MIN].append(delay)
        if bins:
            per_day[monday] = bins
            print(monday, sum(len(v) for v in bins.values()), "Messwerte", file=sys.stderr)

    # alle Fenster des Tages; Fenster ohne genug Daten (Nachtpause) werden NaN, damit die Linien dort unterbrochen sind
    xs = list(range(0, 24 * 60, BIN_MIN))
    hours = [b / 60 for b in xs]
    nan = float("nan")
    fig, ax = plt.subplots(figsize=(13, 6))
    for monday, bins in per_day.items():
        ax.plot(hours, [sum(bins[b]) / len(bins[b]) if len(bins.get(b, ())) >= 5 else nan for b in xs], color="0.75", linewidth=0.9,
                label=f"Montag {monday:%d.%m.%Y}" if len(per_day) <= 6 else None)
    ax.plot(hours, [percentile(pooled[b], 0.9) if len(pooled.get(b, ())) >= 20 else nan for b in xs], color="tab:red", linestyle="--", linewidth=1.6, label="90. Perzentil (alle Montage)")
    ax.plot(hours, [sum(pooled[b]) / len(pooled[b]) if len(pooled.get(b, ())) >= 20 else nan for b in xs], color="tab:blue", linewidth=2.4, label="Mittelwert (alle Montage)")
    ax.set_xlim(0, 24)
    ax.set_xticks(range(0, 25))
    ax.set_xticklabels([f"{h % 24:02d}:00" for h in range(0, 25)], rotation=45)
    ax.set_xlabel("Uhrzeit (Betriebszeit der S-Bahn)")
    ax.set_ylabel("Verspätung in Minuten")
    ax.set_ylim(bottom=0)
    ax.grid(alpha=0.3)
    ax.legend(loc="upper center", bbox_to_anchor=(0.5, -0.16), ncol=4, frameon=False)
    first, last = min(per_day), max(per_day)
    ax.set_title(f"S-Bahn Hamburg: Verspätung an einem klassischen Montag ({len(per_day)} Montage, {first:%d.%m.%Y} bis {last:%d.%m.%Y}, "
                 f"Fenster {BIN_MIN} min)")
    fig.tight_layout()
    fig.savefig(target, dpi=150)
    print("gespeichert:", target, file=sys.stderr)


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "montag-verspaetung-s-bahn.png")
