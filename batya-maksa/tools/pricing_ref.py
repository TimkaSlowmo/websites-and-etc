#!/usr/bin/env python3
"""Эталонный расчёт «Проём» v4 (та же логика, что в iOS и Android).

КП (коммерческое предложение) — несколько изделий. Считается так же, как ORGADATA/Logikal:
  * геометрия по вычетам системы: рама по наружному размеру (45°), импосты между профилями,
    створка = проём + нахлёст, штапики и стёкла от проёма;
  * сетка — дерево: колонки/ряды → ячейки → части ячейки (деление поперёк) → …;
  * двухстворчатая ячейка: две створки со штульпом (пассивная створка + штульп) или с импостом между ними;
  * форма изделия: прямоугольник, арка (дуга по ширине), треугольник, трапеция, скос, многоугольник.
    Непрямоугольный контур режет сетку: рама — по контуру (дуга — одна деталь), импосты и стёкла — внутри него;
  * раскрой: детали всех изделий КП одного артикула и цвета раскладываются по хлыстам
    (первый подходящий, от длинных к коротким; пропил и обрезка концов) — платим за целые хлысты;
  * уплотнители на весь КП округляются вверх кратно gasket_step_m;
  * режим «Материалы» — профили, комплектующие, уплотнители по прайсу (цены с НДС), без наценки;
    режим «Под ключ» — плюс стеклопакеты, фурнитура, работа, монтаж и наценка. НДС в цене («в т. ч.»);
  * фигурное изделие: наценка «за сложность» (%), арка — «услуга гиба» (за метр дуги); у каждого изделия — переключатели.

  python3 tools/pricing_ref.py            — пересчитать test-cases.json (поле expected)
  python3 tools/pricing_ref.py --check    — сверить без перезаписи
"""
import json
import math
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
CATALOG = json.loads((ROOT / "catalog" / "catalog.json").read_text(encoding="utf-8"))
CASES_PATH = ROOT / "catalog" / "test-cases.json"

GEO_DEFAULT = {"frame_face": 42, "impost_face": 42, "sash_overlap": 6, "sash_face": 59, "door_face": 73,
               "bead_deduct": 22, "glass_gap": 6}
BASES = ["frame_perimeter_m", "impost_length_m", "imposts", "sash_perimeter_m", "sashes", "door_perimeter_m", "doors",
         "door_width_m", "bead_length_m", "glass_perimeter_m", "glass_area_m2", "panes", "sash_panes",
         "vert_len_m", "horiz_len_m", "grid_len_m", "area_m2", "frame_corners",
         "door_out_perimeter_m", "door_in_perimeter_m", "door_out_width_m", "door_in_width_m",
         "door_out_shtulp_m", "door_in_shtulp_m", "sash_shtulp_m", "arc_m"]
# Какие величины раскладываются на детали (для раскроя)
PIECES_OF = {"frame_perimeter_m": "frame", "impost_length_m": "impost", "sash_perimeter_m": "sash",
             "door_perimeter_m": "door", "door_width_m": "threshold", "bead_length_m": "bead",
             "vert_len_m": "vert", "horiz_len_m": "horiz", "grid_len_m": "grid",
             "door_out_perimeter_m": "door_out", "door_in_perimeter_m": "door_in",
             "door_out_width_m": "threshold_out", "door_in_width_m": "threshold_in",
             "door_out_shtulp_m": "dshtulp_out", "door_in_shtulp_m": "dshtulp_in", "sash_shtulp_m": "wshtulp"}
PIECE_KEYS = ["frame", "impost", "sash", "door", "threshold", "bead", "vert", "horiz", "grid",
              "door_out", "door_in", "threshold_out", "threshold_in", "dshtulp_out", "dshtulp_in", "wshtulp"]
SHAPES = ["rect", "arch", "triangle", "trapezoid", "slope", "polygon"]
ARC_SEGMENTS = 32
HW_ORDER = ["tilt_turn", "turn", "tilt", "top_hung", "slide", "door", "door_double"]


def round0(x):
    return math.floor(x + 0.5)


# ---------------- Многоугольники ----------------
# Точка: (x, y, f) — мм от левого верхнего угла (y вниз); f — ребро от предыдущей точки к этой — дуга.
# Обход «по часовой» на экране: площадь по формуле Гаусса положительная, внутренность — где cross > 0.

def poly_area(P):
    s = 0.0
    n = len(P)
    for i in range(n):
        a, b = P[i - 1], P[i]
        s += a[0] * b[1] - b[0] * a[1]
    return s / 2


def seg_len(a, b):
    return math.sqrt((b[0] - a[0]) * (b[0] - a[0]) + (b[1] - a[1]) * (b[1] - a[1]))


