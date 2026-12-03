"""Prepare the user-supplied ribbon, preserving alpha and removing green speckle.

Usage: python3 scripts/prepare-liquid-accent.py /path/to/source.png
No inferred transparency or image generation; the original is preserved.
"""
from pathlib import Path
import sys
from PIL import Image, ImageOps

root = Path(__file__).resolve().parents[1]
source = Image.open(sys.argv[1]).convert("RGBA")
alpha = source.getchannel("A")
if alpha.getextrema()[0] != 0:
    raise SystemExit("Expected genuine transparency; refusing to guess a mask")
bounds = alpha.point(lambda a: 255 if a > 24 else 0).getbbox()
if bounds is None:
    raise SystemExit("Empty source")
source = source.crop(bounds)
muted = ImageOps.grayscale(source).convert("RGBA")
muted.putalpha(source.getchannel("A"))
muted.thumbnail((640, 240), Image.Resampling.LANCZOS)
for target in [
    root / "web/public/assets/liquid-ribbon.png",
    root / "mobile/composeApp/src/commonMain/composeResources/drawable/liquid_ribbon.png",
]:
    target.parent.mkdir(parents=True, exist_ok=True)
    muted.save(target, optimize=True)
    print(f"{target.relative_to(root)}: {muted.size}")
