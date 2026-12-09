"""Matplotlib-Auswertungen der Sammler-Daten aus der TimescaleDB (nur lesen, Rolle hvv_ro).

    python3 analyse/auswertung.py <analyse> [Filter]      # Liste: --help, Filter je Analyse: <analyse> --help

Die Bilder landen in analyse/ausgabe/. Zeiten in der Datenbank sind Soll-Zeiten (UTC, minutengenau), `delay_s` ist minutengenau;
Halte ohne Echtzeit (delay_s leer) zaehlen nicht mit. Verbindung: HVV_DSN oder HVV_RO_PASSWORD aus deploy/newhost/.env.
"""

import argparse
import os
import sys
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
import pandas as pd  # noqa: E402
import psycopg  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
OUT = Path(__file__).resolve().parent / "ausgabe"
SERIES = ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#008300", "#6250d6", "#e34948"]  # feste Reihenfolge, nie zyklisch
INK, MUTED, GRID = "#0b0b0b", "#52514e", "#e4e3df"
WEEKDAYS = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"]
LOCAL = "time at time zone 'Europe/Berlin'"

plt.rcParams.update({
    "figure.facecolor": "#fcfcfb", "axes.facecolor": "#fcfcfb", "axes.edgecolor": GRID, "axes.labelcolor": MUTED,
    "axes.spines.top": False, "axes.spines.right": False, "axes.grid": True, "grid.color": GRID, "grid.linewidth": 0.8,
    "xtick.color": MUTED, "ytick.color": MUTED, "text.color": INK, "axes.titlesize": 13, "axes.titleweight": "bold",
    "lines.linewidth": 2, "font.size": 10, "figure.dpi": 110,
})


def dsn() -> str:
    if os.environ.get("HVV_DSN"):
        return os.environ["HVV_DSN"]
    env = ROOT / "deploy" / "newhost" / ".env"
    pw = next((l.split("=", 1)[1].strip() for l in env.read_text().splitlines() if l.startswith("HVV_RO_PASSWORD=")), None) if env.exists() else None
    if not pw:
        sys.exit("Keine Verbindung: HVV_DSN setzen oder HVV_RO_PASSWORD in deploy/newhost/.env eintragen")
    return f"host=localhost port=5432 dbname=hvv user=hvv_ro password={pw}"


def query(sql: str, params: list) -> pd.DataFrame:
    with psycopg.connect(dsn(), options="-c statement_timeout=300000") as conn, conn.cursor() as cur:
        cur.execute(sql, params)
        df = pd.DataFrame(cur.fetchall(), columns=[d.name for d in cur.description])
    num = [c for c in df.columns if df[c].dtype == object and c not in ("line", "station", "grund", "tag")]
    return df.astype({c: float for c in num})  # numeric kommt als Decimal


def where(a, table="hvv_stop") -> tuple[str, list]:
    """Filter aus den Argumenten; Werte gehen nur als Parameter in die Abfrage."""
    cond, p = ["delay_s is not null"] if table == "hvv_stop" else ["true"], []
    for col, val in [("mode", getattr(a, "mode", None)), ("line", a.linie), ("direction", getattr(a, "richtung", None)),
                     ("station", getattr(a, "station", None)), ("kind", getattr(a, "kind", None))]:
        if val:
            cond.append(f"{col} = any(%s)")
            p.append(val)
    if a.von:
        cond.append("time >= %s::date at time zone 'Europe/Berlin'")
        p.append(a.von)
    if a.bis:
        cond.append("time < (%s::date + 1) at time zone 'Europe/Berlin'")
        p.append(a.bis)
    if a.wochentage:
        cond.append(f"extract(isodow from {LOCAL}) = any(%s)")
        p.append(a.wochentage)
    if a.stunden:
        cond.append(f"extract(hour from {LOCAL}) between %s and %s")
        p += a.stunden
    return " and ".join(cond), p


def title(a, text: str) -> str:
    span = f"{a.von or 'Beginn'} – {a.bis or 'heute'}"
    extra = [f"Linie {', '.join(a.linie)}"] if a.linie else []
    if a.wochentage:
        extra.append(" ".join(WEEKDAYS[d - 1] for d in a.wochentage))
    if a.stunden:
        extra.append(f"{a.stunden[0]}–{a.stunden[1]} Uhr")
    return f"{text}\n{span}" + (" · " + " · ".join(extra) if extra else "")


