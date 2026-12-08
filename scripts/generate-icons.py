"""Regenerate desktop artwork and icon masks from the SVGs and iconPaths.ts.

Run from any directory with Node, npm dependencies and Pillow installed:
    python scripts/generate-icons.py
"""

import json
import shutil
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
ICONS = ROOT / "src-tauri" / "icons"
SYSTEM = ICONS / "system"
TAURI = ROOT / "node_modules" / "@tauri-apps" / "cli" / "tauri.js"

# Beveled silhouettes for the geometric pack's most visible controls.
GEOMETRIC = {
    "search": "M7 4.5h7l3 3v6l-3 3H7l-3-3v-6zm8.5 11 4 4",
    "menu": "M5 6h14M5 12h14M5 18h9",
    "chat": "M4 5h16v11H10l-6 3zm4 4h8m-8 3h5",
    "folder": "M4 5h5l2.5 2.5H20V19H4z",
    "smile": "m7 4 10 0 3 3v10l-3 3H7l-3-3V7zm2 5.5v.1m6-.1v.1m-6 4.9 1.5 1.5h3l1.5-1.5",
    "ghost": "m8 4-3 4v11l3.5-2.5 3.5 2.5 3.5-2.5 3.5 2.5V8l-3-4zm1.5 6v1m5-1v1",
}


def tauri_icon(source, output, *sizes):
    options = ["--png", ",".join(map(str, sizes))] if sizes else []
    output.mkdir(exist_ok=True)
    subprocess.run(
        ["node", str(TAURI), "icon", str(source), "--output", str(output), *options],
        cwd=ROOT,
        check=True,
    )


def tray_assets(tmp, source, name, *, copy_dark_png=False):
    for suffix in ("", "-light"):
        tauri_icon(SYSTEM / f"{source}{suffix}.svg", tmp, 32)
        raster = tmp / "32x32.png"
        with Image.open(raster) as image:
            (SYSTEM / f"{name}{suffix}.rgba").write_bytes(image.convert("RGBA").tobytes())
        if not suffix and copy_dark_png:
            shutil.copyfile(raster, SYSTEM / f"{name}.png")


def desktop_assets(tmp):
    master = SYSTEM / "icon.svg"
    bundle = tmp / "bundle"
    tauri_icon(master, bundle)
    sizes = tmp / "sizes"
    tauri_icon(master, sizes, 64, 512)

    for file in ICONS.iterdir():
        if file.suffix in (".ico", ".icns", ".png") and (bundle / file.name).is_file():
            shutil.copyfile(bundle / file.name, file)

    shutil.copyfile(master, ICONS / "icon.svg")
    shutil.copyfile(sizes / "64x64.png", ICONS / "64x64.png")
    shutil.copyfile(sizes / "512x512.png", ICONS / "icon-source.png")

    for name in ("icon.ico", "icon.icns", "32x32.png", "128x128.png", "128x128@2x.png"):
        shutil.copyfile(bundle / name, SYSTEM / name)

    tray_assets(sizes, "icon", "tray")
    tray_assets(sizes, "nothing", "nothing", copy_dark_png=True)
    tray_assets(sizes, "upixel", "upixel", copy_dark_png=True)
    tray_assets(sizes, "hellas", "hellas")


def mask_assets(tmp, paths, pack, cell, stroke, cap, join, *, filled_paths):
    cols = 10
    rows = (len(paths) + cols - 1) // cols
    side = max(cols, rows) * cell
    elements = []
    for index, (name, path) in enumerate(paths.items()):
        x = (index % cols) * cell
        y = (index // cols) * cell
        detail = filled_paths.get(name)
        fill = f'<path d="{detail}" fill="white" stroke="none"/>' if detail else ""
        elements.append(
            f'<svg x="{x}" y="{y}" width="{cell}" height="{cell}" viewBox="0 0 24 24">'
            f'<path d="{path}"/>{fill}</svg>'
        )

    atlas = tmp / f"{pack}.svg"
    atlas.write_text(
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{side}" height="{side}" '
        f'viewBox="0 0 {side} {side}" fill="none" stroke="white" '
        f'stroke-width="{stroke}" stroke-linecap="{cap}" stroke-linejoin="{join}">'
        + "".join(elements) + "</svg>",
        encoding="utf-8",
    )
    tauri_icon(atlas, tmp, side)
    with Image.open(tmp / f"{side}x{side}.png") as source:
        alpha = source.convert("RGBA").getchannel("A")
        for index, name in enumerate(paths):
            x = (index % cols) * cell
            y = (index // cols) * cell
            glyph = alpha.crop((x, y, x + cell, y + cell))
            # The low-resolution pack uses fully lit grid cells.
            if pack == "upixel":
                glyph = glyph.point(lambda value: 255 if value >= 108 else 0)
            bounds = glyph.getbbox()
            if bounds is None:
                raise ValueError(f"Empty icon: {pack}/{name}")
            ink = glyph.crop(bounds)
            centered = Image.new("L", (cell, cell))
            centered.paste(ink, ((cell - ink.width) // 2, (cell - ink.height) // 2))
            mask = Image.new("RGBA", (cell, cell), "white")
            mask.putalpha(centered)
            mask.save(ROOT / "public" / "icons" / pack / f"{name}.png", optimize=True)


def badge_assets(tmp):
    # Keep an alpha map per digit in reading order. No font loading or SVG
    # decoding is necessary in the native tray at runtime.
    tauri_icon(SYSTEM / "badge-digits.svg", tmp, 36, 54)
    for size, width, height, name in ((36, 8, 12, "compact"), (54, 12, 18, "large")):
        with Image.open(tmp / f"{size}x{size}.png") as atlas:
            alpha = atlas.convert("RGBA").getchannel("A")
            masks = []
            for index in range(11):
                col, row = index % 4, index // 4
                box = (col * width, row * height, (col + 1) * width, (row + 1) * height)
                masks.append(alpha.crop(box).tobytes())
        (SYSTEM / f"badge-{name}.alpha").write_bytes(b"".join(masks))


def main():
    icons = json.loads(subprocess.check_output(
        ["node", "--input-type=module", "-e",
         "import { ICON_PATHS, ICON_FILLED_PATHS } from './src/lib/iconPaths.ts'; "
         "console.log(JSON.stringify({ paths: ICON_PATHS, fills: ICON_FILLED_PATHS }))"],
        cwd=ROOT,
    ))
    with TemporaryDirectory(prefix="project_alpha-icons-") as directory:
        tmp = Path(directory)
        desktop_assets(tmp)
        mask_assets(tmp, icons["paths"] | GEOMETRIC, "nothing", 64, 1.85, "square", "bevel",
                    filled_paths=icons["fills"])
        mask_assets(tmp, icons["paths"], "upixel", 18, 2.05, "square", "bevel",
                    filled_paths=icons["fills"])
        badge_assets(tmp)


if __name__ == "__main__":
    main()
