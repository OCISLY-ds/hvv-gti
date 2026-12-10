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
import matplotlib.dates  # noqa: E402
from matplotlib import patheffects  # noqa: E402
import matplotlib.pyplot as plt  # noqa: E402
import pandas as pd  # noqa: E402
import psycopg  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
OUT = Path(__file__).resolve().parent / "ausgabe"
SERIES = ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#008300", "#6250d6", "#e34948"]  # feste Reihenfolge, nie zyklisch
INK, MUTED, GRID = "#0b0b0b", "#52514e", "#e4e3df"
WEEKDAYS = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"]
LOCAL = "time at time zone 'Europe/Berlin'"
DAY_START = 3  # Betriebstag 03:00 bis 03:00 (wie analyse/montag_verspaetung.py): Fahrten nach Mitternacht gehoeren zum Vortag, die ersten Zuege ab 3:30 zum neuen Tag
BTAG = f"({LOCAL} - interval '{DAY_START} hours')"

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
    num = [c for c in df.columns if df[c].dtype == object and c not in ("line", "station", "grund", "tag", "von", "bis")]
    return df.astype({c: float for c in num})  # numeric kommt als Decimal


def where(a, table="hvv_stop") -> tuple[str, list]:
    """Filter aus den Argumenten; Werte gehen nur als Parameter in die Abfrage."""
    cond, p = ["delay_s is not null"] if table == "hvv_stop" else ["true"], []
    mode = getattr(a, "mode", None)
    if mode and table == "hvv_event":
        cond.append("line ~ %s")
        p.append("^(" + "|".join(MODE_LINE[m] for m in mode) + ")")
        mode = None
    for col, val in [("mode", mode), ("line", a.linie), ("direction", getattr(a, "richtung", None)),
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
        cond.append(f"extract(isodow from {BTAG}) = any(%s)")  # Wochentag des Betriebstags
        p.append(a.wochentage)
    if a.stunden:
        cond.append(f"extract(hour from {LOCAL}) between %s and %s")
        p += a.stunden
    return " and ".join(cond), p


def title(a, text: str) -> str:
    extra = [f"Linie {', '.join(a.linie)}"] if a.linie else []
    if getattr(a, "mode", None) and not a.linie:
        extra.append(", ".join(MODES[m] for m in a.mode))
    if a.wochentage:
        days = sorted(set(a.wochentage))
        run = len(days) > 2 and days == list(range(days[0], days[-1] + 1))
        extra.append(f"{WEEKDAYS[days[0] - 1]}–{WEEKDAYS[days[-1] - 1]}" if run else " ".join(WEEKDAYS[d - 1] for d in days))
    if a.stunden:
        extra.append(f"{a.stunden[0]}–{a.stunden[1]} Uhr")
    return text + ("\n" + " · ".join(extra) if extra else "")  # der Zeitraum steht unter der x-Achse (save)


def save(fig, a, name: str, rect=(0, 0, 1, 1)) -> None:
    OUT.mkdir(exist_ok=True)
    path = Path(a.out) if a.out else OUT / f"{name}.png"
    if a.out and name.endswith("-gruende"):
        path = path.with_name(path.stem + "-gruende" + path.suffix)
    # Zeitraum der tatsaechlich gezeigten Daten (Betriebstage), nicht nur der Filter: "28.10.2026 – 09.12.2026"
    table = "hvv_event" if a.analyse == "ausfaelle" else "hvv_stop"
    w, p = where(a, table)
    if table == "hvv_event":
        w += " and m = 'hvv_sweep_event'"
    span = query(f"select min(({BTAG})::date) von, max(({BTAG})::date) bis from {table} where {w}", p).iloc[0]
    if pd.notna(span.von):
        fig.text(0.01, 0.01, f"Zeitraum: {span.von:%d.%m.%Y} – {span.bis:%d.%m.%Y}", color=MUTED, fontsize=9, ha="left", va="bottom")
    fig.tight_layout(rect=(rect[0], max(rect[1], 0.35 / fig.get_figheight()), rect[2], rect[3]))  # unten Platz fuer den Zeitraum
    fig.savefig(path, dpi=a.dpi)
    plt.close(fig)  # bei "alle" entstehen ueber 20 Bilder in einem Prozess
    print(path)


def line_colors(lines: list[str], spare_palette: bool = True) -> dict[str, str]:
    """Echte Linienfarben aus den Geofox-Icons in data/icons (wie im Routenplaner, /api/colors). Linien ohne Farbe im Icon
    (RE, RB) bekommen in einem gemeinsamen Diagramm die Reihenpalette in fester Reihenfolge, in Einzelfeldern alle dieselbe Farbe."""
    sys.path.insert(0, str(ROOT))
    from hvv_gti.planer.icons import badge_color

    spare = iter(SERIES)
    out = {}
    for line in lines:
        svg = ROOT / "data" / "icons" / f"{line}.svg"
        color = badge_color(svg.read_text("utf-8", errors="ignore")) if svg.exists() else None
        out[line] = color or (next(spare, SERIES[-1]) if spare_palette else SERIES[0])
    return out


def mark_kw(color: str) -> dict:
    """Helle Linienfarben (U3 gelb) bekommen eine dunkle Kontur, sonst verschwinden sie auf dem hellen Hintergrund."""
    rgb = [int(color[i:i + 2], 16) / 255 for i in (1, 3, 5)]
    if 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2] < 0.6:
        return {"color": color}
    return {"color": color, "path_effects": [patheffects.withStroke(linewidth=3.5, foreground="#6b6b6b")]}