def save(fig, a, name: str) -> None:
    OUT.mkdir(exist_ok=True)
    path = Path(a.out) if a.out else OUT / f"{name}.png"
    fig.tight_layout()
    fig.savefig(path, dpi=a.dpi)
    print(path)


def color_of(lines: list[str]) -> dict[str, str]:
    if len(lines) > len(SERIES):
        sys.exit(f"Hoechstens {len(SERIES)} Linien in einem Linienbild, mit --linie oder --top eingrenzen")
    return dict(zip(lines, SERIES))


# ---- Analysen ----


def puenktlichkeit(a) -> None:
    w, p = where(a)
    df = query(f"""select line, count(*) n, avg((delay_s < %s)::int) * 100 quote, avg(delay_s) / 60 mittel
                   from hvv_stop where {w} group by line having count(*) >= %s order by quote""", [a.schwelle * 60, *p, a.min_n])
    if df.empty:
        sys.exit("Keine Daten fuer diesen Filter")
    df = df.tail(a.top) if a.top else df
    fig, ax = plt.subplots(figsize=(8, 0.32 * len(df) + 1.6))
    ax.barh(df.line, df.quote, color=SERIES[0], height=0.7)
    for y, (q, n) in enumerate(zip(df.quote, df.n)):
        ax.text(q + 0.5, y, f"{q:.1f} %  ({n:,} Halte)".replace(",", "."), va="center", fontsize=8, color=MUTED)
    ax.set_xlim(max(0, df.quote.min() - 10), 104)
    ax.set_xlabel(f"Anteil Halte mit weniger als {a.schwelle} min Verspätung (%)")
    ax.grid(axis="y", visible=False)
    ax.set_title(title(a, f"Pünktlichkeit je Linie (< {a.schwelle} min)"), loc="left")
    save(fig, a, "puenktlichkeit")


def tagesgang(a) -> None:
    w, p = where(a)
    df = query(f"""select line, extract(hour from {LOCAL})::int h, avg(delay_s) / 60 mittel,
                          percentile_cont(%s) within group (order by delay_s) / 60 perz, count(*) n
                   from hvv_stop where {w} group by 1, 2 having count(*) >= %s order by 1, 2""", [a.perzentil / 100, *p, a.min_n])
    lines = top_lines(df, a)
    colors = color_of(lines)
    fig, ax = plt.subplots(figsize=(10, 5))
    for line in lines:
        d = df[df.line == line]
        ax.plot(d.h, d.perz if a.wert == "perzentil" else d.mittel, color=colors[line], label=line, marker="o", markersize=4)
    ax.set_xticks(range(0, 24, 2))
    ax.set_xlabel("Stunde (Soll-Abfahrt, Ortszeit)")
    ax.set_ylabel(f"{a.perzentil}. Perzentil Verspätung (min)" if a.wert == "perzentil" else "mittlere Verspätung (min)")
    ax.legend(frameon=False, ncol=min(len(lines), 8), loc="upper left")
    ax.set_title(title(a, "Verspätung im Tagesverlauf"), loc="left")
    save(fig, a, "tagesgang")


def heatmap(a) -> None:
    w, p = where(a)
    df = query(f"""select extract(isodow from {LOCAL})::int d, extract(hour from {LOCAL})::int h, avg(delay_s) / 60 mittel,
                          avg((delay_s >= %s)::int) * 100 spaet, count(*) n
                   from hvv_stop where {w} group by 1, 2 having count(*) >= %s""", [a.schwelle * 60, *p, a.min_n])
    col = "spaet" if a.wert == "anteil" else "mittel"
    grid = df.pivot(index="d", columns="h", values=col).reindex(index=range(1, 8), columns=range(24))
    fig, ax = plt.subplots(figsize=(11, 4))
    im = ax.imshow(grid, cmap="Blues", aspect="auto")
    ax.set_yticks(range(7), WEEKDAYS)
    ax.set_xticks(range(0, 24, 2))
    ax.set_xlabel("Stunde (Ortszeit)")
    ax.grid(False)
    fig.colorbar(im, ax=ax, label=f"Anteil ≥ {a.schwelle} min (%)" if col == "spaet" else "mittlere Verspätung (min)", shrink=0.9)
    ax.set_title(title(a, "Verspätung nach Wochentag und Stunde"), loc="left")
    save(fig, a, "heatmap")


