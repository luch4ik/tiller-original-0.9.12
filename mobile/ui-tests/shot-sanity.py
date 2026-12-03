#!/usr/bin/env python3
"""Screenshot sanity: a near-uniform screenshot means a blank/black screen
made it through a flow that 'passed' (assertions can all sit on cached
semantics while the surface renders nothing). Flag any PNG whose pixel
spread is tiny."""
import sys
from pathlib import Path

from PIL import Image, ImageStat

out = Path(sys.argv[1] if len(sys.argv) > 1 else '.')
pngs = sorted(out.glob('*.png'))
if not pngs:
    print(f'shot-sanity: no screenshots in {out}')
    sys.exit(0)

bad = 0
for png in pngs:
    img = Image.open(png).convert('L').resize((108, 234))
    spread = ImageStat.Stat(img).stddev[0]
    if spread < 6.0:
        print(f'  BAD {png.name}: near-uniform (stddev {spread:.1f}) — blank screen?')
        bad += 1
print(f'shot-sanity: {bad} suspicious of {len(pngs)}')
sys.exit(1 if bad else 0)
