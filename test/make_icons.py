from PIL import Image, ImageDraw

BASE = 512
img = Image.new("RGBA", (BASE, BASE), (0, 0, 0, 0))
draw = ImageDraw.Draw(img)

margin = 20
radius = 110
draw.rounded_rectangle(
    (margin, margin, BASE - margin, BASE - margin),
    radius=radius,
    fill=(32, 112, 80, 255),
)

# Аудиоволна, сжатая в узкий коридор: столбики разной высоты.
bars = [
    (112, 206, 158, 306),
    (184, 166, 230, 346),
    (256, 126, 302, 386),
    (328, 166, 374, 346),
    (400, 206, 446, 306),
]
for box in bars:
    draw.rounded_rectangle(box, radius=23, fill=(244, 250, 246, 255))

# Две ограничительные линии сверху и снизу.
draw.rounded_rectangle((96, 96, 416, 112), radius=8, fill=(196, 232, 212, 255))
draw.rounded_rectangle((96, 400, 416, 416), radius=8, fill=(196, 232, 212, 255))

for size in (16, 32, 48, 128):
    img.resize((size, size), Image.LANCZOS).save(f"icons/icon{size}.png")

print("icons written")
