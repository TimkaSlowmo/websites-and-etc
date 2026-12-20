#!/usr/bin/env python3
"""
Рисует «эскизы от руки» для всех вариантов из tools/variants-sketches.json — для проверки распознавания ИИ.

  python3 tools/sketches.py OUT_DIR [--only N,M,...]

Каждый эскиз: контур (прямоугольник, арка, многоугольник), деления, значки открывания (вершина — к ручке,
наружу — пунктир), петли дверей, «актив./пассив.», размерные цепочки, надписи; дрожание линий,
наклон, перспектива, тень, разный цвет ручки — как фото с телефона.
"""
import json
import math
import random
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

sys.path.insert(0, str(Path(__file__).parent))
import pricing_ref as P  # noqa: E402

FONTS = ["/usr/share/fonts/truetype/dejavu/DejaVuSans-Oblique.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSansCondensed-Oblique.ttf",
         "/usr/share/fonts/truetype/dejavu/DejaVuSerif-Italic.ttf"]


def cell_rects(spec):
    """Листовые ячейки (x, y, w, h в мм) и сами ячейки; дерево: секции → ячейки → части, оси чередуются."""
    lay = spec["layout"]
    out = []

    def walk(items, axis, x, y, w, h, kids):
        pos = 0
        for it in items:
            s = it["size_mm"]
            r = (x + pos, y, s, h) if axis == "x" else (x, y + pos, w, s)
            pos += s
            sub = it.get(kids)
            if sub:
                walk(sub, "y" if axis == "x" else "x", *r, "parts")
            elif kids == "cells":
                pass
            else:
                out.append((r, it))
        return out

    root = "x" if lay["split"] == "columns" else "y"
    for i, sec in enumerate(lay["sections"]):
        pos = sum(s["size_mm"] for s in lay["sections"][:i])
        r = (pos, 0, sec["size_mm"], spec["height_mm"]) if root == "x" else (0, pos, spec["width_mm"], sec["size_mm"])
        walk(sec["cells"], "y" if root == "x" else "x", *r, "parts")
    return out


class Pen:
    def __init__(self, d, tf, rnd, color, width, wobble):
        self.d, self.tf, self.r, self.color, self.w, self.wob = d, tf, rnd, color, width, wobble

    def line(self, a, b, dashed=False, w=None):
        (x0, y0), (x1, y1) = self.tf(a), self.tf(b)
        n = max(2, int(math.hypot(x1 - x0, y1 - y0) / 25))
        pts = [(x0 + (x1 - x0) * i / n + self.r.uniform(-self.wob, self.wob), y0 + (y1 - y0) * i / n + self.r.uniform(-self.wob, self.wob)) for i in range(n + 1)]
        if dashed:
            for i in range(0, n, 2):
                self.d.line(pts[i:i + 2], fill=self.color, width=max(1, (w or self.w) - 1))
        else:
            self.d.line(pts, fill=self.color, width=w or self.w, joint="curve")


