#!/usr/bin/env python3
"""Draw the app icons (crescent moon over a staff with the opening arpeggio)."""
import os
from PIL import Image, ImageDraw, ImageFilter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "icons")
S = 1024


def draw(maskable=False):
    img = Image.new("RGB", (S, S), "#0A3939")
    px = img.load()
    top, bot = (26, 150, 148), (10, 57, 57)
    for y in range(S):
        t = y / (S - 1)
        c = tuple(int(top[i] * (1 - t) + bot[i] * t) for i in range(3))
        for x in range(S):
            px[x, y] = c
    # glow behind the moon
    glow = Image.new("L", (S, S), 0)
    gd = ImageDraw.Draw(glow)
    cx, cy, r = 480, 360, 235
    if maskable:
        cx, cy, r = 490, 430, 205
    gd.ellipse([cx - r * 1.5, cy - r * 1.5, cx + r * 1.5, cy + r * 1.5], fill=120)
    glow = glow.filter(ImageFilter.GaussianBlur(110))
    gold = Image.new("RGB", (S, S), (141, 207, 205))
    img = Image.composite(gold, img, glow.point(lambda v: int(v * 0.22)))
    # crescent
    moon = Image.new("L", (S, S), 0)
    md = ImageDraw.Draw(moon)
    md.ellipse([cx - r, cy - r, cx + r, cy + r], fill=255)
    off = int(r * 0.55)
    md.ellipse([cx - r + off, cy - r - int(off * 0.55), cx + r + off, cy + r - int(off * 0.55)], fill=0)
    moon = moon.filter(ImageFilter.GaussianBlur(1.5))
    img.paste((242, 181, 42), mask=moon)
    # staff + arpeggio (G#, C#, E)
    d = ImageDraw.Draw(img)
    x0, x1 = (190, 834) if not maskable else (250, 774)
    base = 760 if not maskable else 720
    gap = 30 if not maskable else 24
    for i in range(5):
        y = base - i * gap
        d.line([x0, y, x1, y], fill=(141, 207, 205), width=6 if not maskable else 5)
    heads = [(0.30, -0.5), (0.52, 1.0), (0.74, 2.0)]  # x fraction, staff step (in gaps)
    hr = gap * 0.62
    for fx, step in heads:
        x = x0 + (x1 - x0) * fx
        y = base - (step + 0.5) * gap
        d.ellipse([x - hr * 1.25, y - hr, x + hr * 1.25, y + hr], fill=(241, 245, 245))
        d.line([x + hr * 1.15, y, x + hr * 1.15, y - gap * 3.2], fill=(241, 245, 245), width=8 if not maskable else 6)
    # triplet beam
    bx0 = x0 + (x1 - x0) * 0.30 + hr * 1.15
    bx1 = x0 + (x1 - x0) * 0.74 + hr * 1.15
    by0 = base - (-0.5 + 0.5) * gap - gap * 3.2
    by1 = base - (2.0 + 0.5) * gap - gap * 3.2
    d.polygon([(bx0 - 4, by0), (bx1 + 4, by1), (bx1 + 4, by1 + 22), (bx0 - 4, by0 + 22)], fill=(241, 245, 245))
    return img


def main():
    os.makedirs(OUT, exist_ok=True)
    base = draw()
    for size, name in [(512, "icon-512.png"), (192, "icon-192.png"), (180, "apple-touch-icon.png")]:
        base.resize((size, size), Image.LANCZOS).save(os.path.join(OUT, name), optimize=True)
    draw(maskable=True).resize((512, 512), Image.LANCZOS).save(os.path.join(OUT, "icon-maskable-512.png"), optimize=True)


if __name__ == "__main__":
    main()
