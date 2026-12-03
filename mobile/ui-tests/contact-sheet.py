#!/usr/bin/env python3
"""Before/after contact sheets for a UI pass.

    python3 mobile/ui-tests/contact-sheet.py artifacts/l1128-ui [--phone-before DIR]

Reads <root>/before/*.png and <root>/after/*.png (the desktopTest captures from
ui/shots/UiShotsTest.kt), optional real-device captures (--phone-before) and web
captures (<root>/web/*.png), and writes one sheet per surface plus an overview to
<root>/sheets/. Rows are declared below; a missing image is skipped, not fatal.
"""
import argparse
import os
import sys

from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
FONT_DIR = os.path.join(HERE, "..", "composeApp", "src", "commonMain", "composeResources", "font")

# (sheet, row title, [(column label, source, name)]) — source: before | after | phone | web
ROWS = [
    ("home", "House, live — devices by room, named gangs, switches", [
        ("before", "before", "home-phone-live"), ("after · today's helm (v1)", "after", "home-phone-live"),
        ("after · device contract v2", "after", "home-phone-v2-live")]),
    ("home", "House today — the bridge can't reach anything", [
        ("before · real phone", "phone", "02-home"), ("before", "before", "home-phone-offline"),
        ("after · today's helm (v1)", "after", "home-phone-offline"), ("after · contract v2 (re-key)", "after", "home-phone-v2-rekey")]),
    ("home", "Loading — placeholders only while young, then words", [
        ("before", "before", "home-phone-loading"), ("after · first 4 s", "after", "home-phone-loading"),
        ("after · bridge silent", "after", "home-phone-loading-slow")]),
    ("home", "A switch that does not confirm", [
        ("before · silent rollback", "before", "home-phone-toggle-rollback"), ("after · said on its row", "after", "home-phone-toggle-rollback"),
        ("before · in flight", "before", "home-phone-toggle-pending"), ("after · in flight", "after", "home-phone-toggle-pending")]),
    ("home", "Whole page — climate, TV, remotes in the house language", [
        ("before", "before", "home-phone-live-full"), ("after · v2", "after", "home-phone-v2-live-full"),
        ("after · v2 re-key", "after", "home-phone-v2-rekey-full")]),
    ("controls", "AC — memory said as memory; stale memory asks first", [
        ("before · real phone", "phone", "02-ac"), ("before", "before", "focused-ac-phone"),
        ("after", "after", "focused-ac-phone"), ("after · stale memory (v2)", "after", "focused-ac-phone-v2-stale")]),
    ("controls", "Curtains — no actuators when offline; the relay curtain gets open / stop / close", [
        ("before · real phone", "phone", "02-curtains"), ("before", "before", "focused-curtains-phone"),
        ("after · v2", "after", "focused-curtains-phone-v2"), ("after · v2 re-key", "after", "focused-curtains-phone-v2-rekey")]),
    ("gate", "Gate — hold to open, the target always named", [
        ("before · real phone", "phone", "01-main"), ("before", "before", "chat-hero-phone"), ("after", "after", "chat-hero-phone"),
        ("before · launcher", "before", "assistant-gate-phone"), ("after · launcher", "after", "assistant-gate-phone")]),
    ("gate", "The hold, frame by frame (fake onOpen — never the helm)", [
        ("idle", "after", "gate-strip-0-idle"), ("⅓", "after", "gate-strip-1-third"), ("⅔", "after", "gate-strip-2-two-thirds"),
        ("full: let go to open", "after", "gate-strip-3-armed"), ("slid away: cancelled", "after", "gate-strip-4-slid-away"),
        ("released early", "after", "gate-strip-5-too-short")]),
    ("gate", "Every answer the helm can give", [("opening · accepted · failed · another row busy", "after", "gate-states")]),
    ("car", "Car display (800 × 480 dp) — tiles, thumb-sized targets", [
        ("before", "before", "home-car-live"), ("after · v2", "after", "home-car-v2-live"), ("after · today's helm", "after", "home-car-live")]),
    ("car", "Car — house unreachable", [
        ("before", "before", "home-car-offline"), ("after · v2 re-key", "after", "home-car-v2-rekey"), ("after · today's helm", "after", "home-car-offline")]),
    ("car", "Car — gate row, AC", [
        ("before", "before", "chat-hero-car"), ("after", "after", "chat-hero-car"),
        ("before · AC", "before", "focused-ac-car"), ("after · AC stale (v2)", "after", "focused-ac-car-v2-stale")]),
    ("web", "Web parity (devices page)", [
        ("after · live", "web", "after-web-live"), ("after · re-key", "web", "after-web-rekey"), ("after · today's helm", "web", "after-web-v1-offline")]),
]