def clip_half(P, a, b, d, cf):
    """Часть многоугольника P, где расстояние до прямой a→b внутрь ≥ d (Сазерленд — Ходжмен). cf — признак дуги для нового ребра."""
    ex, ey = b[0] - a[0], b[1] - a[1]
    L = math.sqrt(ex * ex + ey * ey)
    if L == 0:
        return P

    def dist(p):
        return (ex * (p[1] - a[1]) - ey * (p[0] - a[0])) / L - d

    out = []
    n = len(P)
    for i in range(n):
        s, e = P[i - 1], P[i]
        ds, de = dist(s), dist(e)
        if de >= 0:
            if ds < 0:
                t = ds / (ds - de)
                out.append((s[0] + t * (e[0] - s[0]), s[1] + t * (e[1] - s[1]), cf))
            out.append(e)
        elif ds >= 0:
            t = ds / (ds - de)
            out.append((s[0] + t * (e[0] - s[0]), s[1] + t * (e[1] - s[1]), e[2]))
    # Совпадающие соседние точки убираем (ребро нулевой длины; признак остаётся у настоящего ребра)
    res = []
    for p in out:
        if res and abs(p[0] - res[-1][0]) < 1e-6 and abs(p[1] - res[-1][1]) < 1e-6:
            continue
        res.append(p)
    if len(res) > 1 and abs(res[0][0] - res[-1][0]) < 1e-6 and abs(res[0][1] - res[-1][1]) < 1e-6:
        last = res.pop()
        res[0] = (res[0][0], res[0][1], last[2])
    return res if len(res) >= 3 else []


def clip_by(P, C):
    """P ∩ C (C — выпуклый). Рёбра по границе C получают признак дуги ребра C."""
    out = P
    n = len(C)
    for i in range(n):
        if not out:
            return []
        out = clip_half(out, C[i - 1], C[i], 0.0, C[i][2])
    return out


def inset(C, d):
    """Выпуклый контур, сдвинутый внутрь на d мм (d < 0 — наружу). Признак дуги рёбер сохраняется."""
    xs = [p[0] for p in C]
    ys = [p[1] for p in C]
    m = abs(d) + 1000
    out = [(min(xs) - m, min(ys) - m, False), (max(xs) + m, min(ys) - m, False),
           (max(xs) + m, max(ys) + m, False), (min(xs) - m, max(ys) + m, False)]
    n = len(C)
    for i in range(n):
        if not out:
            return []
        out = clip_half(out, C[i - 1], C[i], d, C[i][2])
    return out


def clip_segment(p0, p1, C):
    """Длина части отрезка p0→p1 внутри выпуклого C."""
    t0, t1 = 0.0, 1.0
    n = len(C)
    for i in range(n):
        a, b = C[i - 1], C[i]
        ex, ey = b[0] - a[0], b[1] - a[1]
        L = math.sqrt(ex * ex + ey * ey)
        if L == 0:
            continue
        d0 = (ex * (p0[1] - a[1]) - ey * (p0[0] - a[0])) / L
        d1 = (ex * (p1[1] - a[1]) - ey * (p1[0] - a[0])) / L
        if d0 < 0 and d1 < 0:
            return 0.0
        if d0 < 0:
            t0 = max(t0, d0 / (d0 - d1))
        elif d1 < 0:
            t1 = min(t1, d0 / (d0 - d1))
        if t1 <= t0:
            return 0.0
    return (t1 - t0) * seg_len(p0, p1)


def pieces_of(P, skip_bottom=None):
    """Детали по рёбрам контура: подряд идущие рёбра дуги — одна гнутая деталь. skip_bottom=H — без низа (порог двери).
    Возвращает [(длина, дуга, вертикальная)]."""
    n = len(P)
    if n < 3:
        return []
    start = 0
    for i in range(n):
        if not (P[i][2] and P[i - 1][2]):
            start = i
            break
    out = []
    cur = None
    for k in range(n):
        i = (start + k) % n
        a, b = P[i - 1], P[i]
        L = seg_len(a, b)
        f = b[2]
        if skip_bottom is not None and not f and a[1] >= skip_bottom - 0.5 and b[1] >= skip_bottom - 0.5:
            if cur:
                out.append(cur)
            cur = None
            continue
        if f and cur is not None and cur[1]:
            cur = (cur[0] + L, True, False)
            continue
        if cur:
            out.append(cur)
        cur = (L, f, abs(b[1] - a[1]) > abs(b[0] - a[0]))
    if cur:
        out.append(cur)
    return [x for x in out if x[0] >= 1]


