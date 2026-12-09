#!/usr/bin/env python3
"""Workain 'agent is running' indicator (harness-control#2368): an animated alpha mask of the W that
replaces upstream's running-whale@2x.png. Same container as upstream: 28x28 LA APNG, 60 frames x 50 ms,
looping forever. The chat paints it with currentColor through CSS `mask`, so only alpha matters.

    PYTHONPATH=<dir with Pillow> python3 -I workain/branding/tools/render_running.py
"""
import json, math, os
from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
brand = json.load(open(os.path.join(HERE, 'brand.json')))
poly = brand['logo']['w']
xs = [p[0] for p in poly]; ys = [p[1] for p in poly]
cx, cy = (min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2
span = max(max(xs) - min(xs), max(ys) - min(ys))
SIZE, SS, FRAMES, MS = 28, 8, 60, 50

frames = []
for i in range(FRAMES):
    t = i / FRAMES
    pulse = 0.5 - 0.5 * math.cos(2 * math.pi * t)        # 0 -> 1 -> 0
    scale = (0.80 + 0.08 * pulse) * SIZE * SS / span      # breathe 80% -> 88% of the box
    alpha = int(round(255 * (0.45 + 0.55 * pulse)))       # fade 45% -> 100%
    big = Image.new('LA', (SIZE * SS, SIZE * SS), (0, 0))
    d = ImageDraw.Draw(big)
    pts = [((x - cx) * scale + SIZE * SS / 2, (y - cy) * scale + SIZE * SS / 2) for x, y in poly]
    d.polygon(pts, fill=(0, alpha))
    frames.append(big.resize((SIZE, SIZE), Image.LANCZOS))

out = os.path.join(HERE, 'assets', 'running-w@2x.png')
frames[0].save(out, save_all=True, append_images=frames[1:], duration=MS, loop=0, disposal=1, blend=0, default_image=False)
print('wrote', out)
