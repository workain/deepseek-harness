#!/usr/bin/env python3
"""Rasterize the Workain PNG icons from the geometry in brand.json (the same numbers generate.mjs turns
into SVG), with Pillow, 8x supersampled. Outputs are committed under ../assets.

    PYTHONPATH=<dir with Pillow> python3 -I workain/branding/tools/render_png.py

apple-touch-icon.png 180 and icon-maskable-512.png are full-bleed squares (the platform applies its own
mask; the maskable W and bars sit inside the 80% safe circle); icon-192.png and icon-512.png are the
rounded tile on transparency.
"""
import json
import os
import sys
from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
BRAND = json.load(open(os.path.join(ROOT, "brand.json"), encoding="utf-8"))
LOGO = BRAND["logo"]
COLORS = BRAND["colors"]
G = LOGO["grid"]
SS = 8


def hexrgb(value):
    value = value.lstrip("#")
    return tuple(int(value[i:i + 2], 16) for i in (0, 2, 4)) + (255,)


def transform(scale):
    xs = [p[0] for p in LOGO["w"]]
    ys = [p[1] for p in LOGO["w"]]
    cx = (min(xs) + max(xs)) / 2
    cy = (min(ys) + max(ys)) / 2
    return lambda x, y, about_y=cy: (G / 2 + (x - cx) * scale, G / 2 + (y - about_y) * scale)


def render(size, radius, scale, bars, transparent_corners):
    k = size * SS / G
    img = Image.new("RGBA", (size * SS, size * SS), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    box = [0, 0, size * SS - 1, size * SS - 1]
    if transparent_corners and radius:
        d.rounded_rectangle(box, radius=radius * k, fill=hexrgb(COLORS["tile"]))
    else:
        d.rectangle(box, fill=hexrgb(COLORS["tile"]))
    t = transform(scale)
    d.polygon([tuple(v * k for v in t(x, y)) for x, y in LOGO["w"]], fill=hexrgb(COLORS["mark"]))
    if bars:
        # Bars scale about the grid centre together with the W (same transform as the W's box centre in x;
        # vertically about the grid centre, which the operator's layout is symmetric around).
        for bar in LOGO["bars"]:
            x0, y0 = t(bar["x"], bar["y"], G / 2)
            x1, y1 = t(bar["x"] + bar["width"], bar["y"] + bar["height"], G / 2)
            d.rounded_rectangle([x0 * k, y0 * k, x1 * k, y1 * k], radius=(y1 - y0) * k / 2, fill=hexrgb(COLORS["bar"]))
    return img.resize((size, size), Image.LANCZOS)


def main():
    out = os.path.join(ROOT, "assets")
    jobs = {
        "apple-touch-icon.png": render(180, 0, 1.0, True, False),
        "icon-192.png": render(192, LOGO["tileRadius"], 1.0, True, True),
        "icon-512.png": render(512, LOGO["tileRadius"], 1.0, True, True),
        "icon-maskable-512.png": render(512, 0, LOGO["maskableScale"], True, False),
    }
    for name, img in jobs.items():
        img.save(os.path.join(out, name), optimize=True)
        print("wrote", os.path.relpath(os.path.join(out, name)))


if __name__ == "__main__":
    sys.exit(main())