def convex_hull(pts):
    """Выпуклая оболочка целых точек (монотонная цепочка), обход с положительной площадью, без лишних точек на прямых."""
    pts = sorted(set((int(x), int(y)) for x, y in pts))
    if len(pts) < 3:
        return []

    def cross(o, a, b):
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])

    lower, upper = [], []
    for p in pts:
        while len(lower) >= 2 and cross(lower[-2], lower[-1], p) <= 0:
            lower.pop()
        lower.append(p)
    for p in reversed(pts):
        while len(upper) >= 2 and cross(upper[-2], upper[-1], p) <= 0:
            upper.pop()
        upper.append(p)
    hull = lower[:-1] + upper[:-1]
    if len(hull) < 3:
        return []
    P = [(float(x), float(y), False) for x, y in hull]
    if poly_area(P) < 0:
        P.reverse()
    return P


def shape_kind(spec):
    s = spec.get("shape") or {}
    k = s.get("kind") or "rect"
    return k if k in SHAPES else "rect"


def outline(spec):
    """Контур изделия или None (прямоугольник). Арка — дуга окружности по всей ширине высотой rise_mm,
    точки дуги — рациональная параметризация (только + − × ÷, одинаково на всех платформах)."""
    W, H = int(spec["width_mm"]), int(spec["height_mm"])
    s = spec.get("shape") or {}
    kind = shape_kind(spec)
    if kind == "rect":
        return None
    if kind == "arch":
        h = float(min(max(int(s.get("rise_mm") or 0), 0), H))
        h = min(h, W / 2)
        if h < 1:
            return None
        R = (W * W / 4 + h * h) / (2 * h)
        T = (W / 2) / (2 * R - h)
        P = [(0.0, float(H), False), (0.0, h, False)]
        for k in range(1, ARC_SEGMENTS):
            t = -T + 2 * T * k / ARC_SEGMENTS
            q = 1 + t * t
            P.append((W / 2 + R * (2 * t / q), R - R * ((1 - t * t) / q), True))
        P.append((float(W), h, True))
        P.append((float(W), float(H), False))
        return P
    pts = []
    for p in s.get("points") or []:
        if isinstance(p, (list, tuple)) and len(p) >= 2:
            pts.append((min(max(round0(float(p[0])), 0), W), min(max(round0(float(p[1])), 0), H)))
    P = convex_hull(pts)
    return P or None


# ---------------- Геометрия ----------------

