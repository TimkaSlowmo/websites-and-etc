#!/usr/bin/env python3
"""
Большой набор вариантов изделий (130+) для проверки расчёта, геометрии и распознавания.

  python3 tools/variants.py            — пишет catalog/variants.json (с эталоном из pricing_ref.py)
  python3 tools/variants.py --check    — сверяет и проверяет правила (профили дверей, BKF 50 по высоте,
                                         фигуры, наценки, фурнитура, площади)

Тот же variants.json читают тесты iOS и Android: суммы должны совпасть до тенге.
"""
import json
import math
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import pricing_ref as P  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "catalog" / "variants.json"


# ---------- Конструкторы ----------

def cell(op="fixed", hinge=None, size=None, door=False, inward=True, leaves=1, joint=None, active=None, parts=None):
    c = {"opening": op}
    if size is not None:
        c["size_mm"] = size
    if op in ("turn", "tilt_turn"):
        c["hinge"] = hinge or "left"
    elif op == "tilt":
        c["hinge"] = "bottom"
    elif op == "top_hung":
        c["hinge"] = "top"
    else:
        c["hinge"] = "none"
    if door:
        c["door"] = True
    if not inward:
        c["inward"] = False
    if leaves == 2:
        c.update(leaves=2, joint=joint or "shtulp", active=active or "right")
    if parts:
        c["parts"] = parts
    return c


def sec(size, *cells):
    return {"size_mm": size, "cells": list(cells)}


def fill(cells, total):
    """Размеры ячеек без размера — поровну из остатка (как подгонка в приложениях)."""
    known = sum(c["size_mm"] for c in cells if "size_mm" in c)
    free = [c for c in cells if "size_mm" not in c]
    for k, c in enumerate(free):
        rest = total - known
        c["size_mm"] = rest // len(free) + (1 if k < rest % len(free) else 0)
    return cells


def spec(W, H, split, sections, product="window", shape=None, qty=1, inward=True):
    cross, along = (H, W) if split == "columns" else (W, H)
    for sct in sections:
        fill(sct["cells"], cross)
        assert sum(c["size_mm"] for c in sct["cells"]) == cross, (W, H, sct)
        for c in sct["cells"]:
            if c.get("parts"):
                fill(c["parts"], sct["size_mm"])
                assert sum(q["size_mm"] for q in c["parts"]) == sct["size_mm"], (W, H, c)
    assert sum(x["size_mm"] for x in sections) == along, (W, H, [x["size_mm"] for x in sections])
    s = {"width_mm": W, "height_mm": H, "product": product, "quantity": qty,
         "layout": {"split": split, "sections": sections}, "inward": inward}
    if shape:
        s["shape"] = shape
    return s


def arch(rise):
    return {"kind": "arch", "rise_mm": rise}


def triangle(W, H, apex):
    return {"kind": "triangle", "points": [[apex, 0], [W, H], [0, H]]}


