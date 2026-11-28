"""Builds every EZGG Game Clipper icon from brand/ezgg-logo.png.
   python tools/make_icons.py   (needs Pillow)"""
from PIL import Image, ImageDraw, ImageFilter, ImageFont
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
logo = Image.open(os.path.join(ROOT, "brand", "ezgg-logo.png")).convert("RGBA")
W, H = logo.size
YELLOW, GRAY, RED, BG = (254, 206, 18), (175, 175, 175), (255, 59, 59), (20, 21, 26)
FONT = "/usr/share/fonts/truetype/google-fonts/ofl/montserrat/Montserrat-Italic[wght].ttf"

# --- the "EZ" mark: drop the small "GG" (bottom-right) and trim ---
ez = logo.copy()
d = ImageDraw.Draw(ez)
d.rectangle([int(W * 0.699), int(H * 0.43), W, H], fill=(0, 0, 0, 0))
ez = ez.crop(ez.getbbox())


def font(size):
    f = ImageFont.truetype(FONT, size)
    try:
        f.set_variation_by_name("Black Italic")
    except Exception:
        pass
    return f


def red_dot(im, cx, cy, r):
    glow = Image.new("RGBA", im.size, (0, 0, 0, 0))
    ImageDraw.Draw(glow).ellipse([cx - r * 1.6, cy - r * 1.6, cx + r * 1.6, cy + r * 1.6], fill=RED + (120,))
    im.alpha_composite(glow.filter(ImageFilter.GaussianBlur(r * 0.5)))
    ImageDraw.Draw(im).ellipse([cx - r, cy - r, cx + r, cy + r], fill=RED + (255,))


def tile(size, text=True, dot=RED, bg=True):
    """Rounded dark tile, EZ on top, red record dot (+ 'CLIP' at larger sizes)."""
    S = 1024
    im = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    if bg:
        ImageDraw.Draw(im).rounded_rectangle([0, 0, S - 1, S - 1], radius=int(S * 0.22), fill=BG + (255,))
    pad = 0.12 if text else 0.03
    mw = int(S * (1 - 2 * pad))
    mark = ez.resize((mw, int(ez.height * mw / ez.width)), Image.LANCZOS)
    my = int(S * (0.16 if text else 0.14))
    im.alpha_composite(mark, (int(S * pad), my))
    if text:
        f = font(int(S * 0.20))
        label = "CLIP"
        tw = ImageDraw.Draw(im).textlength(label, font=f)
        r = int(S * 0.065)
        gap = int(S * 0.045)
        total = 2 * r + gap + tw
        x0 = (S - total) / 2
        cy = int(S * 0.79)
        if dot:
            if dot == RED:
                red_dot(im, x0 + r, cy, r)
            else:
                ImageDraw.Draw(im).ellipse([x0, cy - r, x0 + 2 * r, cy + r], fill=dot + (255,))
        ImageDraw.Draw(im).text((x0 + 2 * r + gap, cy), label, font=f, fill=(240, 240, 240, 255), anchor="lm")
    else:
        r = int(S * 0.13)
        cx, cy = int(S * 0.80), int(S * 0.80)
        ImageDraw.Draw(im).ellipse([cx - r - 40, cy - r - 40, cx + r + 40, cy + r + 40], fill=BG + (255,))  # cut-out ring
        if dot == RED:
            red_dot(im, cx, cy, r)
        else:
            ImageDraw.Draw(im).ellipse([cx - r, cy - r, cx + r, cy + r], fill=dot + (255,))
    return im.resize((size, size), Image.LANCZOS)


def small_tile(size, dot=RED):
    """Small sizes (16-48 px): EZ on top, big bold CLIP underneath so it still reads."""
    S = 1024
    im = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    ImageDraw.Draw(im).rounded_rectangle([0, 0, S - 1, S - 1], radius=int(S * 0.2), fill=BG + (255,))
    mw = int(S * 0.86)
    mark = ez.resize((mw, int(ez.height * mw / ez.width)), Image.LANCZOS)
    im.alpha_composite(mark, (int(S * 0.07), int(S * 0.07)))
    f = font(int(S * 0.36))
    d = ImageDraw.Draw(im)
    label = "CLIP"
    tw = d.textlength(label, font=f)
    r = int(S * 0.075)
    gap = int(S * 0.03)
    total = 2 * r + gap + tw
    # shrink text if it doesn't fit
    while total > S * 0.94:
        f = font(int(f.size * 0.95)); tw = d.textlength(label, font=f); total = 2 * r + gap + tw
    x0 = (S - total) / 2
    cy = int(S * 0.74)
    if dot == RED:
        red_dot(im, x0 + r, cy, r)
    else:
        d.ellipse([x0, cy - r, x0 + 2 * r, cy + r], fill=dot + (255,))
    ImageDraw.Draw(im).text((x0 + 2 * r + gap, cy), label, font=f, fill=(245, 245, 245, 255), anchor="lm")
    return im.resize((size, size), Image.LANCZOS)


def ico(path, frames):
    frames[-1].save(path, sizes=[f.size for f in frames], append_images=frames[:-1])


def multi(dot=RED):
    # every size says CLIP: small sizes use the compact layout
    return [small_tile(s, dot) if s <= 48 else tile(s, dot=dot) for s in (16, 20, 24, 32, 40, 48, 64, 128, 256)]


icons = os.path.join(ROOT, "app", "src-tauri", "icons")
small_tile(32).save(os.path.join(icons, "32x32.png"))
tile(128).save(os.path.join(icons, "128x128.png"))
tile(256).save(os.path.join(icons, "128x128@2x.png"))
tile(512).save(os.path.join(icons, "icon.png"))
ico(os.path.join(icons, "icon.ico"), multi())

res = os.path.join(ROOT, "recorder", "res")
ico(os.path.join(res, "app.ico"), multi())
# tray: small sizes, no text. Red dot = recording, gray dot = waiting
tray = lambda dot: [tile(s, text=False, dot=dot) for s in (16, 20, 24, 32, 40, 48, 64)]
ico(os.path.join(res, "tray_rec.ico"), tray(RED))
ico(os.path.join(res, "tray_idle.ico"), tray((110, 113, 122)))

assets = os.path.join(ROOT, "app", "src", "assets")
lg = logo.crop(logo.getbbox())
lg.resize((520, int(lg.height * 520 / lg.width)), Image.LANCZOS).save(os.path.join(assets, "ezgg-logo.png"))
tile(128).save(os.path.join(assets, "app-icon.png"))
ez.resize((160, int(ez.height * 160 / ez.width)), Image.LANCZOS).save(os.path.join(assets, "ez-mark.png"))

# preview sheet
sheet = Image.new("RGBA", (1100, 330), (40, 42, 50, 255))
x = 20
for s in (256, 128, 64, 32, 16):
    sheet.alpha_composite(tile(s) if s > 48 else small_tile(s), (x, 20)); x += s + 20
sheet.alpha_composite(tile(64, text=False, dot=RED), (20, 260 - 0)); sheet.alpha_composite(tile(64, text=False, dot=(110, 113, 122)), (100, 260))
sheet.save(os.path.join(ROOT, "brand", "icon-preview.png"))
print("icons written")