def geometry(spec, system):
    """Детали (мм), величины изделия, створки (для проверок) и счётчики фурнитуры."""
    geo = {**GEO_DEFAULT, **(system.get("geo") or {})}
    F, I2 = geo["frame_face"], geo["impost_face"] / 2
    ov, sf, df = geo["sash_overlap"], geo["sash_face"], geo["door_face"]
    bd, gap = geo["bead_deduct"], geo["glass_gap"]
    W, H = int(spec["width_mm"]), int(spec["height_mm"])
    lay = spec["layout"]
    cols = lay["split"] == "columns"
    door_product = spec.get("product") == "door"

    p = {k: [] for k in PIECE_KEYS}
    g = {k: 0.0 for k in BASES}
    hw = {}
    P = outline(spec)
    L = None
    if P is None:
        p["frame"] = [W, H, H] if door_product else [W, W, H, H]
        g["frame_corners"] = 4
        g["area_m2"] = W * H / 1e6
        p["vert"] = [H, H]
        p["horiz"] = [W, W]
    else:
        fr = pieces_of(P, H if door_product else None)
        p["frame"] = [int(round0(x[0])) for x in fr]
        g["arc_m"] = sum(x[0] for x in fr if x[1]) / 1000
        g["frame_corners"] = sum(1 for i in range(len(P)) if not (P[i][2] and P[(i + 1) % len(P)][2]))
        g["area_m2"] = poly_area(P) / 1e6
        for x in pieces_of(P):
            (p["vert"] if x[2] else p["horiz"]).append(int(round0(x[0])))
        L = inset(P, F)
    panes = []          # (площадь, периметр, в створке)
    sash_list = []      # (ow, oh, gw, gh, имя, дверь)
    extra_warn = []

    def dd(e):
        return F if e == "F" else I2

    def add_hw(k, n=1):
        hw[k] = hw.get(k, 0) + n

    def rect_pane(glw, glh, in_sash):
        p["bead"].extend([glw, glw, glh - 2 * bd, glh - 2 * bd])
        gw, gh = max(glw - 2 * gap, 50), max(glh - 2 * gap, 50)
        panes.append((gw * gh, 2 * (gw + gh), in_sash))

    def rect_leaf(lw, lh, cell, name, door, inward, ow=None):
        """Одна створка в прямоугольном проёме lw×lh (ow — ширина створки, если задана парой)."""
        if ow is None:
            ow = lw + 2 * ov
        oh = lh + 2 * ov
        face = df if door else sf
        glw, glh = ow - 2 * face, oh - 2 * face
        if door:
            p["door"] += [ow, ow, oh, oh]
            p["door_in" if inward else "door_out"] += [ow, ow, oh, oh]
            g["doors"] += 1
        else:
            p["sash"] += [ow, ow, oh, oh]
            g["sashes"] += 1
        sash_list.append((ow, oh, glw - 2 * gap, glh - 2 * gap, name, door))
        rect_pane(glw, glh, True)
        return oh

    def leaf(x0, y0, w, h, edges, cell, path):
        lw = int(round0(w - dd(edges[0]) - dd(edges[2])))
        lh = int(round0(h - dd(edges[1]) - dd(edges[3])))
        op = cell.get("opening", "fixed")
        door = bool(cell.get("door")) and op != "fixed"
        inward = cell.get("inward", True) is not False
        name = ("Дверь " if door else "Створка ") + ".".join(str(i + 1) for i in path)
        pair = int(cell.get("leaves") or 1) == 2 and op in ("turn", "tilt_turn")
        clipped = None
        if L is not None:
            R = [(x0 + dd(edges[0]), y0 + dd(edges[1]), False), (x0 + w - dd(edges[2]), y0 + dd(edges[1]), False),
                 (x0 + w - dd(edges[2]), y0 + h - dd(edges[3]), False), (x0 + dd(edges[0]), y0 + h - dd(edges[3]), False)]
            full = (R[1][0] - R[0][0]) * (R[2][1] - R[1][1])
            C = clip_by(R, L)
            a = poly_area(C) if C else 0.0
            if a < 2500:
                return                          # ячейка вне контура
            if a < full * 0.99:                 # контур срезает больше 1 % проёма — фигурная ячейка
                clipped = C
        if clipped is not None:
            # Фигурная ячейка: стекло и штапик по контуру, створка — по контуру с нахлёстом
            if op == "fixed":
                for x in pieces_of(clipped):
                    p["bead"].append(int(round0(x[0])))
                G = inset(clipped, gap)
                if G:
                    panes.append((poly_area(G), sum(x[0] for x in pieces_of(G)), False))
                return
            O = inset(clipped, -ov)
            face = df if door else sf
            key = ("door_in" if inward else "door_out") if door else "sash"
            for x in pieces_of(O):
                v = int(round0(x[0]))
                p[key].append(v)
                if door:
                    p["door"].append(v)
            if door:
                g["doors"] += 1
                add_hw("door")
                p["threshold_in" if inward else "threshold_out"].append(lw)
                p["threshold"].append(lw)
            else:
                g["sashes"] += 1
                add_hw(op)
            B = inset(O, face)
            if B:
                for x in pieces_of(B):
                    p["bead"].append(int(round0(x[0])))
                G = inset(B, gap)
                if G:
                    panes.append((poly_area(G), sum(x[0] for x in pieces_of(G)), True))
            xs, ys = [q[0] for q in O], [q[1] for q in O]
            ow, oh = int(round0(max(xs) - min(xs))), int(round0(max(ys) - min(ys)))
            sash_list.append((ow, oh, ow - 2 * face - 2 * gap, oh - 2 * face - 2 * gap, name, door))
            extra_warn.append(("shaped_sash", f"{name}: фигурная створка — уточните конструкцию у технолога"))
            return
        if op == "fixed":
            rect_pane(lw, lh, False)
            return
        if not pair:
            rect_leaf(lw, lh, cell, name, door, inward)
            if door:
                p["threshold_in" if inward else "threshold_out"].append(lw)
                p["threshold"].append(lw)
                add_hw("door")
            else:
                add_hw(op)
            return
        # Двухстворчатая: со штульпом (без импоста) или с импостом между створками
        joint = cell.get("joint") or "shtulp"
        active = cell.get("active") or "right"
        if joint == "impost":
            p["impost"].append(int(round0(lh)))
            lwa = int(round0((lw - 2 * I2) / 2))
            lwb = int(round0(lw - 2 * I2 - lwa))
            rect_leaf(lwa, lh, cell, name + " лев.", door, inward)
            rect_leaf(lwb, lh, cell, name + " прав.", door, inward)
        else:
            owt = lw + 2 * ov
            owa = int(round0(owt / 2))
            oh = rect_leaf(lw, lh, cell, name + " лев.", door, inward, owa)
            rect_leaf(lw, lh, cell, name + " прав.", door, inward, owt - owa)
            if door:
                p["dshtulp_in" if inward else "dshtulp_out"].append(oh)
            else:
                p["wshtulp"].append(oh)
        if door:
            p["threshold_in" if inward else "threshold_out"].append(lw)
            p["threshold"].append(lw)
            add_hw("door_double")
        else:
            add_hw(op)
            add_hw("turn" if joint == "shtulp" else op)
        _ = active

    def walk(children, axis, x0, y0, w, h, edges, path):
        """children вдоль оси axis ('x' — слева направо, 'y' — сверху вниз); edges — тип сторон (л, в, п, н): F рама / I импост."""
        n = len(children)
        lx = w - dd(edges[0]) - dd(edges[2])
        ly = h - dd(edges[1]) - dd(edges[3])
        pos = x0 if axis == "x" else y0
        for k, ch in enumerate(children):
            size = int(ch["size_mm"])
            if k > 0:
                if axis == "x":
                    if L is None:
                        p["impost"].append(int(round0(ly)))
                        p["vert"].append(h)
                    else:
                        v = clip_segment((pos, y0 + dd(edges[1])), (pos, y0 + h - dd(edges[3])), L)
                        if v >= 1:
                            p["impost"].append(int(round0(v)))
                        m = clip_segment((pos, y0), (pos, y0 + h), P)
                        if m >= 1:
                            p["vert"].append(int(round0(m)))
                else:
                    if L is None:
                        p["impost"].append(int(round0(lx)))
                        p["horiz"].append(w)
                    else:
                        v = clip_segment((x0 + dd(edges[0]), pos), (x0 + w - dd(edges[2]), pos), L)
                        if v >= 1:
                            p["impost"].append(int(round0(v)))
                        m = clip_segment((x0, pos), (x0 + w, pos), P)
                        if m >= 1:
                            p["horiz"].append(int(round0(m)))
            first, last = k == 0, k == n - 1
            if axis == "x":
                cx, cy, cw, chh = pos, y0, size, h
                ce = (edges[0] if first else "I", edges[1], edges[2] if last else "I", edges[3])
            else:
                cx, cy, cw, chh = x0, pos, w, size
                ce = (edges[0], edges[1] if first else "I", edges[2], edges[3] if last else "I")
            sub = ch.get("cells") if "cells" in ch else ch.get("parts")
            if sub:
                walk(sub, "y" if axis == "x" else "x", cx, cy, cw, chh, ce, path + [k])
            else:
                leaf(cx, cy, cw, chh, ce, ch, path + [k])
            pos += size

    walk(lay["sections"], "x" if cols else "y", 0, 0, W, H, ("F", "F", "F", "F"), [])
    p["grid"] = p["vert"] + p["horiz"]
    g["imposts"] = len(p["impost"])
    for base, k in PIECES_OF.items():
        g[base] = sum(p[k]) / 1000
    for area, per, in_sash in panes:
        g["glass_area_m2"] += area / 1e6
        g["glass_perimeter_m"] += per / 1000
        g["panes"] += 1
        if in_sash:
            g["sash_panes"] += 1
    return g, p, sash_list, hw, extra_warn


