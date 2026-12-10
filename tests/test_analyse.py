import argparse
import importlib.util
import unittest
from pathlib import Path

HAVE = all(importlib.util.find_spec(m) for m in ("pandas", "matplotlib", "psycopg"))


def load():
    spec = importlib.util.spec_from_file_location("auswertung", Path(__file__).resolve().parent.parent / "analyse" / "auswertung.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@unittest.skipUnless(HAVE, "pandas/matplotlib/psycopg fehlen (nur fuer analyse/ noetig)")
class WhereTest(unittest.TestCase):
    def test_filters_become_parameters(self):
        mod = load()
        a = argparse.Namespace(mode=["S"], linie=["S5"], richtung=None, station=None, kind=["departure"], von="2026-11-01", bis=None,
                               wochentage=[1, 5], stunden=[6, 9])
        sql, params = mod.where(a)
        self.assertEqual(sql.count("%s"), len(params))
        self.assertEqual(params, [["S"], ["S5"], ["departure"], "2026-11-01", [1, 5], 6, 9])
        self.assertNotIn("S5", sql)  # Werte nie im SQL-Text

    def test_cancellations_filter_mode_by_line_name(self):
        mod = load()
        a = argparse.Namespace(mode=["R"], linie=None, von=None, bis=None, wochentage=None, stunden=None)
        sql, params = mod.where(a, "hvv_event")
        self.assertEqual(sql, "true and line ~ %s")
        self.assertRegex("RE5", params[0])
        self.assertRegex("RB31", params[0])
        self.assertNotRegex("S5", params[0])

    def test_real_line_colors_and_outline_for_light_ones(self):
        mod = load()
        colors = mod.line_colors(["S1", "U3", "RE5"])
        if (mod.ROOT / "data" / "icons" / "S1.svg").exists():  # Icons liegen nicht in Git
            self.assertEqual(colors["S1"], "#1a962b")
            self.assertEqual(colors["RE5"], mod.SERIES[0])  # RE-Icons haben keine Farbe: erste Farbe der Reihenpalette
        self.assertIn("path_effects", mod.mark_kw("#ffdd00"))  # gelbe U3 bekommt eine Kontur
        self.assertNotIn("path_effects", mod.mark_kw("#1a962b"))

    def test_lines_sort_like_the_network(self):
        mod = load()
        self.assertEqual(sorted(["U1", "S11", "5", "S2", "X3", "RE5", "X22", "S1"], key=mod.line_order), ["RE5", "S1", "S2", "S11", "U1", "X3", "X22", "5"])


if __name__ == "__main__":
    unittest.main()


@unittest.skipUnless(HAVE, "pandas/matplotlib/psycopg fehlen (nur fuer analyse/ noetig)")
class QualitaetsmonitorTest(unittest.TestCase):
    PAGE = (
        """<div class="c-chart js-teaser-chart" id="a" data-options='{&quot;title&quot;:{&quot;text&quot;:&quot;Pünktlichkeit S-Bahn - gesamtes Liniennetz&quot;},"""
        """&quot;xAxis&quot;:{&quot;categories&quot;:[&quot;2026-Mrz&quot;,&quot;2026-Dez&quot;]},&quot;series&quot;:[{&quot;name&quot;:&quot;3-Min-Grenze&quot;,&quot;data&quot;:[94.3,{&quot;y&quot;:93.0}]},"""
        """{&quot;name&quot;:&quot;6-Min-Grenze&quot;,&quot;data&quot;:[98.3,98.1]}]}'></div>"""
        """<div class="c-chart js-teaser-chart" id="b" data-options='{&quot;title&quot;:{&quot;text&quot;:&quot;Pünktlichkeit S-Bahn - einzelne Linien&quot;},&quot;subtitle&quot;:{&quot;text&quot;:&quot;6-Min-Grenze&quot;},"""
        """&quot;xAxis&quot;:{&quot;categories&quot;:[&quot;2026-Mrz&quot;,&quot;2026-Dez&quot;]},&quot;series&quot;:[{&quot;name&quot;:&quot;S7&quot;,&quot;data&quot;:[0,98.7]}]}'></div>"""
    )

    def test_parse_months_lines_and_missing_values(self):
        import sys

        sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "analyse"))
        import qualitaetsmonitor

        rows = {(r["kennzahl"], r["zeitraum"], r["linie"]): r["wert"] for r in qualitaetsmonitor.parse(self.PAGE, "2026-12-10")}
        self.assertEqual(rows[("puenktlich_3min", "2026-03", "Netz")], 94.3)
        self.assertEqual(rows[("puenktlich_3min", "2026-12", "Netz")], 93.0)  # Punkt mit Kommentar: {"y": ...}
        self.assertEqual(rows[("puenktlich_6min", "2026-12", "Netz")], 98.1)
        self.assertEqual(rows[("puenktlich_6min", "2026-12", "S7")], 98.7)
        self.assertNotIn(("puenktlich_6min", "2026-03", "S7"), rows)  # 0 = Linie fuhr nicht
