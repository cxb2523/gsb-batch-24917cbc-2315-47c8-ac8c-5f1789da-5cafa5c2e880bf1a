#!/usr/bin/env python3
"""Generate real image fixtures for the image-metadata feature tests.

Run with the trusted Python interpreter that has Pillow:
    python verify/make_fixtures.py

Outputs land in __tests__/data/ (flat, so build.ts copies them into the
dnt Node/Bun test package).  The generator is intentionally dependency-light
apart from Pillow, which is only a test-data factory: the SDK itself parses
image headers with zero third-party dependencies.
"""
from __future__ import annotations

import os
import random
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "__tests__" / "data"
DATA.mkdir(parents=True, exist_ok=True)


def gradient(size: tuple[int, int], kind: str = "diagonal") -> Image.Image:
    w, h = size
    img = Image.new("RGB", size)
    px = img.load()
    for y in range(h):
        for x in range(w):
            if kind == "diagonal":
                r = (x * 255) // max(1, w - 1)
                g = (y * 255) // max(1, h - 1)
                b = ((x + y) * 255) // max(1, w + h - 2)
            else:
                r = (x * 7) & 255
                g = (y * 13) & 255
                b = ((x * 3 + y * 5) & 255)
            px[x, y] = (r, g, b)
    draw = ImageDraw.Draw(img)
    draw.rectangle([w // 8, h // 8, w * 7 // 8, h * 7 // 8], outline=(255, 255, 255), width=max(1, min(w, h) // 40))
    draw.ellipse([w // 4, h // 4, w * 3 // 4, h * 3 // 4], fill=(20, 120, 220))
    draw.text((w // 10, h // 2), "SCRAPFLY", fill=(255, 255, 255))
    return img


def save(img: Image.Image, name: str, **kwargs) -> Path:
    path = DATA / name
    img.save(path, **kwargs)
    print(f"{name:28s} {path.stat().st_size:9d} bytes  {img.size} {img.format}")
    return path


def main() -> None:
    # Small, well-known samples across every format the SDK claims.
    save(Image.new("RGB", (1, 1), (220, 30, 30)), "img_png_1x1.png")
    save(gradient((320, 180)), "img_png_320x180.png", optimize=True)
    save(gradient((640, 480), "blocks"), "img_jpg_640x480.jpg", quality=90, subsampling=0)
    save(gradient((320, 240)), "img_webp_320x240.webp", quality=85, method=6)
    save(gradient((160, 120)), "img_webp_lossless_160x120.webp", lossless=True, quality=80)

    gif1 = gradient((100, 50))
    gif2 = gradient((100, 50), "blocks")
    save(gif1, "img_gif_100x50.gif")
    anim = Image.new("P", (100, 50))
    for frame, color in enumerate([(255, 0, 0), (0, 255, 0), (0, 0, 255)]):
        f = Image.new("RGB", (100, 50), color)
        anim.paste(f.convert("P", palette=Image.ADAPTIVE))
    anim.save(DATA / "img_gif_anim_100x50.gif", save_all=True, duration=120, loop=0,
              append_images=[Image.new("RGB", (100, 50), c).convert("P", palette=Image.ADAPTIVE)
                             for c in [(0, 255, 0), (0, 0, 255)]])
    print(f"{'img_gif_anim_100x50.gif':28s} {(DATA / 'img_gif_anim_100x50.gif').stat().st_size:9d} bytes  animated")

    save(gradient((80, 60)), "img_bmp_80x60.bmp")
    save(gradient((200, 120)), "img_tiff_200x120.tiff", compression="tiff_deflate")

    # A hand-written SVG (text vector image) with explicit width/height.
    svg = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="120" viewBox="0 0 240 120">\n'
        '  <rect width="240" height="120" fill="#0b5fff"/>\n'
        '  <circle cx="120" cy="60" r="40" fill="#ffffff"/>\n'
        '  <text x="60" y="68" font-size="28" fill="#0b5fff">SVG</text>\n'
        '</svg>\n'
    )
    (DATA / "img_svg_240x120.svg").write_text(svg, encoding="utf-8")
    print(f"{'img_svg_240x120.svg':28s} {(DATA / 'img_svg_240x120.svg').stat().st_size:9d} bytes  (240, 120) SVG")

    # An ~8 MiB noisy PNG: random RGB noise does not deflate, so the file size
    # tracks the raw pixel payload (~width*height*3).  1660*1660*3 = 8.27 MB.
    rng = random.Random(20261209)
    big = Image.frombytes("RGB", (1660, 1660), bytes(rng.getrandbits(8) for _ in range(1660 * 1660 * 3)))
    save(big, "img_png_8mb.png", compress_level=1)

    # Non-image / declared-mismatch raw materials used by the verification script.
    (DATA / "not_image.txt").write_bytes(b"this is plain text, definitely not an image\n")
    (DATA / "not_image_pdf.pdf").write_bytes(b"%PDF-1.7\n% fake pdf body for metadata tests\n%%EOF\n")
    (DATA / "not_image_json.json").write_bytes(b'{"error":"not an image","code":"ERR::X"}\n')
    (DATA / "empty.bin").write_bytes(b"")

    print("\nFixtures ready in", DATA)


if __name__ == "__main__":
    main()