def haltestellen(a) -> None:
    w, p = where(a)
    df = query(f"""select station, avg(delay_s) / 60 mittel, avg((delay_s >= %s)::int) * 100 spaet, count(*) n
                   from hvv_stop where {w} group by 1 having count(*) >= %s order by 2 desc limit %s""",
               [a.schwelle * 60, *p, a.min_n, a.top or 20])
    if df.empty:
        sys.exit("Keine Daten fuer diesen Filter")
    df = df.iloc[::-1]
    fig, ax = plt.subplots(figsize=(8, 0.32 * len(df) + 1.6))
    ax.barh(df.station, df.mittel, color=SERIES[1], height=0.7)
    for y, (m, s) in enumerate(zip(df.mittel, df.spaet)):
        ax.text(m, y, f"  {m:.1f} min · {s:.0f} % ≥ {a.schwelle} min", va="center", fontsize=8, color=MUTED)
    ax.set_xlim(0, df.mittel.max() * 1.45)
    ax.set_xlabel("mittlere Verspätung (min)")
    ax.grid(axis="y", visible=False)
    ax.set_title(title(a, "Haltestellen mit der höchsten Verspätung"), loc="left")
    save(fig, a, "haltestellen")


def verlauf(a) -> None:
    w, p = where(a)
    df = query(f"""select line, ({LOCAL})::date tag, avg((delay_s < %s)::int) * 100 quote, count(*) n
                   from hvv_stop where {w} group by 1, 2 having count(*) >= %s order by 1, 2""", [a.schwelle * 60, *p, a.min_n])
    lines = top_lines(df, a)
    colors = color_of(lines)
    fig, ax = plt.subplots(figsize=(11, 5))
    for line in lines:
        d = df[df.line == line]
        ax.plot(pd.to_datetime(d.tag), d.quote, color=colors[line], label=line)
    ax.set_ylabel(f"pünktlich (< {a.schwelle} min, %)")
    ax.legend(frameon=False, ncol=min(len(lines), 8), loc="lower left")
    fig.autofmt_xdate()
    ax.set_title(title(a, "Pünktlichkeit je Tag"), loc="left")
    save(fig, a, "verlauf")


def verteilung(a) -> None:
    w, p = where(a)
    df = query(f"""select line, least(greatest(delay_s / 60, -2), %s) m, count(*) n from hvv_stop where {w}
                   group by 1, 2 order by 1, 2""", [a.max_min, *p])
    lines = top_lines(df, a)
    colors = color_of(lines)
    fig, ax = plt.subplots(figsize=(10, 5))
    for line in lines:
        d = df[df.line == line]
        ax.plot(d.m, d.n / d.n.sum() * 100, color=colors[line], label=line, drawstyle="steps-mid")
    ax.set_yscale("log")
    ax.set_xlabel(f"Verspätung (min, ≥ {a.max_min} zusammengefasst)")
    ax.set_ylabel("Anteil der Halte (%, logarithmisch)")
    ax.legend(frameon=False, ncol=min(len(lines), 8))
    ax.set_title(title(a, "Verteilung der Verspätungen"), loc="left")
    save(fig, a, "verteilung")


def ausfaelle(a) -> None:
    w, p = where(a, "hvv_event")
    df = query(f"""select line, count(*) n, sum(cancelled) ausfall, avg(cancelled) * 100 quote from hvv_event
                   where m = 'hvv_sweep_event' and {w} group by 1 having count(*) >= %s order by quote desc limit %s""",
               [*p, a.min_n, a.top or 20])
    reasons = query(f"""select reason_text grund, count(*) n from hvv_event where m = 'hvv_sweep_event' and cancelled = 1
                        and coalesce(reason_text, '') <> '' and {w} group by 1 order by 2 desc limit 10""", p)
    if df.empty:
        sys.exit("Keine Daten fuer diesen Filter")
    df = df.iloc[::-1]
    fig, (ax, bx) = plt.subplots(1, 2, figsize=(14, 0.3 * max(len(df), 10) + 1.8), gridspec_kw={"width_ratios": [1, 1.2]})
    ax.barh(df.line, df.quote, color=SERIES[7], height=0.7)
    for y, (q, n) in enumerate(zip(df.quote, df.ausfall)):
        ax.text(q, y, f"  {q:.1f} % ({n:.0f})", va="center", fontsize=8, color=MUTED)
    ax.set_xlim(0, df.quote.max() * 1.35)
    ax.set_xlabel("ausgefallene Abfahrten (%)")
    ax.grid(axis="y", visible=False)
    ax.set_title(title(a, "Ausfälle je Linie (Abfahrtstafeln)"), loc="left")
    reasons = reasons.iloc[::-1]
    bx.barh([g[:60] for g in reasons.grund], reasons.n, color=SERIES[6], height=0.7)
    bx.set_xlabel("Anzahl Ausfälle")
    bx.grid(axis="y", visible=False)
    bx.set_title("Häufigste Gründe (mit Angabe)", loc="left")
    save(fig, a, "ausfaelle")