# The owner's first look: the most telling pairs, smaller. (sheet, title, columns, row height)
HIGHLIGHTS = [
    ("House today: the bridge could not reach the devices (since fixed by a re-key)", [
        ("before · real phone", "phone", "02-home"), ("after · phone", "after", "home-phone-v2-rekey")], 900),
    ("House, live: rooms, named gangs, switches; offline never reads as off", [
        ("before", "before", "home-phone-live"), ("after", "after", "home-phone-v2-live")], 900),
    ("AC: memory said as memory — stale memory asks what the unit is doing", [
        ("before · real phone", "phone", "02-ac"), ("after", "after", "focused-ac-phone-v2-stale")], 900),
    ("Curtains: open / stop / close, nothing offered when a curtain cannot move", [
        ("before · real phone", "phone", "02-curtains"), ("after", "after", "focused-curtains-phone-v2")], 900),
    ("Gate: hold to open, target named; a tap only explains", [
        ("before · real phone", "phone", "01-main"), ("after", "after", "chat-hero-phone")], 900),
    ("The hold (fake onOpen)", [
        ("⅓", "after", "gate-strip-1-third"), ("full: let go to open", "after", "gate-strip-3-armed"),
        ("released early", "after", "gate-strip-5-too-short")], 190),
    ("Car display", [("before", "before", "home-car-live"), ("after", "after", "home-car-v2-live")], 480),
]

BG = (14, 14, 14)
INK = (230, 230, 230)
FAINT = (150, 150, 150)
ACCENT = (196, 181, 253)


def font(size, weight="regular"):
    try:
        return ImageFont.truetype(os.path.join(FONT_DIR, f"geist_{weight}.ttf"), size)
    except OSError:
        return ImageFont.load_default()


def load(root, phone_dir, source, name, height):
    folder = {"before": os.path.join(root, "before"), "after": os.path.join(root, "after"),
              "web": os.path.join(root, "web"), "phone": phone_dir}.get(source)
    if not folder:
        return None
    path = os.path.join(folder, name + ".png")
    if not os.path.exists(path):
        return None
    image = Image.open(path).convert("RGB")
    # Very tall full-page captures are cut to a readable window.
    if image.height > image.width * 3.2:
        image = image.crop((0, 0, image.width, int(image.width * 3.2)))
    scale = height / image.height
    return image.resize((max(1, int(image.width * scale)), height), Image.LANCZOS)


def row_image(root, phone_dir, title, columns, height, max_width=2600):
    tiles = [(label, load(root, phone_dir, source, name, height)) for label, source, name in columns]
    tiles = [(label, image) for label, image in tiles if image is not None]
    if not tiles:
        return None
    gap, pad, head, caption = 24, 28, 64, 44
    # Wrap into lines so a row of wide strips does not become one 8000 px band.
    lines, line, width = [], [], pad * 2
    for label, image in tiles:
        if line and width + gap + image.width > max_width:
            lines.append(line)
            line, width = [], pad * 2
        width += (gap if line else 0) + image.width
        line.append((label, image))
    lines.append(line)
    line_width = lambda items: pad * 2 + sum(i.width for _, i in items) + gap * (len(items) - 1)
    title_font = font(34, "medium")
    title_width = int(ImageDraw.Draw(Image.new("RGB", (1, 1))).textlength(title, font=title_font)) + pad * 2
    canvas_width = max(max(line_width(items) for items in lines), title_width)
    canvas = Image.new("RGB", (canvas_width, head + len(lines) * (caption + height + gap) + pad - gap), BG)
    draw = ImageDraw.Draw(canvas)
    draw.text((pad, 18), title, fill=INK, font=title_font)
    y = head
    for items in lines:
        x = pad
        for label, image in items:
            draw.text((x, y + 6), label, fill=ACCENT if label.startswith("after") else FAINT, font=font(24))
            canvas.paste(image, (x, y + caption))
            x += image.width + gap
        y += caption + height + gap
    return canvas


def stack(images, width=None):
    width = width or max(image.width for image in images)
    out = Image.new("RGB", (width, sum(image.height for image in images)), BG)
    y = 0
    for image in images:
        out.paste(image, (0, y))
        y += image.height
    return out


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("root")
    parser.add_argument("--phone-before", default=None)
    args = parser.parse_args()
    out_dir = os.path.join(args.root, "sheets")
    os.makedirs(out_dir, exist_ok=True)
    sheets = {}
    for sheet, title, columns in ROWS:
        height = 560 if sheet == "car" else 300 if title.startswith("The hold") else 360 if title.startswith("Every answer") else 1100
        image = row_image(args.root, args.phone_before, title, columns, height)
        if image is not None:
            sheets.setdefault(sheet, []).append(image)
    written = []
    for sheet, images in sheets.items():
        path = os.path.join(out_dir, f"contact-{sheet}.png")
        stack(images).save(path, optimize=True)
        written.append(path)
    highlights = [row_image(args.root, args.phone_before, title, columns, height) for title, columns, height in HIGHLIGHTS]
    highlights = [image for image in highlights if image is not None]
    if highlights:
        path = os.path.join(out_dir, "contact-highlights.png")
        stack(highlights).save(path, optimize=True)
        written.append(path)
    overview = stack([image for images in sheets.values() for image in images])
    scale = min(1.0, 2400 / overview.width)
    overview = overview.resize((int(overview.width * scale), int(overview.height * scale)), Image.LANCZOS)
    overview_path = os.path.join(out_dir, "contact-overview.png")
    overview.save(overview_path, optimize=True)
    written.append(overview_path)
    for path in written:
        print(path, Image.open(path).size, f"{os.path.getsize(path) // 1024} KB")


if __name__ == "__main__":
    sys.exit(main())
