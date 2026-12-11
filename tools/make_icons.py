#!/usr/bin/env python3
"""生成扩展图标：深蓝渐变圆角底 + 白色取景角标 + 中心圆点。"""

import os
from PIL import Image, ImageDraw

S = 1024  # 先在 1024 下绘制，再降采样得到平滑边缘
OUT = "icons"

TOP = (37, 99, 235)      # #2563eb
BOTTOM = (30, 58, 138)   # #1e3a8a
ACCENT = (125, 211, 252)  # #7dd3fc


def rounded_mask(size: int, radius: int) -> Image.Image:
    mask = Image.new("L", (size, size), 0)
    d = ImageDraw.Draw(mask)
    d.rounded_rectangle((0, 0, size - 1, size - 1), radius=radius, fill=255)
    return mask


def linear_gradient(size: int, top, bottom) -> Image.Image:
    grad = Image.new("RGB", (1, size))
    px = grad.load()
    for y in range(size):
        t = y / max(1, size - 1)
        px[0, y] = tuple(round(top[i] + (bottom[i] - top[i]) * t) for i in range(3))
    return grad.resize((size, size), Image.Resampling.BICUBIC)


def build() -> Image.Image:
    radius = int(S * 0.22)
    bg = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    bg.paste(linear_gradient(S, TOP, BOTTOM), (0, 0), rounded_mask(S, radius))

    layer = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)

    inset = int(S * 0.20)
    arm = int(S * 0.20)
    stroke = int(S * 0.078)
    cap = stroke / 2.0

    def bar(x1, y1, x2, y2):
        d.line((x1, y1, x2, y2), fill=(255, 255, 255, 255), width=stroke)
        for x, y in ((x1, y1), (x2, y2)):
            d.ellipse((x - cap, y - cap, x + cap, y + cap), fill=(255, 255, 255, 255))

    # 四个角标
    for x_sign, y_sign in ((1, 1), (-1, 1), (1, -1), (-1, -1)):
        cx = inset if x_sign > 0 else S - inset
        cy = inset if y_sign > 0 else S - inset
        bar(cx, cy, cx + x_sign * arm, cy)
        bar(cx, cy, cx, cy + y_sign * arm)

    # 中心圆点
    r = int(S * 0.058)
    cx = cy = S / 2
    d.ellipse((cx - r, cy - r, cx + r, cy + r), fill=ACCENT + (255,), outline=(255, 255, 255, 255), width=int(S * 0.006))

    bg.alpha_composite(layer)
    return bg


def main() -> None:
    os.makedirs(OUT, exist_ok=True)
    master = build()
    for size in (16, 32, 48, 128):
        icon = master.resize((size, size), Image.Resampling.LANCZOS)
        icon.save(os.path.join(OUT, f"icon{size}.png"), "PNG", optimize=True)
        print("wrote", os.path.join(OUT, f"icon{size}.png"))


if __name__ == "__main__":
    main()
