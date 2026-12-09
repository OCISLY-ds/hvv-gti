import argparse
import importlib.util
import unittest
from pathlib import Path

HAVE = all(importlib.util.find_spec(m) for m in ("pandas", "matplotlib", "psycopg"))


@unittest.skipUnless(HAVE, "pandas/matplotlib/psycopg fehlen (nur fuer analyse/ noetig)")
class WhereTest(unittest.TestCase):
    def test_filters_become_parameters(self):
        spec = importlib.util.spec_from_file_location("auswertung", Path(__file__).resolve().parent.parent / "analyse" / "auswertung.py")
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        a = argparse.Namespace(mode=["S"], linie=["S5"], richtung=None, station=None, kind=["departure"], von="2026-11-01", bis=None,
                               wochentage=[1, 5], stunden=[6, 9])
        sql, params = mod.where(a)
        self.assertEqual(sql.count("%s"), len(params))
        self.assertEqual(params, [["S"], ["S5"], ["departure"], "2026-11-01", [1, 5], 6, 9])
        self.assertNotIn("S5", sql)  # Werte nie im SQL-Text


if __name__ == "__main__":
    unittest.main()