def trapezoid(W, H, top, bottom):
    return {"kind": "trapezoid", "points": [[(W - top) // 2, 0], [(W + top) // 2, 0], [(W + bottom) // 2, H], [(W - bottom) // 2, H]]}


def slope(W, H, left, right):
    return {"kind": "slope", "points": [[0, H - left], [W, H - right], [W, H], [0, H]]}


def house(W, H, side, apex=None):
    a = W // 2 if apex is None else apex
    return {"kind": "polygon", "points": [[a, 0], [W, H - side], [W, H], [0, H], [0, H - side]]}


def chamfer(W, H, c):
    return {"kind": "polygon", "points": [[c, 0], [W - c, 0], [W, c], [W, H], [0, H], [0, c]]}


SEL = {"system_id": "bkt77", "fill_mm": 32, "color_id": "ral7024", "color_inside_id": "", "installation": False}


def V(name, sp, notes="", **sel):
    """Вариант: название, изделие, надписи на эскизе (для распознавания), выбор в расчёте."""
    return {"name": name, "spec": sp, "notes": notes, "selection": {**SEL, **sel}}


def variants():
    v = []
    # ---- A. Прямоугольные окна ----
    v += [
        V("Окно глухое 1000×1200", spec(1000, 1200, "columns", [sec(1000, cell())])),
        V("Окно поворотное левое 700×1400", spec(700, 1400, "columns", [sec(700, cell("turn", "left"))])),
        V("Окно поворотно-откидное правое 800×1500", spec(800, 1500, "columns", [sec(800, cell("tilt_turn", "right"))])),
        V("Окно откидное 900×600", spec(900, 600, "columns", [sec(900, cell("tilt"))])),
        V("Окно верхнеподвесное 1000×700", spec(1000, 700, "columns", [sec(1000, cell("top_hung"))])),
        V("Окно 2 части: глухая + п/о", spec(1400, 1400, "columns", [sec(700, cell()), sec(700, cell("tilt_turn", "right"))])),
        V("Окно 3 части: п/о, глухая, п/о", spec(2100, 1500, "columns", [sec(700, cell("tilt_turn", "left")), sec(700, cell()), sec(700, cell("tilt_turn", "right"))])),
        V("Окно 3 части разной ширины", spec(2400, 1500, "columns", [sec(600, cell("turn", "left")), sec(1200, cell()), sec(600, cell("turn", "right"))])),
        V("Окно 4 части", spec(3200, 1600, "columns", [sec(800, cell()), sec(800, cell("tilt_turn", "left")), sec(800, cell("tilt_turn", "right")), sec(800, cell())])),
        V("Окно с фрамугой откидной сверху", spec(1200, 2000, "rows", [sec(500, cell("tilt")), sec(1500, cell("tilt_turn", "left"))])),
        V("Окно с фрамугой и двумя створками", spec(1600, 2100, "rows", [sec(600, cell()), sec(1500, cell("turn", "left"), cell("tilt_turn", "right"))])),
        V("Окно-сетка 2×3", spec(2700, 1800, "rows", [sec(600, cell(), cell("tilt"), cell()), sec(1200, cell(), cell("tilt_turn", "left"), cell())])),
        V("Окно: колонка из двух ячеек (створка над глухой)", spec(1400, 2200, "columns", [sec(700, cell()), sec(700, cell("tilt_turn", "left", 1500), cell(size=700))])),
        V("Окно: ячейка ряда разделена поперёк", spec(1400, 2200, "rows", [sec(600, cell()), sec(1600, cell(size=700), cell(size=700, parts=[cell("tilt_turn", "left", 1100), cell(size=500)]))])),
        V("Окно: ячейка колонки разделена поперёк", spec(1400, 2200, "columns", [sec(1400, cell(size=600), cell(size=1600, parts=[cell("tilt_turn", "left", 700), cell(size=700)]))])),
        V("Окно со штульпом, активная правая", spec(1400, 1500, "columns", [sec(1400, cell("tilt_turn", leaves=2, joint="shtulp", active="right"))]), notes="левая пассив., правая актив."),
        V("Окно со штульпом, активная левая", spec(1300, 1400, "columns", [sec(1300, cell("turn", leaves=2, joint="shtulp", active="left"))]), notes="актив. слева"),
        V("Окно две створки с импостом", spec(1400, 1400, "columns", [sec(1400, cell("tilt_turn", leaves=2, joint="impost", active="right"))])),
        V("Окно: штульп + глухая сбоку", spec(2200, 1500, "columns", [sec(1400, cell("tilt_turn", leaves=2, active="right")), sec(800, cell())])),
        V("Раздвижное окно 2 створки", spec(2000, 1400, "columns", [sec(1000, cell("slide")), sec(1000, cell("slide"))])),
        V("Окно 3 шт, материалы", spec(1500, 1500, "columns", [sec(750, cell()), sec(750, cell("tilt_turn", "right"))], qty=3)),
        V("Окно двухцветное", spec(1200, 1400, "columns", [sec(1200, cell("tilt_turn", "left"))]), color_inside_id="ral9016"),
        V("Окно, заполнение 40 мм", spec(1500, 1600, "columns", [sec(1500, cell())]), fill_mm=40),
        V("Окно, заполнение 24 мм", spec(1500, 1600, "columns", [sec(750, cell("turn", "left")), sec(750, cell())]), fill_mm=24),
    ]
    # ---- B. Двери ----
    for inward in (False, True):
        d = "внутрь" if inward else "наружу"
        v += [
            V(f"Дверь одностворчатая {d}, петли слева", spec(900, 2100, "columns", [sec(900, cell("turn", "left", door=True, inward=inward))], "door", inward=inward)),
            V(f"Дверь одностворчатая {d}, петли справа", spec(1000, 2200, "columns", [sec(1000, cell("turn", "right", door=True, inward=inward))], "door", inward=inward)),
            V(f"Дверь с фрамугой {d}", spec(1000, 2700, "rows", [sec(500, cell()), sec(2200, cell("turn", "left", door=True, inward=inward))], "door", inward=inward)),
            V(f"Дверь с боковой глухой частью {d}", spec(1500, 2200, "columns", [sec(1000, cell("turn", "right", door=True, inward=inward)), sec(500, cell())], "door", inward=inward)),
            V(f"Дверь двухстворчатая штульп {d}, активная правая", spec(1600, 2200, "columns", [sec(1600, cell("turn", door=True, inward=inward, leaves=2, joint="shtulp", active="right"))], "door", inward=inward), notes="пасив. / актив."),
            V(f"Дверь двухстворчатая штульп {d}, активная левая", spec(1500, 2100, "columns", [sec(1500, cell("turn", door=True, inward=inward, leaves=2, joint="shtulp", active="left"))], "door", inward=inward), notes="актив. / пассив."),
            V(f"Дверь двухстворчатая с импостом {d}", spec(1800, 2200, "columns", [sec(1800, cell("turn", door=True, inward=inward, leaves=2, joint="impost", active="right"))], "door", inward=inward)),
            V(f"Дверь двухстворчатая с фрамугой {d}", spec(1800, 2700, "rows", [sec(500, cell()), sec(2200, cell("turn", door=True, inward=inward, leaves=2, active="right"))], "door", inward=inward), notes="пассив. актив."),
            V(f"Дверь двухстворчатая с фрамугой и боковыми {d}", spec(3000, 2700, "rows", [sec(500, cell(), cell(), cell()), sec(2200, cell(size=700), cell("turn", door=True, inward=inward, leaves=2, active="right", size=1600), cell(size=700))], "door", inward=inward)),
            V(f"Дверь под ключ с монтажом {d}", spec(1000, 2100, "columns", [sec(1000, cell("turn", "left", door=True, inward=inward))], "door", inward=inward), installation=True),
        ]
    v += [
        V("Балконный блок: дверь + окно", spec(2000, 2200, "columns", [sec(800, cell("tilt_turn", "left", door=True)), sec(1200, cell(size=800), cell("tilt_turn", "right", 1400))], "balcony_block")),
        V("Дверь 2 шт", spec(900, 2100, "columns", [sec(900, cell("turn", "left", door=True))], "door", qty=2)),
    ]
    # ---- C. Арки ----
    v += [
        V("Арка 1400×2600, стрелка 500, под ней 2 части", spec(1400, 2600, "rows", [sec(500, cell()), sec(2100, cell(size=700), cell(size=700, parts=[cell("tilt_turn", "right", 1500), cell(size=600)]))], shape=arch(500)), notes="услуга гиба"),
        V("Арка 1200×2000, стрелка 300, одна створка", spec(1200, 2000, "rows", [sec(300, cell()), sec(1700, cell("tilt_turn", "left"))], shape=arch(300))),
        V("Полуциркульная арка 1200×1800 (стрелка 600)", spec(1200, 1800, "rows", [sec(600, cell()), sec(1200, cell("turn", "left"), cell("turn", "right"))], shape=arch(600)), notes="за сложность"),
        V("Арка без фрамуги, вся глухая", spec(1000, 1600, "columns", [sec(1000, cell())], shape=arch(250))),
        V("Арка 3 колонки", spec(2400, 2200, "columns", [sec(800, cell()), sec(800, cell("tilt_turn", "left")), sec(800, cell())], shape=arch(400))),
        V("Арка с откидной фрамугой", spec(1500, 2200, "rows", [sec(400, cell("tilt")), sec(1800, cell("tilt_turn", "right"))], shape=arch(400))),
        V("Арочная дверь наружу", spec(1000, 2400, "rows", [sec(500, cell()), sec(1900, cell("turn", "left", door=True, inward=False))], "door", shape=arch(500), inward=False)),
        V("Арочная дверь двухстворчатая внутрь", spec(1600, 2600, "rows", [sec(600, cell()), sec(2000, cell("turn", door=True, leaves=2, active="right"))], "door", shape=arch(600)), notes="пассив. актив."),
        V("Арка, гиб выключен", spec(1400, 2000, "rows", [sec(400, cell()), sec(1600, cell())], shape=arch(400)), bending_off=True),
        V("Арка, сложность выключена", spec(1400, 2000, "rows", [sec(400, cell()), sec(1600, cell("tilt_turn", "left"))], shape=arch(400)), complexity_off=True),
        V("Арка, всё выключено", spec(1400, 2000, "rows", [sec(400, cell()), sec(1600, cell())], shape=arch(400)), complexity_off=True, bending_off=True),
        V("Пологая арка 2000×1600, стрелка 200", spec(2000, 1600, "rows", [sec(200, cell()), sec(1400, cell(), cell("tilt_turn", "right"))], shape=arch(200))),
        V("Арка под ключ с монтажом", spec(1200, 2000, "rows", [sec(400, cell()), sec(1600, cell("tilt_turn", "left"))], shape=arch(400)), installation=True),
        V("Арка: вся створка поворотная (фигурная створка)", spec(1000, 1600, "columns", [sec(1000, cell("turn", "left"))], shape=arch(500))),
        V("Арка 2 шт", spec(1200, 2000, "rows", [sec(400, cell()), sec(1600, cell("tilt_turn", "left"))], shape=arch(400), qty=2)),
    ]
    # ---- D. Треугольники ----
    v += [
        V("Треугольник 2100×2300, ряд 1600, створка посередине", spec(2100, 2300, "rows", [sec(700, cell()), sec(1600, cell(size=810), cell("tilt_turn", "left", 480), cell(size=810))], shape=triangle(2100, 2300, 1050)), notes="за сложность"),
        V("Треугольник глухой равнобедренный", spec(1800, 1200, "columns", [sec(1800, cell())], shape=triangle(1800, 1200, 900))),
        V("Прямоугольный треугольник (вершина слева)", spec(1500, 1500, "columns", [sec(1500, cell())], shape=triangle(1500, 1500, 0))),
        V("Прямоугольный треугольник (вершина справа)", spec(1600, 1000, "columns", [sec(1600, cell())], shape=triangle(1600, 1000, 1600))),
        V("Треугольник, вершина смещена", spec(2400, 1400, "columns", [sec(2400, cell())], shape=triangle(2400, 1400, 800))),
        V("Треугольник с двумя колонками", spec(2000, 1600, "columns", [sec(1000, cell()), sec(1000, cell())], shape=triangle(2000, 1600, 1000))),
        V("Треугольник с поворотной створкой внизу", spec(2400, 2000, "rows", [sec(1000, cell()), sec(1000, cell(size=800), cell("turn", "left", 800), cell(size=800))], shape=triangle(2400, 2000, 1200))),
        V("Треугольник, сложность выключена", spec(1800, 1200, "columns", [sec(1800, cell())], shape=triangle(1800, 1200, 900)), complexity_off=True),
        V("Треугольник под ключ", spec(2100, 1500, "rows", [sec(700, cell()), sec(800, cell(), cell())], shape=triangle(2100, 1500, 1050)), installation=True),
        V("Треугольник 3 шт", spec(1200, 900, "columns", [sec(1200, cell())], shape=triangle(1200, 900, 600), qty=3)),
        V("Высокий узкий треугольник", spec(900, 2500, "columns", [sec(900, cell())], shape=triangle(900, 2500, 450))),
        V("Треугольник: фрамуга и 2 створки", spec(3000, 2400, "rows", [sec(900, cell()), sec(1500, cell(size=750), cell("tilt_turn", "left", 750), cell("tilt_turn", "right", 750), cell(size=750))], shape=triangle(3000, 2400, 1500))),
    ]
    # ---- E. Трапеции ----
    v += [
        V("Трапеция: верх 2700, низ 1500, 3 части", spec(2700, 1450, "columns", [sec(600, cell()), sec(1500, cell("turn", "left")), sec(600, cell())], shape=trapezoid(2700, 1450, 2700, 1500)), notes="30°"),
        V("Трапеция с узким верхом 1200/2400", spec(2400, 1600, "columns", [sec(600, cell()), sec(1200, cell("tilt_turn", "left")), sec(600, cell())], shape=trapezoid(2400, 1600, 1200, 2400))),
        V("Трапеция глухая", spec(2000, 1000, "columns", [sec(2000, cell())], shape=trapezoid(2000, 1000, 1400, 2000))),
        V("Трапеция широкая с узким низом, глухая", spec(3000, 1200, "columns", [sec(3000, cell())], shape=trapezoid(3000, 1200, 3000, 2000))),
        V("Трапеция с фрамугой", spec(2400, 2000, "rows", [sec(600, cell()), sec(1400, cell(), cell("tilt_turn", "right"))], shape=trapezoid(2400, 2000, 1600, 2400))),
        V("Трапеция 4 части", spec(3200, 1800, "columns", [sec(800, cell()), sec(800, cell("tilt_turn", "left")), sec(800, cell("tilt_turn", "right")), sec(800, cell())], shape=trapezoid(3200, 1800, 2000, 3200))),
        V("Трапеция, сложность выключена", spec(2000, 1000, "columns", [sec(2000, cell())], shape=trapezoid(2000, 1000, 1400, 2000)), complexity_off=True),
        V("Трапеция под ключ", spec(2400, 1600, "columns", [sec(1200, cell()), sec(1200, cell("turn", "right"))], shape=trapezoid(2400, 1600, 1600, 2400)), installation=True),
        V("Трапеция-дверь (скошенные бока)", spec(1600, 2300, "rows", [sec(300, cell()), sec(2000, cell("turn", "left", door=True))], "door", shape=trapezoid(1600, 2300, 1400, 1600))),
        V("Трапеция 2 шт", spec(1800, 1200, "columns", [sec(1800, cell())], shape=trapezoid(1800, 1200, 1000, 1800), qty=2)),
    ]
    # ---- F. Скосы ----
    v += [
        V("Скос: левая 1500, правая 2100, 2 части", spec(1800, 2100, "columns", [sec(900, cell()), sec(900, cell("turn", "right"))], shape=slope(1800, 2100, 1500, 2100))),
        V("Скос: левая выше", spec(2000, 1800, "columns", [sec(1000, cell("tilt_turn", "left")), sec(1000, cell())], shape=slope(2000, 1800, 1800, 1200))),
        V("Скос глухой", spec(1500, 1500, "columns", [sec(1500, cell())], shape=slope(1500, 1500, 900, 1500))),
        V("Скос 3 колонки", spec(2700, 2400, "columns", [sec(900, cell()), sec(900, cell("tilt_turn", "left")), sec(900, cell())], shape=slope(2700, 2400, 1800, 2400))),
        V("Скос с фрамугой", spec(1600, 2200, "rows", [sec(700, cell()), sec(1500, cell("tilt_turn", "right"))], shape=slope(1600, 2200, 1700, 2200))),
        V("Скос крутой", spec(1200, 2400, "columns", [sec(1200, cell())], shape=slope(1200, 2400, 800, 2400))),
        V("Скос, сложность выключена", spec(1500, 1500, "columns", [sec(1500, cell())], shape=slope(1500, 1500, 900, 1500)), complexity_off=True),
        V("Скос под ключ", spec(1800, 2000, "columns", [sec(900, cell()), sec(900, cell("tilt_turn", "right"))], shape=slope(1800, 2000, 1400, 2000)), installation=True),
        V("Скошенная дверь", spec(1000, 2600, "columns", [sec(1000, cell(size=400), cell("turn", "left", 2200, door=True))], "door", shape=slope(1000, 2600, 2400, 2600))),
        V("Скос 2 шт", spec(1500, 1500, "columns", [sec(1500, cell())], shape=slope(1500, 1500, 1000, 1500), qty=2)),
    ]
    # ---- G. «Домики» и многоугольники ----
    v += [
        V("Домик 2000×2400, боковины 1600, 2 части", spec(2000, 2400, "rows", [sec(800, cell()), sec(1600, cell("tilt_turn", "left"), cell())], shape=house(2000, 2400, 1600))),
        V("Домик глухой", spec(1800, 2000, "columns", [sec(1800, cell())], shape=house(1800, 2000, 1400))),
        V("Домик 3 колонки", spec(2700, 2600, "columns", [sec(900, cell()), sec(900, cell("tilt_turn", "right")), sec(900, cell())], shape=house(2700, 2600, 1800))),
        V("Домик с низкой крышей", spec(2400, 1800, "rows", [sec(400, cell()), sec(1400, cell(), cell("turn", "right"))], shape=house(2400, 1800, 1400))),
        V("Домик несимметричный", spec(2000, 2200, "columns", [sec(2000, cell())], shape=house(2000, 2200, 1500, 700))),
        V("Домик-дверь", spec(1200, 2800, "rows", [sec(600, cell()), sec(2200, cell("turn", "left", door=True))], "door", shape=house(1200, 2800, 2200))),
        V("Срезанные углы 2000×1500", spec(2000, 1500, "columns", [sec(2000, cell())], shape=chamfer(2000, 1500, 300))),
        V("Срезанные углы, 2 части", spec(2400, 1600, "columns", [sec(1200, cell()), sec(1200, cell("tilt_turn", "right"))], shape=chamfer(2400, 1600, 400))),
        V("Шестиугольник по точкам", spec(2000, 1600, "columns", [sec(2000, cell())], shape={"kind": "polygon", "points": [[500, 0], [1500, 0], [2000, 800], [1500, 1600], [500, 1600], [0, 800]]})),
        V("Домик, сложность выключена", spec(1800, 2000, "columns", [sec(1800, cell())], shape=house(1800, 2000, 1400)), complexity_off=True),
    ]
    # ---- H. Фасады BKF 50 ----
    for H in (2500, 3000, 3001, 3500, 3800, 3801, 4200, 4500, 4800):
        v.append(V(f"Фасад BKF 50 5000×{H}", spec(5000, H, "columns", [sec(1000, cell(size=1000), cell(size=H - 1000)) for _ in range(5)], "facade"), notes="BKF 50", system_id="bkf50"))
    v += [
        V("Фасад BKF 50 5300×3500, полоса 1200, створки 1300", spec(5300, 3500, "columns", [
            sec(1060, cell(size=1200), cell(size=2300)), sec(1060, cell(size=1200), cell("top_hung", size=1300), cell(size=1000)),
            sec(1060, cell(size=1200), cell(size=2300)), sec(1060, cell(size=1200), cell("top_hung", size=1300), cell(size=1000)),
            sec(1060, cell(size=1200), cell(size=2300))], "facade"), notes="BKF 50", system_id="bkf50"),
        V("Фасад BKF 50 с дверью", spec(4000, 3200, "columns", [sec(1200, cell(size=1000), cell(size=2200)), sec(1600, cell(size=1000), cell("turn", door=True, leaves=2, active="right", size=2200)), sec(1200, cell(size=1000), cell(size=2200))], "facade"), notes="BKF 50", system_id="bkf50"),
        V("Фасад BKF 50 трапеция", spec(4000, 3000, "columns", [sec(1000, cell()), sec(2000, cell()), sec(1000, cell())], "facade", shape=trapezoid(4000, 3000, 2000, 4000)), notes="BKF 50", system_id="bkf50"),
        V("Фасад BKF 50 скос", spec(4500, 3600, "columns", [sec(1500, cell()), sec(1500, cell()), sec(1500, cell())], "facade", shape=slope(4500, 3600, 2800, 3600)), notes="BKF 50", system_id="bkf50"),
        V("Фасад BKF 50 под ключ", spec(3000, 2800, "rows", [sec(800, cell(), cell(), cell()), sec(2000, cell(), cell("top_hung"), cell())], "facade"), notes="BKF 50", system_id="bkf50", installation=True),
        V("Фасад BKF 50 треугольный", spec(4000, 2800, "columns", [sec(2000, cell()), sec(2000, cell())], "facade", shape=triangle(4000, 2800, 2000)), notes="BKF 50", system_id="bkf50"),
    ]
    return v


def offers(vs):
    """Каждый вариант — отдельное КП; половина — «под ключ», половина — материалы с раскроем."""
    cases = []
    for i, x in enumerate(vs):
        turnkey = i % 2 == 1 or x["selection"].get("installation")
        opt = {"scope": "turnkey" if turnkey else "materials", "cutting": i % 3 != 0, "gasket_round": i % 4 != 1, "discount_percent": 5 if i % 7 == 0 else 0}
        cases.append({"name": x["name"], "offer": {"options": opt, "items": [{"spec": x["spec"], "selection": x["selection"]}]}})
    # Несколько смешанных КП: общий раскрой по разным изделиям
    groups = [(0, 13, 37, 52), (20, 30, 64, 77, 90), (5, 45, 60, 85, 100, 110)]
    for g in groups:
        g = [k for k in g if k < len(vs)]
        cases.append({"name": "Смешанное КП: " + ", ".join(vs[k]["name"] for k in g),
                      "offer": {"options": {"scope": "materials", "cutting": True, "gasket_round": True, "discount_percent": 0},
                                "items": [{"spec": vs[k]["spec"], "selection": vs[k]["selection"]} for k in g]}})
    return cases


# ---------- Проверка правил ----------

def analytic_area(sp):
    """Площадь по формулам (независимо от расчёта)."""
    W, H = sp["width_mm"], sp["height_mm"]
    s = sp.get("shape")
    if not s:
        return W * H / 1e6
    if s["kind"] == "arch":
        h = min(s["rise_mm"], W / 2, H)
        R = (W * W / 4 + h * h) / (2 * h)
        half = math.asin((W / 2) / R)
        seg = R * R * half - (W / 2) * (R - h)
        return (W * (H - h) + seg) / 1e6
    pts = s["points"]
    a = 0
    for i in range(len(pts)):
        x1, y1 = pts[i]
        x2, y2 = pts[(i + 1) % len(pts)]
        a += x1 * y2 - x2 * y1
    return abs(a) / 2 / 1e6


def arc_len(sp):
    s = sp.get("shape")
    if not s or s["kind"] != "arch":
        return 0
    W = sp["width_mm"]
    h = min(s["rise_mm"], W / 2)
    R = (W * W / 4 + h * h) / (2 * h)
    return 2 * R * math.asin((W / 2) / R) / 1000


def leaves(layout):
    out = []

    def walk(cells):
        for c in cells:
            if c.get("parts"):
                walk(c["parts"])
            else:
                out.append(c)
    for s in layout["sections"]:
        walk(s["cells"])
    return out


def check_rules(x, res_item, scope):
    """Правила заказчика, проверяемые по строкам расчёта. Возвращает список ошибок."""
    sp, sel = x["spec"], x["selection"]
    errs = []
    codes = {l[2] for l in res_item["lines"] if l[2]}
    roles = {l[1]: l for l in res_item["lines"]}
    lv = leaves(sp["layout"])
    doors = [c for c in lv if c.get("door")]
    kind = (sp.get("shape") or {}).get("kind", "rect")
    # Площадь
    a = analytic_area(sp)
    if abs(res_item["area_m2"] - a) > max(0.01, 0.01 * a):
        errs.append(f"площадь {res_item['area_m2']} ≠ {a:.4f}")
    # Наценки за фигуру
    has_c = "Наценка за сложность" in roles
    has_b = "Услуга гиба" in roles
    if has_c != (kind != "rect" and not sel.get("complexity_off")):
        errs.append(f"наценка за сложность: {has_c}")
    if has_b != (kind == "arch" and not sel.get("bending_off")):
        errs.append(f"услуга гиба: {has_b}")
    if has_b and abs(roles["Услуга гиба"][3] - arc_len(sp)) > 0.01:
        errs.append(f"длина дуги {roles['Услуга гиба'][3]:.3f} ≠ {arc_len(sp):.3f}")
    if sel["system_id"] == "bkt77":
        if sp["product"] == "door":
            out = not doors[0].get("inward", True) if doors else not sp.get("inward", True)
            want = {"WDT.77.F0004", "WDT.67.G0003"} if out else {"WDT.77.F0005", "WDT.67.G0003"}
            bad = {"WDT.77.F0005"} if out else {"WDT.77.F0004"}
            if not want <= codes or bad & codes or "WDT.77.F0002" in codes:
                errs.append(f"рама/штапик двери: {sorted(c for c in codes if 'F000' in c or 'G000' in c)}")
            for c in doors:
                o = not c.get("inward", True)
                need = {"WDT.77.V0007", "WDT.77.P0003"} if o else {"WDT.77.V0008", "WDT.77.P0002"}
                if c.get("leaves") == 2 and c.get("joint", "shtulp") == "shtulp":
                    need.add("WDT.77.A0003" if o else "WDT.77.A0004")
                if not need <= codes:
                    errs.append(f"дверь {'наружу' if o else 'внутрь'}: нет {sorted(need - codes)}")
        else:
            if "WDT.77.F0002" not in codes:
                errs.append("нет рамы F0002")
            if any(c.get("leaves") == 2 and c.get("joint", "shtulp") == "shtulp" and not c.get("door") for c in lv) and "WDT.77.A0001" not in codes:
                errs.append("нет оконного штульпа A0001")
        # Фурнитура (считается только «под ключ»)
        hw = {l[1]: l[3] for l in res_item["lines"] if l[0] == "hardware"}
        if scope != "turnkey":
            hw = None
        n_door = sum(1 for c in doors if c.get("leaves") != 2)
        n_pair = sum(1 for c in doors if c.get("leaves") == 2)
        got_door = sum(q for k, q in (hw or {}).items() if k.startswith("Дверная фурнитура, одностворчатая"))
        got_pair = sum(q for k, q in (hw or {}).items() if k.startswith("Дверная фурнитура, двухстворчатая"))
        if hw is not None and (got_door, got_pair) != (n_door, n_pair):
            errs.append(f"дверная фурнитура {got_door}/{got_pair}, ждали {n_door}/{n_pair}")
    if sel["system_id"] == "bkf50":
        H = sp["height_mm"]
        k = 5 if H <= 3000 else 6 if H <= 3800 else 7
        want = {f"FST.50.S000{k}", f"FST.50.R000{k}"}
        other = {c for c in codes if c.startswith("FST.50.S000") or c.startswith("FST.50.R000")} - want
        if not want <= codes or other:
            errs.append(f"BKF 50 при высоте {H}: {sorted(c for c in codes if c.startswith('FST.50.S') or c.startswith('FST.50.R'))}")
        if (H > 4500) != ("height_over" in res_item["warnings"]):
            errs.append(f"предупреждение о высоте {H}: {res_item['warnings']}")
    if res_item["unit_total"] <= 0 or any(math.isnan(l[5]) for l in res_item["lines"]):
        errs.append("нулевая или NaN сумма")
    return errs


def main():
    vs = variants()
    cases = offers(vs)
    check = "--check" in sys.argv
    bad = 0
    old = json.loads(OUT.read_text(encoding="utf-8")) if check and OUT.exists() else None
    for i, c in enumerate(cases):
        res = P.calc_offer(c["offer"])
        c["expected"] = P.summary(res)
        if i < len(vs):
            errs = check_rules(vs[i], res["items"][0], c["offer"]["options"]["scope"])
            if errs:
                bad += 1
                print("ПРАВИЛА", vs[i]["name"], "—", "; ".join(errs))
        if old and (i >= len(old) or old[i]["expected"] != c["expected"]):
            bad += 1
            print("ЭТАЛОН ИЗМЕНИЛСЯ", c["name"])
    if not check:
        OUT.write_text(json.dumps(cases, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        (ROOT / "tools" / "variants-sketches.json").write_text(json.dumps(vs, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"вариантов: {len(vs)}, КП: {len(cases)}, ошибок: {bad}")
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
