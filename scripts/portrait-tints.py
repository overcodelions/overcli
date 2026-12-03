#!/usr/bin/env python3
"""Work out the colour each worker portrait sits on, and write it for the app.

    python3 scripts/portrait-tints.py ../overcli-avatars/dist [--sheet out.png] [--slack dir]
    (npm run portraits:tints)

Reads the 512px portraits from an overcli-avatars checkout and writes
src/shared/flows/portraitTints.ts. Run it after adding portraits there.
Needs Pillow, as the avatars build does.

For each portrait:
  - Colour: one of a few muted blues and greys (blue, steel, indigo,
    slate, grey). The one nearest the complement of its clothes' colour (or
    its hair's, when the clothes are black, grey or white) that's well clear
    of that colour; plain clothes and hair get one by a hash of the id.
  - Lightness: against the hair. Dark hair sits on a light ground, light hair
    (white, silver, blonde, a bald head) on a deeper one, so the head stands out.
  - A small, steady shift by the id, so no two portraits are the same.

`--sheet` also draws every portrait on its colour, to look at before keeping.
`--slack` writes Slack's copy of each: cropped to the face and on its colour,
as a solid 256px PNG (Slack shows a see-through icon on white). The npm script
writes them into the avatars repo's dist/slack; they go live with its next tag,
which SLACK_PORTRAIT_BASE in src/shared/flows/avatars.ts then names.
"""

import colorsys
import glob
import math
import os
import sys

from PIL import Image, ImageDraw


OUT = os.path.join(os.path.dirname(__file__), '..', 'src', 'shared', 'flows', 'portraitTints.ts')


def fnv(s):
    x = 2166136261
    for ch in s:
        x = ((x ^ ord(ch)) * 16777619) & 0xFFFFFFFF
    return x


def region_hue(im, top, bottom, min_s):
    """Saturation-weighted mean hue of the opaque pixels in a band, and how much colour there is."""
    w, h = im.size
    x = y = wsum = 0.0
    n = 0
    for yy in range(int(h * top), int(h * bottom), 3):
        for xx in range(0, w, 3):
            r, g, b, a = im.getpixel((xx, yy))
            if a < 200:
                continue
            n += 1
            hh, s, v = colorsys.rgb_to_hsv(r / 255, g / 255, b / 255)
            if s < min_s or v < 0.10:
                continue
            wt = s * min(1.0, v * 2)
            x += wt * math.cos(2 * math.pi * hh)
            y += wt * math.sin(2 * math.pi * hh)
            wsum += wt
    hue = (math.atan2(y, x) / (2 * math.pi)) % 1 * 360 if wsum else None
    return hue, wsum / max(n, 1)


def lightness(im, top, bottom):
    w, h = im.size
    s = n = 0
    for yy in range(int(h * top), int(h * bottom), 6):
        for xx in range(0, w, 6):
            r, g, b, a = im.getpixel((xx, yy))
            if a > 200:
                s += (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
                n += 1
    return s / max(n, 1)


# Muted blues and greys only: a work tool's faces, not a sweet shop. Hue and
# saturation per family; the hair sets the lightness.
FAMILIES = [
    # Hues kept between about 206 and 242 (with the shift below): anything
    # lower reads as green or teal, light or dark.
    ('blue', 216, 0.28),
    ('steel', 212, 0.16),
    ('indigo', 234, 0.18),
    ('slate', 224, 0.10),
    ('grey', 220, 0.03),
]


# Head against ground, as a contrast ratio of relative luminance.
MIN_CONTRAST = 2.6


def luminance(r, g, b):
    def lin(c):
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)


def contrast(a, b):
    # `b` is a perceptual lightness (0..1); turn it into luminance first.
    b_lum = ((b + 0.055) / 1.055) ** 2.4 if b > 0.04045 else b / 12.92
    hi, lo = max(a, b_lum), min(a, b_lum)
    return (hi + 0.05) / (lo + 0.05)


def hue_gap(a, b):
    d = abs(a - b) % 360
    return min(d, 360 - d)


def tints(paths):
    out = {}
    for p in sorted(paths):
        pid = os.path.basename(p).rsplit('.', 1)[0]
        im = Image.open(p).convert('RGBA')
        clothes, clothes_share = region_hue(im, 0.74, 0.98, 0.15)
        hair, hair_share = region_hue(im, 0.04, 0.30, 0.30)
        # The colour to stay away from: the clothes', else the hair's.
        avoid = clothes if clothes is not None and clothes_share > 0.10 else (hair if hair is not None and hair_share > 0.18 else None)
        h = fnv(pid)
        if avoid is None:
            # Plain clothes and hair: any family, spread by id.
            name, hue, sat = FAMILIES[h % len(FAMILIES)]
        else:
            # The family nearest the complement that's well clear of it.
            comp = (avoid + 180) % 360
            clear = [f for f in FAMILIES if f[2] < 0.12 or hue_gap(f[1], avoid) >= 50] or FAMILIES
            name, hue, sat = min(clear, key=lambda f: (hue_gap(f[1], comp), f[0]))
            # Several faces land on the same family: share them out a little.
            if h % 3 == 0:
                alt = [f for f in clear if f[0] != name]
                if alt:
                    name, hue, sat = alt[h % len(alt)]
        # Contrast with the whole head (hair and face): clearly light behind a
        # darker head, clearly deep behind a lighter one, never in between.
        head = lightness(im, 0.04, 0.55)
        light_ground = head < 0.48
        lit = 0.74 if light_ground else 0.30
        # A face of its own within the family, so no two are the same.
        hue = (hue + ((h >> 4) % 13) - 6) % 360
        lit += (((h >> 8) % 7) - 3) * 0.008
        sat = min(0.40, sat + 0.06)
        # Then make sure: push further from the head until they're far apart.
        for _ in range(8):
            r, g, b = colorsys.hls_to_rgb(hue / 360, lit, sat)
            if contrast(luminance(r, g, b), head) >= MIN_CONTRAST:
                break
            lit = min(0.86, lit + 0.03) if light_ground else max(0.18, lit - 0.03)
        # Unique: a colour already taken moves a little further from the
        # head, one small step at a time, in id order so reruns agree.
        for _ in range(40):
            r, g, b = colorsys.hls_to_rgb(hue / 360, lit, sat)
            colour = '#%02x%02x%02x' % (round(r * 255), round(g * 255), round(b * 255))
            if colour not in out.values():
                break
            lit = min(0.88, lit + 0.012) if light_ground else max(0.16, lit - 0.012)
        out[pid] = colour
    return out