def draw(variant, out_path, seed):
    rnd = random.Random(seed)
    sp = variant["spec"]
    W, H = sp["width_mm"], sp["height_mm"]
    portrait = H > W * 1.15
    CW, CH = (1200, 1600) if portrait else (1600, 1200)
    paper = rnd.choice([(238, 236, 228), (244, 243, 238), (233, 230, 220)])
    im = Image.new("RGB", (CW, CH), paper)
    d = ImageDraw.Draw(im)
    s = min((CW - 520) / W, (CH - 480) / H)
    ox, oy = (CW - W * s) / 2 + rnd.uniform(-60, 60), (CH - H * s) / 2 + rnd.uniform(-40, 40)
    tf = lambda p: (ox + p[0] * s, oy + p[1] * s)  # noqa: E731
    color = rnd.choice([(35, 35, 45), (30, 40, 110), (25, 25, 25), (45, 55, 120)])
    pen = Pen(d, tf, rnd, color, rnd.choice([2, 3, 3, 4]), rnd.uniform(0.8, 2.2))
    font = ImageFont.truetype(rnd.choice(FONTS), rnd.randint(30, 38))
    small = ImageFont.truetype(rnd.choice(FONTS), rnd.randint(24, 30))

    def text(p, t, rot=0, f=None):
        f = f or font
        x, y = tf(p)
        if rot:
            tmp = Image.new("RGBA", (300, 70), (0, 0, 0, 0))
            ImageDraw.Draw(tmp).text((5, 5), t, font=f, fill=color + (255,))
            tmp = tmp.rotate(rot, expand=True)
            im.paste(tmp, (int(x - tmp.width / 2), int(y - tmp.height / 2)), tmp)
        else:
            bb = d.textbbox((0, 0), t, font=f)
            d.text((x - (bb[2] - bb[0]) / 2, y - (bb[3] - bb[1]) / 2), t, font=f, fill=color)

    # Контур
    outl = P.outline(sp)
    poly = [(0, 0), (W, 0), (W, H), (0, H)] if outl is None else [(p[0], p[1]) for p in outl]
    C = [(p[0], p[1], False) for p in poly] if outl is None else outl
    for i in range(len(poly)):
        pen.line(poly[i], poly[(i + 1) % len(poly)], w=pen.w + 1)

    def clip(p0, p1):
        """Часть отрезка внутри выпуклого контура (как clip_segment в pricing_ref, но с концами)."""
        t0, t1 = 0.0, 1.0
        for i in range(len(C)):
            a, b = C[i - 1], C[i]
            ex, ey = b[0] - a[0], b[1] - a[1]
            L = math.hypot(ex, ey)
            if L == 0:
                continue
            d0 = (ex * (p0[1] - a[1]) - ey * (p0[0] - a[0])) / L
            d1 = (ex * (p1[1] - a[1]) - ey * (p1[0] - a[0])) / L
            if d0 < 0 and d1 < 0:
                return None
            if d0 < 0:
                t0 = max(t0, d0 / (d0 - d1))
            elif d1 < 0:
                t1 = min(t1, d0 / (d0 - d1))
            if t1 <= t0:
                return None
        lerp = lambda t: (p0[0] + (p1[0] - p0[0]) * t, p0[1] + (p1[1] - p0[1]) * t)  # noqa: E731
        return lerp(t0), lerp(t1)

    def seg(a, b, dashed=False):
        c = clip(a, b)
        if c:
            pen.line(c[0], c[1], dashed)

    # Деления (границы ячеек внутри контура)
    rects = cell_rects(sp)
    for (x, y, w, h), c in rects:
        for a, b in (((x, y), (x + w, y)), ((x, y + h), (x + w, y + h)), ((x, y), (x, y + h)), ((x + w, y), (x + w, y + h))):
            if 0 < a[0] < W or 0 < a[1] < H or (a[0] == b[0] and 0 < a[0] < W) or (a[1] == b[1] and 0 < a[1] < H):
                if (a[0] == b[0] and 0 < a[0] < W) or (a[1] == b[1] and 0 < a[1] < H):
                    seg(a, b)

    # Значки открывания: вершина — к ручке, петли — напротив; наружу — пунктир
    def symbol(x, y, w, h, op, hinge, out, door, label=None):
        m = min(w, h) * 0.06
        x0, y0, x1, y1 = x + m, y + m, x + w - m, y + h - m
        if op in ("turn", "tilt_turn"):
            hx, ax = (x0, x1) if hinge == "left" else (x1, x0)
            seg((hx, y0), (ax, (y0 + y1) / 2), out)
            seg((hx, y1), (ax, (y0 + y1) / 2), out)
            if door:
                for f in (0.12, 0.5, 0.88):
                    yy = y0 + (y1 - y0) * f
                    xx = hx if hinge == "left" else hx - 18 / s
                    pen.line((xx, yy - 50), (xx, yy + 50), w=pen.w)
                    pen.line((xx + 18 / s * (1 if hinge == "left" else 0), yy - 50), (xx + 18 / s * (1 if hinge == "left" else 0), yy + 50))
        if op in ("tilt", "tilt_turn"):
            seg((x0, y1), ((x0 + x1) / 2, y0), out)
            seg((x1, y1), ((x0 + x1) / 2, y0), out)
        if op == "top_hung":
            seg((x0, y0), ((x0 + x1) / 2, y1), out)
            seg((x1, y0), ((x0 + x1) / 2, y1), out)
        if op == "slide":
            cy = (y0 + y1) / 2
            seg((x0 + w * 0.15, cy), (x1 - w * 0.15, cy))
            seg((x1 - w * 0.15, cy), (x1 - w * 0.25, cy - h * 0.05))
            seg((x1 - w * 0.15, cy), (x1 - w * 0.25, cy + h * 0.05))
        if label:
            text((x + w / 2, y + h * 0.3), label, f=small)

    for (x, y, w, h), c in rects:
        op = c.get("opening", "fixed")
        out = c.get("inward", True) is False
        door = bool(c.get("door"))
        if c.get("leaves") == 2:
            half = w / 2
            act = c.get("active", "right")
            seg((x + half - 8, y), (x + half - 8, y + h))
            if c.get("joint", "shtulp") == "shtulp":
                seg((x + half + 8, y), (x + half + 8, y + h))
            names = ("актив." if act == "left" else rnd.choice(["пассив.", "пасив."]), "актив." if act == "right" else rnd.choice(["пассив.", "пасив."]))
            symbol(x, y, half, h, "turn" if door else op, "left", out, door, names[0])
            symbol(x + half, y, half, h, "turn" if door else op, "right", out, door, names[1])
        elif op != "fixed":
            symbol(x, y, w, h, op, c.get("hinge", "left"), out, door)

    # Размеры
    gap = 70 / s
    def dim(a, b, label, side):
        (ax, ay), (bx, by) = a, b
        pen.line(a, b, w=2)
        if ay == by:
            pen.line((ax, ay - 20 / s), (ax, ay + 20 / s), w=2)
            pen.line((bx, by - 20 / s), (bx, by + 20 / s), w=2)
            text(((ax + bx) / 2, ay + (35 / s if side == "below" else -35 / s)), label)
        else:
            pen.line((ax - 20 / s, ay), (ax + 20 / s, ay), w=2)
            pen.line((bx - 20 / s, by), (bx + 20 / s, by), w=2)
            text((ax + (40 / s if side == "right" else -40 / s), (ay + by) / 2), label, rot=90)

    dim((0, H + gap), (W, H + gap), str(W), "below")
    dim((W + gap, 0), (W + gap, H), str(H), "right")
    lay = sp["layout"]
    if len(lay["sections"]) > 1:
        pos = 0
        for sec in lay["sections"]:
            if lay["split"] == "columns":
                dim((pos, H + 2.3 * gap), (pos + sec["size_mm"], H + 2.3 * gap), str(sec["size_mm"]), "below")
            else:
                dim((-gap, pos), (-gap, pos + sec["size_mm"]), str(sec["size_mm"]), "left")
            pos += sec["size_mm"]
    shp = sp.get("shape")
    if shp:
        k = shp["kind"]
        pts = shp.get("points") or []
        if k == "arch":
            dim((W + 2.3 * gap, 0), (W + 2.3 * gap, shp["rise_mm"]), str(shp["rise_mm"]), "right")
        elif k == "trapezoid":
            top = [p for p in pts if p[1] == 0]
            if len(top) == 2 and abs(top[1][0] - top[0][0]) < W:
                dim((top[0][0], -gap), (top[1][0], -gap), str(abs(top[1][0] - top[0][0])), "above")
            bot = [p for p in pts if p[1] == H]
            if len(bot) == 2 and abs(bot[1][0] - bot[0][0]) < W:
                dim((bot[0][0], H + 2.3 * gap), (bot[1][0], H + 2.3 * gap), str(abs(bot[1][0] - bot[0][0])), "below")
        elif k == "slope":
            l, r = H - pts[0][1], H - pts[1][1]
            if l < H:
                dim((-2.3 * gap, H - l), (-2.3 * gap, H), str(l), "left")
            if r < H:
                dim((W + 2.3 * gap, H - r), (W + 2.3 * gap, H), str(r), "right")
        elif k == "polygon" and len(pts) == 5:
            side = H - pts[1][1]
            dim((-2.3 * gap, H - side), (-2.3 * gap, H), str(side), "left")
    # Надписи рядом с чертежом
    notes = [n for n in [variant.get("notes")] if n]
    if sp["product"] == "door" and sp.get("inward") is False and rnd.random() < 0.6:
        notes.append("наружу")
    if sp.get("quantity", 1) > 1:
        notes.append(f"{sp['quantity']} шт")
    for i, n in enumerate(notes):
        x, y = (CW - 260, 120 + 60 * i) if rnd.random() < 0.5 else (180, 80 + 55 * i)
        bb = d.textbbox((0, 0), n, font=font)
        d.text((x - (bb[2] - bb[0]) / 2, y), n, font=font, fill=color)

    # Фото с телефона: наклон, перспектива, тень, размытие, JPEG
    im = im.rotate(rnd.uniform(-4, 4), resample=Image.BICUBIC, fillcolor=tuple(int(c * 0.6) for c in paper))
    k = rnd.uniform(0, 0.04)
    quad = (CW * k, 0, 0, CH, CW, CH, CW * (1 - k * rnd.uniform(0, 1)), 0)
    im = im.transform((CW, CH), Image.QUAD, quad, resample=Image.BICUBIC, fillcolor=(90, 80, 70))
    shade = Image.linear_gradient("L").resize((CW, CH)).rotate(rnd.uniform(0, 360)).point(lambda v: int(150 + v * 0.42))
    im = Image.composite(im, Image.new("RGB", (CW, CH), (60, 58, 55)), shade)
    im = im.filter(ImageFilter.GaussianBlur(rnd.uniform(0.5, 1.1)))
    im.save(out_path, quality=rnd.randint(72, 86))


def main():
    root = Path(__file__).resolve().parent
    vs = json.loads((root / "variants-sketches.json").read_text(encoding="utf-8"))
    out = Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=True)
    only = None
    if "--only" in sys.argv:
        only = {int(x) for x in sys.argv[sys.argv.index("--only") + 1].split(",")}
    for i, v in enumerate(vs):
        if only is None or i in only:
            draw(v, out / f"v{i:03d}.jpg", seed=1000 + i)
    print(len(vs) if only is None else len(only), "эскизов →", out)


if __name__ == "__main__":
    main()