# ---------------- Каталог ----------------

def article(cat, code):
    for a in cat["articles"]:
        if a["code"] == code:
            return a
    return None


def bar_length(cat, code):
    """Длина хлыста: самое длинное совпадение начала артикула (точный артикул — тоже совпадение), иначе по умолчанию."""
    best = None
    for b in cat.get("bar_lengths") or []:
        if code.startswith(b["prefix"]) and (best is None or len(b["prefix"]) > len(best["prefix"])):
            best = b
    return best["mm"] if best else cat.get("bar_default_mm", 6500)


def door_inward(spec):
    """Направление открывания двери изделия: по первой дверной створке, иначе по изделию."""
    def find(cells):
        for c in cells:
            if c.get("parts"):
                r = find(c["parts"])
                if r is not None:
                    return r
            elif c.get("door") and c.get("opening", "fixed") != "fixed":
                return c.get("inward", True) is not False
        return None
    for s in spec["layout"]["sections"]:
        r = find(s["cells"])
        if r is not None:
            return r
    return spec.get("inward", True) is not False


def rule_code(r, spec, sel):
    code = r.get("code")
    if r.get("by_fill"):
        code = next((x["code"] for x in r["by_fill"] if x["min"] <= sel["fill_mm"] <= x["max"]), None)
    if r.get("by_height"):
        H = int(spec["height_mm"])
        code = next((x["code"] for x in r["by_height"] if H <= x["max"]), r["by_height"][-1]["code"])
    if spec.get("product") == "door" and r.get("door_code"):
        code = r["door_code_in"] if (r.get("door_code_in") and door_inward(spec)) else r["door_code"]
    ov = next((o["code"] for o in sel.get("overrides") or [] if o["role"] == r["role"]), None)
    return ov or code


