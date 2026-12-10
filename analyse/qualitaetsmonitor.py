"""HVV-Qualitaetsmonitor S-Bahn auslesen und mit den Messwerten des Sammlers vergleichen.

    python3 analyse/qualitaetsmonitor.py            # Seite holen, CSV aktualisieren, Vergleichsbilder erzeugen
    python3 analyse/qualitaetsmonitor.py --offline  # nur die CSV im Repo verwenden

Die Zahlen stehen als Highcharts-Optionen (`data-options`) im HTML der Seite, nicht im sichtbaren Text:
Puenktlichkeit (3- und 6-Minuten-Grenze) und Zuverlaessigkeit (Zugkilometer), Netz und je Linie, monatlich und je Jahr.
Der HVV zaehlt Abfahrten mit weniger als 3 (6) min Abweichung vom Fahrplan; wir zaehlen Abfahrten mit Echtzeit, deren
`delay_s` unter 180 (360) s liegt. Bilder: analyse/diagramme/s-bahn/vergleich-qualitaetsmonitor-{3min,6min}.png
"""

import argparse
import csv
import html
import json
import re
import sys
import textwrap
import urllib.request
from datetime import date
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import auswertung as aw  # noqa: E402  (Verbindung, Farben und Stil der anderen Diagramme)

URL = "https://www.hvv.de/de/ueber-uns/der-hvv/zahlen-daten-fakten/qualitaetsmonitor/s-bahn"
CSV = HERE / "hvv_qualitaetsmonitor_s-bahn.csv"
OUT = HERE / "diagramme" / "s-bahn"
MONTHS = {"Jan": 1, "Feb": 2, "Mrz": 3, "Apr": 4, "Mai": 5, "Jun": 6, "Jul": 7, "Aug": 8, "Sep": 9, "Okt": 10, "Nov": 11, "Dez": 12}
MIN_N = 100  # eigene Monatswerte mit weniger Abfahrten werden nicht gezeigt
FIELDS = ["kennzahl", "zeitraum", "linie", "wert", "abgerufen"]


def parse(page: str, today: str) -> list[dict]:
    """Alle Diagramme der Seite als Zeilen (kennzahl, zeitraum, linie, wert). Wert 0 heisst: Linie fuhr nicht, die Zeile entfaellt."""
    rows = []
    for m in re.finditer(r'<div class="c-chart js-teaser-chart"[^>]*data-options=\'(.*?)\'', page, re.S):
        opt = json.loads(html.unescape(m.group(1)))
        title = opt.get("title", {}).get("text", "")
        sub = opt.get("subtitle", {}).get("text", "")
        if "S-Bahn" not in title:
            continue
        reliability = title.startswith("Zuverl")
        cats = opt["xAxis"]["categories"]
        for series in opt["series"]:
            name = series.get("name") or "Netz"
            if name.startswith("Zielwert"):
                kennzahl = "ziel_puenktlich_3min"
            elif reliability:
                kennzahl = "zuverlaessigkeit"
            elif "einzelne Linien" in title:
                kennzahl = "puenktlich_6min" if "6-Min" in sub else "puenktlich_3min"
            else:
                kennzahl = "puenktlich_6min" if "6-Min" in name else "puenktlich_3min"
            linie = name if re.fullmatch(r"S\d+", name) else "Netz"
            for cat, point in zip(cats, series["data"]):
                value = point["y"] if isinstance(point, dict) else point
                if not value:
                    continue
                month = re.fullmatch(r"(\d{4})-(\w{3})", cat)
                period = f"{month.group(1)}-{MONTHS[month.group(2)]:02d}" if month else cat
                rows.append({"kennzahl": kennzahl, "zeitraum": period, "linie": linie, "wert": value, "abgerufen": today})
    return rows


def load(offline: bool) -> list[dict]:
    if not offline:
        try:
            req = urllib.request.Request(URL, headers={"User-Agent": "Mozilla/5.0"})
            rows = parse(urllib.request.urlopen(req, timeout=30).read().decode("utf-8"), date.today().isoformat())
            if not rows:
                raise ValueError("keine Diagramme auf der Seite gefunden (Seitenaufbau geaendert?)")
            with CSV.open("w", newline="", encoding="utf-8") as f:
                writer = csv.DictWriter(f, FIELDS)
                writer.writeheader()
                writer.writerows(rows)
            print(f"{CSV.name}: {len(rows)} Werte")
            return rows
        except Exception as exc:  # ohne Netz mit dem letzten Stand im Repo weiterarbeiten
            print(f"HVV-Seite nicht lesbar ({exc}), nehme {CSV.name}", file=sys.stderr)
    with CSV.open(encoding="utf-8") as f:
        return [{**r, "wert": float(r["wert"])} for r in csv.DictReader(f)]