def top_lines(df: pd.DataFrame, a) -> list[str]:
    if df.empty:
        sys.exit("Keine Daten fuer diesen Filter")
    if a.linie:
        return [l for l in a.linie if l in set(df.line)]
    return df.groupby("line").n.sum().nlargest(a.top or 8).index.sort_values().tolist()


ANALYSEN = {
    "puenktlichkeit": (puenktlichkeit, "Pünktlichkeitsquote je Linie (Balken)"),
    "tagesgang": (tagesgang, "mittlere Verspätung oder Perzentil je Stunde, je Linie"),
    "heatmap": (heatmap, "Verspätung nach Wochentag x Stunde"),
    "haltestellen": (haltestellen, "Haltestellen mit der höchsten mittleren Verspätung"),
    "verlauf": (verlauf, "Pünktlichkeit je Tag über die Zeit, je Linie"),
    "verteilung": (verteilung, "Histogramm der Verspätungen je Linie"),
    "ausfaelle": (ausfaelle, "Ausfallquote je Linie und häufigste Gründe (hvv_sweep_event)"),
}
MODES = {"S": "S-Bahn", "U": "U-Bahn", "X": "X-Busse", "R": "RE/RB", "B": "Bus 5", "F": "Faehren"}


def main(argv=None) -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="analyse", required=True)
    for name, (_, help_) in ANALYSEN.items():
        p = sub.add_parser(name, help=help_)
        p.add_argument("--linie", nargs="+", help="z. B. S5 U3 X30")
        p.add_argument("--von", help="Datum JJJJ-MM-TT (Ortszeit, einschliesslich)")
        p.add_argument("--bis", help="Datum JJJJ-MM-TT (einschliesslich)")
        p.add_argument("--wochentage", nargs="+", type=int, choices=range(1, 8), metavar="1-7", help="1 = Mo … 7 = So, z. B. 1 2 3 4 5")
        p.add_argument("--stunden", nargs=2, type=int, metavar=("VON", "BIS"), help="Stunden der Soll-Zeit, z. B. 6 9 fuer den Berufsverkehr")
        p.add_argument("--top", type=int, help="nur die N Linien/Haltestellen mit den meisten Daten bzw. schlechtesten Werten")
        p.add_argument("--min-n", type=int, default=50, help="Gruppen mit weniger Halten weglassen (Standard 50)")
        p.add_argument("--out", help="Zieldatei statt analyse/ausgabe/<analyse>.png")
        p.add_argument("--dpi", type=int, default=150)
        if name != "ausfaelle":
            p.add_argument("--mode", nargs="+", choices=MODES, default=["S", "U"], help=", ".join(f"{k} = {v}" for k, v in MODES.items()) + " (Standard S U)")
            p.add_argument("--richtung", nargs="+", help="Fahrtziel wie in der Datenbank, z. B. Stade")
            p.add_argument("--station", nargs="+", help="Haltestelle(n), z. B. 'Hamburg Hbf'")
            p.add_argument("--kind", nargs="+", default=["departure"], help="departure/arrival (Standard departure)")
            p.add_argument("--schwelle", type=int, default=3, help="ab so vielen Minuten gilt ein Halt als verspätet (Standard 3)")
        if name in ("tagesgang", "heatmap"):
            p.add_argument("--wert", choices=["mittel", "perzentil", "anteil"], default="mittel",
                           help="mittel, perzentil (nur tagesgang) oder anteil verspäteter Halte (nur heatmap)")
            p.add_argument("--perzentil", type=int, default=90)
        if name == "verteilung":
            p.add_argument("--max-min", type=int, default=20)
    a = ap.parse_args(argv)
    ANALYSEN[a.analyse][0](a)


if __name__ == "__main__":
    main()