def glass_item(cat, fill):
    glass = sorted(cat["glass"], key=lambda x: x["fill_mm"])
    return next((x for x in glass if x["fill_mm"] >= fill), glass[-1])


# ---------------- Проверка стандартных размеров ----------------

def check_limits(spec, sel, system, cat, p, sash_list, extra):
    """Предупреждения о нестандартных размерах и рекомендации (код, роль). Считаем всё равно стандартными профилями."""
    out = []
    lim = system.get("limits") or {}
    rec = {r["when"]: r for r in system.get("recommend") or []}
    overrides = {o["role"]: o["code"] for o in sel.get("overrides") or []}
    kerf, trim = cat.get("saw_kerf_mm", 10), cat.get("bar_trim_mm", 20)

    def add(kind, text):
        r = rec.get(kind)
        applied = bool(r and overrides.get(r["role"]) == r["code"])
        out.append({"kind": kind, "text": text, "role": r["role"] if r else "", "code": r["code"] if r else "",
                    "rec": r["text"] if r else "", "applied": applied})

    frame_code = next((rule_code(r, spec, sel) for r in system["rules"] if r["base"] == "frame_perimeter_m"), None)
    if frame_code and p["frame"]:
        usable = bar_length(cat, frame_code) - trim - kerf
        longest = max(p["frame"])
        if longest > usable:
            add("frame_long", f"Сторона рамы {longest} мм длиннее хлыста ({usable} мм) — нужна стыковка, нестандарт")
    if lim.get("impost_max_mm") and p["impost"] and max(p["impost"]) > lim["impost_max_mm"]:
        add("impost_long", f"Импост {max(p['impost'])} мм длиннее стандартного ({lim['impost_max_mm']} мм)")
    H = int(spec["height_mm"])
    for r in system["rules"]:
        if r.get("by_height") and H > r["by_height"][-1]["max"]:
            add("height_over", f"Высота {H} мм больше {r['by_height'][-1]['max']} мм — стойки и ригели подбираются индивидуально")
            break
    gi = glass_item(cat, sel["fill_mm"])
    for ow, oh, gw, gh, name, door in sash_list:
        name = f"{name} ({ow}×{oh} мм)"
        if door:
            if (lim.get("door_max_w") and ow > lim["door_max_w"]) or (lim.get("door_max_h") and oh > lim["door_max_h"]):
                add("door_big", f"{name} больше стандартной двери ({lim['door_max_w']}×{lim['door_max_h']} мм)")
            continue
        kg = max(gw, 0) * max(gh, 0) / 1e6 * gi.get("kg_m2", 25) + 2 * (ow + oh) / 1000 * 1.65
        if not lim:
            continue
        if ow > lim.get("sash_max_w", 1e9) or oh > lim.get("sash_max_h", 1e9) or kg > lim.get("sash_max_kg", 1e9):
            add("sash_big", f"{name}, ≈{kg:.0f} кг — больше стандартной ({lim['sash_max_w']}×{lim['sash_max_h']} мм, до {lim['sash_max_kg']} кг)")
        elif ow < lim.get("sash_min_w", 0) or oh < lim.get("sash_min_h", 0):
            add("sash_small", f"{name} меньше минимальной для фурнитуры ({lim['sash_min_w']}×{lim['sash_min_h']} мм)")
    for kind, text in extra:
        add(kind, text)
    return out


# ---------------- Потребность одного изделия ----------------