def sheet(paths, colours, path):
    cell, cols = 160, 6
    rows = (len(paths) + cols - 1) // cols
    img = Image.new('RGB', (cols * cell, rows * (cell + 18)), (28, 28, 33))
    d = ImageDraw.Draw(img)
    for i, p in enumerate(sorted(paths)):
        pid = os.path.basename(p).rsplit('.', 1)[0]
        x, y = (i % cols) * cell, (i // cols) * (cell + 18)
        face = Image.open(p).convert('RGBA').resize((cell - 20, cell - 20))
        mask = Image.new('L', face.size, 0)
        ImageDraw.Draw(mask).ellipse((0, 0, face.size[0] - 1, face.size[1] - 1), fill=255)
        img.paste(Image.alpha_composite(Image.new('RGBA', face.size, colours[pid]), face), (x + 10, y + 6), mask)
        d.text((x + 10, y + cell - 8), pid[:22], fill=(200, 200, 210))
    img.save(path)


def main(argv):
    if not argv or argv[0].startswith('-'):
        sys.exit('usage: portrait-tints.py <overcli-avatars/dist> [--sheet out.png]')
    paths = glob.glob(os.path.join(argv[0], '512', '*.png'))
    if not paths:
        sys.exit(f'no portraits under {argv[0]}/512')
    colours = tints(paths)
    if len(set(colours.values())) != len(colours):
        sys.exit('two portraits came out the same colour; adjust FAMILIES or the shift')
    lines = [
        '// Generated by scripts/portrait-tints.py from the overcli-avatars portraits.',
        "// Don't edit by hand: after adding portraits, run `npm run portraits:tints`.",
        '//',
        '// The colour each portrait sits on: a muted blue, steel, indigo,',
        "// slate or grey clear of its clothes' colour, light behind dark hair and",
        '// deeper behind light hair. See the script.',
        '',
        'export const PORTRAIT_TINTS: Readonly<Record<string, string>> = {',
        *[f"  '{pid}': '{colours[pid]}'," for pid in sorted(colours)],
        '};',
        '',
    ]
    with open(OUT, 'w') as f:
        f.write('\n'.join(lines))
    print(f'wrote {len(colours)} portrait colours to {os.path.relpath(OUT)}')
    if '--sheet' in argv:
        sheet(paths, colours, argv[argv.index('--sheet') + 1])
    if '--slack' in argv:
        slack(paths, colours, argv[argv.index('--slack') + 1])


def face_box(im):
    """A square on the head: Slack shows an icon small, so the face should fill it."""
    w, h = im.size
    alpha = im.split()[3].point(lambda v: 255 if v > 200 else 0)
    top = alpha.getbbox()[1]
    band = alpha.crop((0, top, w, top + int(h * 0.30))).getbbox()
    cx = (band[0] + band[2]) / 2 if band else w / 2
    # Tight, with only a sliver above the hair, so the head sits high like a
    # profile photo; the tallest hair may lose a little at the very top.
    side = int(h * 0.68)
    y0 = max(0, top - int(side * 0.02))
    x0 = int(max(0, min(w - side, cx - side / 2)))
    return (x0, y0, x0 + side, min(h, y0 + side))


def slack(paths, colours, out_dir):
    """Slack's icon for each portrait: cropped to the face, on its own colour.
    Slack can't draw a colour behind a see-through picture (it shows white),
    so this one is solid. 256px PNGs, the size Slack asks for."""
    os.makedirs(out_dir, exist_ok=True)
    for p in sorted(paths):
        pid = os.path.basename(p).rsplit('.', 1)[0]
        im = Image.open(p).convert('RGBA')
        face = im.crop(face_box(im)).resize((256, 256), Image.LANCZOS)
        tile = Image.alpha_composite(Image.new('RGBA', face.size, colours[pid]), face).convert('RGB')
        tile.save(os.path.join(out_dir, pid + '.png'), optimize=True)
    print(f'wrote {len(paths)} Slack icons to {out_dir}')


if __name__ == '__main__':
    main(sys.argv[1:])