def ours() -> "aw.pd.DataFrame":
    """Eigene Monatswerte je Linie und fuers Netz (nach Abfahrten gewichtet) mit Zahl der Tage mit Daten."""
    df = aw.query(f"""select to_char({aw.LOCAL}, 'YYYY-MM') zeitraum, line linie, count(*) n,
                             count(distinct ({aw.LOCAL})::date) tage,
                             avg((delay_s < 180)::int) * 100 p3, avg((delay_s < 360)::int) * 100 p6
                      from hvv_stop where m = 'hvv_network_stop' and mode = 'S' and kind = 'departure' and delay_s is not null
                      group by 1, 2""", [])
    net = df.assign(s3=df.p3 * df.n, s6=df.p6 * df.n).groupby("zeitraum").agg(n=("n", "sum"), tage=("tage", "max"), s3=("s3", "sum"), s6=("s6", "sum"))
    net = net.assign(linie="Netz", p3=net.s3 / net.n, p6=net.s6 / net.n).reset_index()[df.columns]
    return aw.pd.concat([df, net], ignore_index=True)


def chart(rows: list[dict], mine, kennzahl: str, column: str, label: str) -> None:
    plt = aw.plt
    hvv = [r for r in rows if r["kennzahl"] == kennzahl and re.fullmatch(r"\d{4}-\d{2}", r["zeitraum"])]  # Jahreswerte nicht
    mine = mine[mine.n >= MIN_N]  # S7 im Oktober: 23 Abfahrten sagen nichts
    months = sorted({r["zeitraum"] for r in hvv} | set(mine.zeitraum))
    pos = {m: i for i, m in enumerate(months)}
    lines = ["Netz", "S1", "S2", "S3", "S5", "S7"]
    colors = aw.line_colors(lines[1:])
    colors["Netz"] = aw.INK
    fig, axes = plt.subplots(2, 3, figsize=(13, 7), sharex=True, sharey=True)
    for ax, line in zip(axes.flat, lines):
        h = sorted((pos[r["zeitraum"]], r["wert"]) for r in hvv if r["linie"] == line)
        m = mine[mine.linie == line].sort_values("zeitraum")
        kw = aw.mark_kw(colors[line])
        ax.plot(*zip(*h), marker="o", markersize=5, label="HVV-Qualitätsmonitor", **kw)
        ax.plot([pos[z] for z in m.zeitraum], m[column], marker="s", markersize=8, linestyle="--", markerfacecolor="white", markeredgewidth=2,
                label="eigene Messung (Sammler)", **{k: v for k, v in kw.items() if k == "color"})
        for z, v, tage in zip(m.zeitraum, m[column], m.tage):
            y, m_ = int(z[:4]), int(z[5:])
            full = (date(y + (m_ == 12), m_ % 12 + 1, 1) - date(y, m_, 1)).days
            if tage < full:  # unvollstaendiger Monat: Zahl der Tage dazuschreiben
                ax.annotate(f"{tage} Tage", (pos[z], v), textcoords="offset points", xytext=(0, -16), ha="center", fontsize=8, color=aw.MUTED)
        if line == "Netz" and kennzahl == "puenktlich_3min":
            goal = [r["wert"] for r in rows if r["kennzahl"] == "ziel_puenktlich_3min"]
            if goal:
                ax.axhline(goal[0], color=aw.MUTED, linestyle=":", linewidth=1)
                ax.annotate(f"Zielwert HVV {goal[0]:g} %", (0.01, goal[0]), xycoords=("axes fraction", "data"), xytext=(0, 3), textcoords="offset points", fontsize=8, color=aw.MUTED)
        ax.set_title(line if line != "Netz" else "gesamtes Netz", loc="left", fontsize=11)
        ticks = range(0, len(months), 2)
        ax.set_xticks(list(ticks), [f"{months[i][5:]}/{months[i][2:4]}" for i in ticks], fontsize=8)
    for ax in axes[:, 0]:
        ax.set_ylabel("pünktlich (%)")
    handles, labels = axes.flat[0].get_legend_handles_labels()
    fig.legend(handles, labels, loc="upper right", ncol=2, frameon=False)
    fig.suptitle(f"S-Bahn Pünktlichkeit ({label}): HVV-Qualitätsmonitor und eigene Messung", x=0.01, ha="left", fontsize=13, fontweight="bold")
    stand = max(r["abgerufen"] for r in rows)
    last = max(r["zeitraum"] for r in hvv)
    note = (f"HVV: Stand der Seite {stand}, Werte bis {last}; Monate danach hat der HVV noch nicht veröffentlicht. "
            "Eigene Messung: Abfahrten mit Echtzeit, Wert minutengenau. Beschriftung: Tage mit Daten, wo der Monat nicht voll ist (S2 fährt nur Mo–Fr).")
    fig.text(0.01, 0.01, textwrap.fill(note, 175), color=aw.MUTED, fontsize=8, ha="left")
    fig.tight_layout(rect=(0, 0.045, 1, 0.95))
    OUT.mkdir(parents=True, exist_ok=True)
    path = OUT / f"vergleich-qualitaetsmonitor-{kennzahl.split('_')[1]}.png"
    fig.savefig(path, dpi=110)
    plt.close(fig)
    print(path)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--offline", action="store_true", help="nur die CSV im Repo lesen, die Seite nicht abrufen")
    a = ap.parse_args()
    rows = load(a.offline)
    mine = ours()
    chart(rows, mine, "puenktlich_3min", "p3", "< 3 min")
    chart(rows, mine, "puenktlich_6min", "p6", "< 6 min")


if __name__ == "__main__":
    main()
