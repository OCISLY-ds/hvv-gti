import json
import unittest
from io import BytesIO
from pathlib import Path
from unittest import mock

from PIL import Image

from hvv_gti.planer import rastertiles as rt


def rt_var(n: int) -> bytearray:
    out = bytearray()
    while True:
        out.append((n & 0x7F) | (0x80 if n > 0x7F else 0))
        n >>= 7
        if not n:
            return out


def pb(field: int, value) -> bytes:
    if isinstance(value, int):
        return bytes(rt_var(field << 3) + rt_var(value))
    return bytes(rt_var(field << 3 | 2) + rt_var(len(value))) + value


def zig(n: int) -> int:
    return (n << 1) ^ (n >> 63)


def water_tile() -> bytes:
    """Eine Ebene "water" mit einem Quadrat ueber die linke Haelfte der Kachel."""
    geometry = [1 << 3 | 1, zig(0), zig(0), 3 << 3 | 2, zig(2048), zig(0), zig(0), zig(4096), zig(-2048), zig(0), 7 | 1 << 3]
    feature = pb(3, 3) + pb(4, b"".join(bytes(rt_var(v)) for v in geometry))
    return pb(3, pb(1, b"water") + pb(2, feature) + pb(5, 4096))


class RasterTilesTests(unittest.TestCase):
    def test_hilbert_ids(self):
        self.assertEqual([rt.tile_id(0, 0, 0), rt.tile_id(1, 0, 0), rt.tile_id(1, 0, 1), rt.tile_id(1, 1, 1), rt.tile_id(1, 1, 0)], [0, 1, 2, 3, 4])

    def test_decode_and_draw(self):
        layers = rt.decode_tile(water_tile())
        extent, feats = layers["water"]
        self.assertEqual((extent, feats[0]["type"], len(feats[0]["geom"])), (4096, 3, 1))
        rail = json.dumps({"features": []}).encode()
        with mock.patch.object(rt, "PMTiles") as source:
            source.return_value.max_zoom = 14
            source.return_value.tile.return_value = water_tile()
            tiles = rt.RasterTiles(Path("x"), lambda: ("v", "e", rail, b""))
            png = tiles.png(10, 5, 5)
        image = Image.open(BytesIO(png)).convert("RGB")
        self.assertEqual(image.size, (256, 256))
        self.assertEqual(image.getpixel((30, 128)), (0xA9, 0xD3, 0xF0))  # Wasser links
        self.assertEqual(image.getpixel((230, 128)), (0xF2, 0xEF, 0xE9))  # Hintergrund rechts
        self.assertIsNone(tiles.png(40, 0, 0))


if __name__ == "__main__":
    unittest.main()