def item_needs(spec, sel, cat, scope):
    system = next(s for s in cat["systems"] if s["id"] == sel["system_id"])
    g, p, sash_list, hw_counts, extra = geometry(spec, system)
    needs = []
    color_key = (sel.get("color_id") or "") + "/" + (sel.get("color_inside_id") or "")
    for r in system["rules"]:
        code = rule_code(r, spec, sel)
        qty = g[r["base"]] * r["qty"] + sum(g[x["base"]] * x["qty"] for x in r.get("plus") or [])
        if qty <= 0 or code is None:
            continue
        a = article(cat, code)
        if a is None:
            continue
        group = "profile" if r["profile"] else ("gasket" if a["kind"] == "gasket" else "accessory")
        pieces = None
        if group == "profile" and a["unit"] == "m" and not r.get("plus") and r["qty"] == 1 and r["base"] in PIECES_OF:
            pieces = p[PIECES_OF[r["base"]]]
        needs.append({"group": group, "role": r["role"], "code": code, "unit": a["unit"], "qty": qty, "price": a["price"],
                      "pieces": pieces, "ckey": color_key if group == "profile" else ""})
    if scope == "turnkey":
        gi = glass_item(cat, sel["fill_mm"])
        needs.append({"group": "glass", "role": gi["name"], "code": "", "unit": "m2", "qty": g["glass_area_m2"],
                      "price": gi["price_per_m2"], "pieces": None, "ckey": ""})
        hw = {h["opening"]: h for h in cat["hardware"]}
        for key in HW_ORDER:
            if hw_counts.get(key) and key in hw:
                needs.append({"group": "hardware", "role": hw[key]["name"], "code": "", "unit": "pc", "qty": hw_counts[key],
                              "price": hw[key]["price"], "pieces": None, "ckey": ""})
        needs.append({"group": "labor", "role": "Изготовление", "code": "", "unit": "m2", "qty": g["area_m2"],
                      "price": cat["labor_per_m2"], "pieces": None, "ckey": ""})
        if sel.get("installation"):
            amount = max(cat["install_min"], g["area_m2"] * cat["install_per_m2"])
            needs.append({"group": "install", "role": "Монтаж", "code": "", "unit": "m2", "qty": g["area_m2"],
                          "price": amount / g["area_m2"] if g["area_m2"] else 0, "pieces": None, "ckey": ""})
    warnings = check_limits(spec, sel, system, cat, p, sash_list, extra)
    return needs, g, warnings


# ---------------- Раскрой ----------------

def cut_bars(pieces, bar_mm, kerf, trim):
    """Первый подходящий хлыст, детали от длинных к коротким. Возвращает (число хлыстов, деталей длиннее хлыста)."""
    cap = bar_mm - trim
    free = []
    over = 0
    extra = 0
    for L in sorted(pieces, reverse=True):
        need = L + kerf
        if need > cap:
            over += 1
            extra += math.ceil(need / cap)
            continue
        for i, f in enumerate(free):
            if f >= need:
                free[i] = f - need
                break
        else:
            free.append(cap - need)
    return len(free) + extra, over


# ---------------- КП ----------------

