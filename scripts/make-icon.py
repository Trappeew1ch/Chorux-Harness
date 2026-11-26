#!/usr/bin/env python3
"""Render the Chorux pixel Eye of Horus into a 1024px app icon."""
from PIL import Image, ImageDraw

GRID = [
    "..................",
    "..................",
    "...############...",
    "..##..........##..",
    "..##..........##..",
    "..................",
    ".....########.....",
    "....##......##....",
    "...##..####..##...",
    "...##.##oo##.##...",
    "...##.##oo##.##...",
    "...##..####..##...",
    "....##......##....",
    ".....########.....",
    "........##........",
    ".......####.......",
    ".....###..###.....",
    "..................",
]

SIZE = 1024
PIXEL = 34
img = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
draw = ImageDraw.Draw(img)
draw.rounded_rectangle((32, 32, SIZE - 32, SIZE - 32), radius=210, fill=(18, 18, 20, 255), outline=(44, 44, 48, 255), width=4)
offset_x = (SIZE - 18 * PIXEL) // 2
offset_y = (SIZE - 18 * PIXEL) // 2
INK = (241, 241, 242, 255)
PUPIL = (185, 190, 200, 255)
for y, row in enumerate(GRID):
    for x, cell in enumerate(row):
        if cell == ".":
            continue
        color = PUPIL if cell == "o" else INK
        draw.rectangle(
            (offset_x + x * PIXEL, offset_y + y * PIXEL,
             offset_x + (x + 1) * PIXEL - 3, offset_y + (y + 1) * PIXEL - 3),
            fill=color,
        )
img.save("assets/chorux-mark.png")
print("wrote assets/chorux-mark.png")