def line_chart(a, df: pd.DataFrame, lines: list[str], draw, label: str, name: str, setup, figsize=(10, 5)) -> None:
    """Bis 8 Linien in einem Bild mit fester Farbe je Linie; mehr Linien als kleine Felder (eines je Linie, gleiche Achsen),
    damit keine Linie wegfaellt und keine Farbe doppelt vorkommt. Die anderen Linien stehen grau im Hintergrund jedes Feldes."""
    if len(lines) <= len(SERIES):
        fig, ax = plt.subplots(figsize=figsize)
        colors = line_colors(lines)
        for line in lines:
            draw(ax, df[df.line == line], label=line, **mark_kw(colors[line]))
        setup(ax)
        ax.legend(frameon=False, ncol=min(len(lines), 8), loc="best")
        ax.set_title(title(a, label), loc="left")
    else:
        cols = 3
        rows = -(-len(lines) // cols)
        fig, axes = plt.subplots(rows, cols, figsize=(13, 2.4 * rows + 1), sharex=True, sharey=True, squeeze=False)
        colors = line_colors(lines, spare_palette=False)
        for ax, line in zip(axes.flat, lines):
            for other in lines:
                if other != line:
                    draw(ax, df[df.line == other], color=GRID, lw=1)
            draw(ax, df[df.line == line], **mark_kw(colors[line]))
            ax.set_title(line, loc="left", fontsize=11)
            setup(ax)
            ax.set_xlabel(""), ax.set_ylabel("")
        for ax in list(axes.flat)[len(lines):]:
            ax.set_visible(False)
        setup(axes[-1][0])
        fig.supylabel(axes[-1][0].get_ylabel(), x=0.005, color=MUTED, fontsize=10)
        axes[-1][0].set_ylabel("")
        fig.suptitle(title(a, label), x=0.01, ha="left", fontsize=13, fontweight="bold")
        # links Platz fuer die gemeinsame y-Beschriftung, oben feste 0,9 Zoll fuer die zweizeilige Ueberschrift
        return save(fig, a, name, rect=(0.02, 0, 1, 1 - 0.9 / fig.get_figheight()))
    save(fig, a, name)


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
    ax.set_ylim(-0.6, len(df) - 0.4)
    ax.set_xlabel(f"Anteil Halte mit weniger als {a.schwelle} min Verspätung (%)")
    ax.grid(axis="y", visible=False)
    ax.set_title(title(a, f"Pünktlichkeit je Linie (< {a.schwelle} min)"), loc="left")
    save(fig, a, "puenktlichkeit")


def tagesgang(a) -> None:
    """Verspaetung je Zeitfenster des Betriebstags (ab 03:00). Gezeigt werden nur Fenster mit regulaerem Betrieb: an mindestens der
    Haelfte der Tage im Filter und mit mindestens 10 % der Halte eines ueblichen Fensters. So beginnt die Achse mit dem
    Betriebsbeginn, und einzelne Zuege oder Nachtzuege vom Wochenende ergeben kein eigenes Fenster."""
    w, p = where(a)
    iv = a.intervall
    bucket = f"(floor(extract(hour from {BTAG}) / {iv}) * {iv})::int"
    df = query(f"""select line, {bucket} b, avg(delay_s) / 60 mittel,
                          percentile_cont(%s) within group (order by delay_s) / 60 perz, count(*) n
                   from hvv_stop where {w} group by 1, 2 having count(*) >= %s order by 1, 2""", [a.perzentil / 100, *p, a.min_n])
    cover = query(f"select {bucket} b, count(distinct ({BTAG})::date) tage, count(*) n from hvv_stop where {w} group by 1", p)
    days = query(f"select count(distinct ({BTAG})::date) tage from hvv_stop where {w}", p).tage.iloc[0] if not cover.empty else 0
    regular = set(cover.b[(cover.tage >= days / 2) & (cover.n >= cover.n.median() * 0.1)])
    lines = top_lines(df, a)
    # fehlende Fenster einer Linie (die S2 faehrt nur in der Hauptverkehrszeit) als Luecke, nicht als durchgezogene Linie
    grid = pd.MultiIndex.from_product([lines, sorted(regular)], names=["line", "b"])
    df = df.set_index(["line", "b"]).reindex(grid).reset_index()
    df["x"] = df.b + iv / 2
    col = "perz" if a.wert == "perzentil" else "mittel"
    first, last = (min(regular), max(regular) + iv) if regular else (0, 24)
    clock = lambda h: f"{(h + DAY_START) % 24:02d}"

    def setup(ax):
        ticks = range(first, last + 1, 4 if len(lines) > len(SERIES) else max(iv, 2))  # Einzelfelder sind schmal
        ax.set_xticks(list(ticks), [f"{clock(h)}:00" for h in ticks])
        ax.set_xlim(first, last)  # Achse beginnt mit dem Betriebsbeginn
        ax.set_ylim(bottom=min(0, df[col].min()))
        ax.set_xlabel(f"Soll-Abfahrt, {iv}-h-Fenster (Betriebstag ab {DAY_START:02d}:00)")
        ax.set_ylabel(f"{a.perzentil}. Perzentil Verspätung (min)" if col == "perz" else "mittlere Verspätung (min)")

    # Punkte nur fuer die eigentliche Linie, nicht fuer die grauen Vergleichslinien der Einzelfelder (lw=1)
    line_chart(a, df, lines, lambda ax, d, **kw: ax.plot(d.x, d[col], **({} if "lw" in kw else {"marker": "o", "markersize": 5}), **kw),
               f"Verspätung im Tagesverlauf ({iv}-h-Fenster)", "tagesgang", setup)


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
    df["tag"] = pd.to_datetime(df.tag)

    def setup(ax):
        ax.set_ylabel(f"pünktlich (< {a.schwelle} min, %)")
        ax.xaxis.set_major_locator(matplotlib.dates.AutoDateLocator(minticks=3, maxticks=5))
        ax.xaxis.set_major_formatter(matplotlib.dates.DateFormatter("%d.%m."))

    line_chart(a, df, top_lines(df, a), lambda ax, d, **kw: ax.plot(d.tag, d.quote, **kw), "Pünktlichkeit je Tag", "verlauf", setup, (11, 5))


def verteilung(a) -> None:
    w, p = where(a)
    df = query(f"""select line, least(greatest(delay_s / 60, -2), %s) m, count(*) n from hvv_stop where {w}
                   group by 1, 2 order by 1, 2""", [a.max_min, *p])
    df["anteil"] = df.n / df.groupby("line").n.transform("sum") * 100

    def setup(ax):
        ax.set_yscale("log")
        ax.set_xlabel(f"Verspätung (min, ≥ {a.max_min} zusammengefasst)")
        ax.set_ylabel("Anteil der Halte (%, logarithmisch)")

    line_chart(a, df, top_lines(df, a), lambda ax, d, **kw: ax.plot(d.m, d.anteil, drawstyle="steps-mid", **kw),
               "Verteilung der Verspätungen", "verteilung", setup)


def ausfaelle(a) -> None:
    w, p = where(a, "hvv_event")
    df = query(f"""select line, count(*) n, sum(cancelled) ausfall, avg(cancelled) * 100 quote from hvv_event
                   where m = 'hvv_sweep_event' and {w} group by 1 having count(*) >= %s order by quote desc""", [*p, a.min_n])
    reasons = query(f"""select reason_text grund, count(*) n from hvv_event where m = 'hvv_sweep_event' and cancelled = 1
                        and coalesce(reason_text, '') <> '' and {w} group by 1 order by 2 desc limit 10""", p)
    if df.empty:
        sys.exit("Keine Daten fuer diesen Filter")
    ohne = int((df.ausfall == 0).sum())
    df = df[df.ausfall > 0]
    df = (df.head(a.top) if a.top else df).iloc[::-1]
    fig, ax = plt.subplots(figsize=(8, 0.22 * max(len(df), 14) + 2))
    ax.barh(df.line, df.quote, color=SERIES[7], height=0.7)
    ax.set_ylim(-0.6, len(df) - 0.4)
    ax.tick_params(axis="y", labelsize=8 if len(df) > 40 else 10)
    for y, (q, n) in enumerate(zip(df.quote, df.ausfall)):
        ax.text(q, y, f"  {q:.1f} % ({n:.0f})", va="center", fontsize=8, color=MUTED)
    ax.set_xlim(0, df.quote.max() * 1.35)
    ax.set_xlabel("ausgefallene Abfahrten (%)")
    ax.grid(axis="y", visible=False)
    ax.set_title(title(a, f"Ausfälle je Linie (Abfahrtstafeln), alle {len(df)} Linien mit Ausfall") + (f"\n{ohne} weitere Linien ohne Ausfall" if ohne else ""), loc="left")
    save(fig, a, "ausfaelle")
    reasons = reasons.iloc[::-1]
    fig, bx = plt.subplots(figsize=(9, 0.4 * len(reasons) + 1.6))
    bx.barh([g[:60] for g in reasons.grund], reasons.n, color=SERIES[6], height=0.7)
    bx.set_xlabel("Anzahl Ausfälle")
    bx.grid(axis="y", visible=False)
    bx.set_title(title(a, "Häufigste Ausfallgründe (nur Ausfälle mit Angabe)"), loc="left")
    save(fig, a, "ausfaelle-gruende")


def top_lines(df: pd.DataFrame, a) -> list[str]:
    if df.empty:
        sys.exit("Keine Daten fuer diesen Filter")
    if a.linie:
        missing = [l for l in a.linie if l not in set(df.line)]
        if missing:
            print(f"Ohne Daten fuer diesen Filter: {', '.join(missing)}", file=sys.stderr)
        return [l for l in a.linie if l not in missing]
    lines = df.groupby("line").n.sum()
    return sorted((lines.nlargest(a.top) if a.top else lines).index, key=line_order)


def line_order(line: str) -> tuple:
    """S1, S2, ..., U1, ..., X3, X22, RE5, RB31, 5: Buchstaben, dann Zahl numerisch."""
    head = line.rstrip("0123456789")
    tail = line[len(head):]
    return (head == "", head, int(tail) if tail else 0)


ANALYSEN = {
    "puenktlichkeit": (puenktlichkeit, "Pünktlichkeitsquote je Linie (Balken)"),
    "tagesgang": (tagesgang, "mittlere Verspätung oder Perzentil je Stunde, je Linie"),
    "heatmap": (heatmap, "Verspätung nach Wochentag x Stunde"),
    "haltestellen": (haltestellen, "Haltestellen mit der höchsten mittleren Verspätung"),
    "verlauf": (verlauf, "Pünktlichkeit je Tag über die Zeit, je Linie"),
    "verteilung": (verteilung, "Histogramm der Verspätungen je Linie"),
    "ausfaelle": (ausfaelle, "Ausfallquote je Linie und häufigste Gründe (hvv_sweep_event)"),
}
MODES = {"S": "S-Bahn", "U": "U-Bahn", "X": "X-Busse", "R": "RE/RB", "B": "Bus 5", "F": "Fähren"}
MODE_LINE = {"S": r"S\d", "U": r"U\d", "X": r"X\d", "R": r"R[EB]\d"}  # Ausfaelle: Verkehrsart aus dem Liniennamen
KATEGORIEN = {"S": "s-bahn", "U": "u-bahn", "R": "regional"}  # Ordner unter analyse/diagramme/
EXTRA = {("S", "tagesgang"): ["--wochentage", "1", "2", "3", "4", "5"]}  # Sonderwuensche je Kategorie und Analyse
REPO_DIR = Path(__file__).resolve().parent / "diagramme"


def alle(a) -> None:
    """Jede Analyse einmal je Kategorie nach analyse/diagramme/<kategorie>/, dazu eine README mit allen Bildern (fuer GitHub)."""
    ziel = Path(a.ziel)
    span = [*(["--von", a.von] if a.von else []), *(["--bis", a.bis] if a.bis else [])]
    toc = ["# Auswertungen der Sammler-Daten", "",
           f"Erzeugt mit `python3 analyse/auswertung.py alle`{' ' + ' '.join(span) if span else ''} am "
           f"{pd.Timestamp.now(tz='Europe/Berlin'):%d.%m.%Y %H:%M}. Alle Linien der Kategorie, Pünktlichkeit = weniger als 3 min Verspätung.", ""]
    for mode in a.kategorien:
        out = ziel / KATEGORIEN[mode]
        out.mkdir(parents=True, exist_ok=True)
        toc += [f"## {MODES[mode]}", ""]
        for name in ANALYSEN:
            if name == "ausfaelle" and mode not in MODE_LINE:
                continue
            try:
                main([name, "--mode", mode, "--out", str(out / f"{name}.png"), "--dpi", str(a.dpi), *span, *EXTRA.get((mode, name), [])])
            except SystemExit as exc:  # keine Daten fuer diese Kategorie: die anderen Bilder trotzdem erzeugen
                print(f"{MODES[mode]} {name}: {exc}", file=sys.stderr)
                (out / f"{name}.png").unlink(missing_ok=True)
            for png in (out / f"{name}.png", out / f"{name}-gruende.png"):
                if png.exists():
                    toc += [f"![{MODES[mode]}: {png.stem}]({KATEGORIEN[mode]}/{png.name})", ""]
    (ziel / "README.md").write_text("\n".join(toc))
    print(ziel / "README.md")


def main(argv=None) -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="analyse", required=True)
    p = sub.add_parser("alle", help="alle Analysen je Kategorie (S-Bahn, U-Bahn, RE/RB) nach analyse/diagramme/ fuer das Repo")
    p.add_argument("--kategorien", nargs="+", choices=KATEGORIEN, default=list(KATEGORIEN))
    p.add_argument("--ziel", default=str(REPO_DIR))
    p.add_argument("--von")
    p.add_argument("--bis")
    p.add_argument("--dpi", type=int, default=110, help="kleiner als bei Einzelbildern, damit das Repo nicht schnell waechst")
    for name, (_, help_) in ANALYSEN.items():
        p = sub.add_parser(name, help=help_)
        p.add_argument("--linie", nargs="+", help="z. B. S5 U3 X30")
        p.add_argument("--von", help="Datum JJJJ-MM-TT (Ortszeit, einschliesslich)")
        p.add_argument("--bis", help="Datum JJJJ-MM-TT (einschliesslich)")
        p.add_argument("--wochentage", nargs="+", type=int, choices=range(1, 8), metavar="1-7", help="1 = Mo … 7 = So, z. B. 1 2 3 4 5")
        p.add_argument("--stunden", nargs=2, type=int, metavar=("VON", "BIS"), help="Stunden der Soll-Zeit, z. B. 6 9 fuer den Berufsverkehr")
        p.add_argument("--top", type=int, help="nur die N Linien/Haltestellen mit den meisten Daten bzw. schlechtesten Werten (Standard: alle Linien)")
        p.add_argument("--min-n", type=int, default=50, help="Gruppen mit weniger Halten weglassen (Standard 50)")
        p.add_argument("--out", help="Zieldatei statt analyse/ausgabe/<analyse>.png")
        p.add_argument("--dpi", type=int, default=150)
        if name == "ausfaelle":
            p.add_argument("--mode", nargs="+", choices=MODE_LINE, help="Verkehrsart am Liniennamen: " + ", ".join(f"{k} = {MODES[k]}" for k in MODE_LINE))
        else:
            p.add_argument("--mode", nargs="+", choices=MODES, default=["S", "U"], help=", ".join(f"{k} = {v}" for k, v in MODES.items()) + " (Standard S U)")
            p.add_argument("--richtung", nargs="+", help="Fahrtziel wie in der Datenbank, z. B. Stade")
            p.add_argument("--station", nargs="+", help="Haltestelle(n), z. B. 'Hamburg Hbf'")
            p.add_argument("--kind", nargs="+", default=["departure"], help="departure/arrival (Standard departure)")
            p.add_argument("--schwelle", type=int, default=3, help="ab so vielen Minuten gilt ein Halt als verspätet (Standard 3)")
        if name == "tagesgang":
            p.add_argument("--intervall", type=int, default=1, choices=[1, 2, 3, 4, 6], help="Stunden je Zeitfenster (Standard 1)")
        if name in ("tagesgang", "heatmap"):
            p.add_argument("--wert", choices=["mittel", "perzentil", "anteil"], default="mittel",
                           help="mittel, perzentil (nur tagesgang) oder anteil verspäteter Halte (nur heatmap)")
            p.add_argument("--perzentil", type=int, default=90)
        if name == "verteilung":
            p.add_argument("--max-min", type=int, default=20)
    a = ap.parse_args(argv)
    (alle if a.analyse == "alle" else ANALYSEN[a.analyse][0])(a)


if __name__ == "__main__":
    main()
