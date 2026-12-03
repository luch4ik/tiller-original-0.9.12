"""Render the native launcher assets from the shared, monochrome helm vector."""
import json
from pathlib import Path

import cairosvg
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
SOURCE = Path(__file__).with_name("helm.svg")


def render(destination, size):
    destination.parent.mkdir(parents=True, exist_ok=True)
    cairosvg.svg2png(url=str(SOURCE), write_to=str(destination), output_width=size, output_height=size)
    # Apple marketing icons must be opaque; keep the same bytes' color mode
    # across platforms rather than relying on the renderer's alpha inference.
    with Image.open(destination) as image:
        image.convert("RGB").save(destination)


android = ROOT / "composeApp/src/androidMain/res"
for density, size in {"mdpi": 48, "hdpi": 72, "xhdpi": 96, "xxhdpi": 144, "xxxhdpi": 192}.items():
    for name in ("ic_launcher", "ic_launcher_round"):
        render(android / f"mipmap-{density}/{name}.png", size)

catalog = ROOT / "iosApp/iosApp/Assets.xcassets"
icons = catalog / "AppIcon.appiconset"
entries = []
for idiom, points, scales in (
    ("iphone", (20, 29, 40, 60), (2, 3)),
    ("ipad", (20, 29, 40, 76), (1, 2)),
    ("ipad", (83.5,), (2,)),
    ("ios-marketing", (1024,), (1,)),
):
    for point in points:
        for scale in scales:
            size = int(point * scale)
            filename = f"helm-{size}.png"
            render(icons / filename, size)
            entries.append({"idiom": idiom, "size": f"{point}x{point}", "scale": f"{scale}x", "filename": filename})
info = {"version": 1, "author": "xcode"}
(icons / "Contents.json").write_text(json.dumps({"images": entries, "info": info}, indent=2) + "\n")
(catalog / "Contents.json").write_text(json.dumps({"info": info}, indent=2) + "\n")
print(f"Rendered 10 Android assets and {len(entries)} iOS icon slots from {SOURCE.name}")