def calc_offer(offer, cat=CATALOG):
    opt = {"scope": "materials", "cutting": True, "gasket_round": True, "discount_percent": 0, **(offer.get("options") or {})}
    scope = opt["scope"]
    waste = 1 + cat["waste_percent"] / 100
    kerf, trim, step = cat.get("saw_kerf_mm", 10), cat.get("bar_trim_mm", 20), cat.get("gasket_step_m", 20)
    items = offer["items"]
    per = []
    for it in items:
        needs, g, warns = item_needs(it["spec"], it["selection"], cat, scope)
        per.append({"needs": needs, "g": g, "warnings": warns, "q": max(1, int(it["spec"].get("quantity", 1)))})

    # Пулы: профили по (артикул, цвет) — детали в хлысты; уплотнители по артикулу — кратно шагу
    pools = {}
    for i, x in enumerate(per):
        for n in x["needs"]:
            key = None
            if n["group"] == "profile" and opt["cutting"] and n["pieces"]:
                key = ("profile", n["code"], n["ckey"])
            elif n["group"] == "gasket" and opt["gasket_round"] and step > 0 and n["unit"] == "m":
                key = ("gasket", n["code"], "")
            if key:
                pool = pools.setdefault(key, {"need": 0.0, "pieces": [], "by": {}, "price": n["price"]})
                amount_m = n["qty"] * x["q"]
                pool["need"] += amount_m
                pool["by"][(i, n["role"])] = pool["by"].get((i, n["role"]), 0) + amount_m
                if key[0] == "profile":
                    pool["pieces"] += n["pieces"] * x["q"]
                n["pool"] = key
    materials = []
    for key, pool in pools.items():
        kind, code, ckey = key
        a = article(cat, code)
        if kind == "profile":
            bar = bar_length(cat, code)
            bars, over = cut_bars(pool["pieces"], bar, kerf, trim)
            bought = bars * bar / 1000
            pool.update(bought=bought, bars=bars, bar_mm=bar, over=over)
        else:
            bought = math.ceil(pool["need"] / step - 1e-9) * step
            pool.update(bought=bought)
        materials.append({"group": kind, "code": code, "name": a["name"], "ckey": ckey, "need": round(pool["need"], 3),
                          "bought": round(pool["bought"], 3), "bars": pool.get("bars"), "bar_mm": pool.get("bar_mm"),
                          "price": a["price"], "amount": round(pool["bought"] * a["price"], 2)})

    out_items = []
    for i, x in enumerate(per):
        lines = []
        profiles = 0.0
        for n in x["needs"]:
            if "pool" in n:
                pool = pools[n["pool"]]
                share = pool["by"][(i, n["role"])] / pool["need"] if pool["need"] else 0
                qty = pool["bought"] * share / x["q"]
            elif n["group"] == "profile" and n["unit"] == "m":
                qty = n["qty"] * waste
            else:
                qty = n["qty"]
            amount = qty * n["price"]
            if n["group"] == "profile":
                profiles += amount
            lines.append((n["group"], n["role"], n["code"], qty, n["price"], amount))
        sel = items[i]["selection"]
        spec = items[i]["spec"]
        groups = {gr["id"]: gr["surcharge_percent"] for gr in cat["color_groups"]}
        colors = {c["id"]: c for c in cat["colors"]}
        pct = 0.0
        if sel.get("color_id") in colors:
            pct += groups.get(colors[sel["color_id"]]["group"], 0)
        inside = sel.get("color_inside_id") or ""
        if inside and inside != sel.get("color_id"):
            pct += cat["two_color_percent"]
        if pct > 0:
            lines.append(("color", "Цвет", "", pct, 0, profiles * pct / 100))
        # Фигурное изделие: наценка за сложность (% от стоимости изделия) и услуга гиба арки (за метр дуги)
        kind = shape_kind(spec) if outline(spec) is not None else "rect"
        cpct = cat.get("complexity_percent", 0)
        if kind != "rect" and not sel.get("complexity_off") and cpct > 0:
            lines.append(("shape", "Наценка за сложность", "", cpct, 0, sum(l[5] for l in lines) * cpct / 100))
        bend = cat.get("bending_per_m", 0)
        if kind == "arch" and not sel.get("bending_off") and bend > 0 and x["g"]["arc_m"] > 0:
            lines.append(("shape", "Услуга гиба", "", x["g"]["arc_m"], bend, x["g"]["arc_m"] * bend))
        subtotal = sum(l[5] for l in lines)
        markup = subtotal * cat["markup_percent"] / 100 if scope == "turnkey" else 0.0
        unit_total = round0(subtotal + markup)
        out_items.append({"unit_total": unit_total, "total": unit_total * x["q"], "quantity": x["q"],
                          "subtotal": round(subtotal, 2), "area_m2": round(x["g"]["area_m2"], 4),
                          "warnings": [w["kind"] for w in x["warnings"]], "lines": lines})
    subtotal = sum(it["total"] for it in out_items)
    discount = round0(subtotal * min(max(opt["discount_percent"], 0), 100) / 100)
    total = subtotal - discount
    vat = round0(total * cat["vat_percent"] / (100 + cat["vat_percent"]))
    area = sum(it["area_m2"] * it["quantity"] for it in out_items)
    bars = {}
    for m in materials:
        if m["group"] == "profile":
            bars[m["code"]] = bars.get(m["code"], 0) + m["bars"]
    return {"items": out_items, "subtotal": subtotal, "discount": discount, "total": total, "vat_included": vat,
            "area_m2": round(area, 4), "bars": bars, "materials": materials}


def summary(res):
    return {"unit_totals": [i["unit_total"] for i in res["items"]], "totals": [i["total"] for i in res["items"]],
            "subtotal": res["subtotal"], "discount": res["discount"], "total": res["total"],
            "vat_included": res["vat_included"], "bars": res["bars"],
            "warnings": [i["warnings"] for i in res["items"]]}


def main():
    cases = json.loads(CASES_PATH.read_text(encoding="utf-8"))
    check = "--check" in sys.argv
    ok = True
    for c in cases:
        res = calc_offer(c["offer"])
        s = summary(res)
        if check:
            same = s == c["expected"]
            ok &= same
            print(("OK  " if same else "BAD ") + c["name"], s if not same else "")
        else:
            c["expected"] = s
            print("==", c["name"], json.dumps(s, ensure_ascii=False))
            for it in res["items"]:
                for l in it["lines"]:
                    print("   %-9s %-42s %-24s %9.3f × %9.2f = %11.2f" % l)
            for m in res["materials"]:
                print("   mat %-8s %-24s need %8.3f bought %8.3f bars %s" % (m["group"], m["code"], m["need"], m["bought"], m["bars"]))
    if not check:
        text = json.dumps(cases, ensure_ascii=False, indent=1)
        for p in [CASES_PATH, ROOT / "ios" / "OknoCalcTests" / "test-cases.json",
                  ROOT / "android" / "app" / "src" / "test" / "resources" / "test-cases.json"]:
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(text, encoding="utf-8")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
