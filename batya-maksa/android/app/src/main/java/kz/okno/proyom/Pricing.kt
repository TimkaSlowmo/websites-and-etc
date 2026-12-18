package kz.okno.proyom

import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max

/** Выбор по каталогу для конкретного изделия. overrides — замены профилей по рекомендации (роль → артикул).
 *  complexityOff / bendingOff — у фигурного изделия выключены наценка за сложность / услуга гиба (по умолчанию включены). */
data class Selection(
    val systemId: String = "",
    val fillMm: Int = 32,
    val colorId: String = "",
    val colorInsideId: String = "",
    val installation: Boolean = false,
    val overrides: List<Pair<String, String>> = emptyList(),
    val complexityOff: Boolean = false,
    val bendingOff: Boolean = false,
) {
    fun override(role: String): String? = overrides.firstOrNull { it.first == role }?.second
    fun withOverride(role: String, code: String?): Selection =
        copy(overrides = overrides.filter { it.first != role } + listOfNotNull(code?.let { role to it }))

    fun toJson(): JSONObject = JSONObject().put("system_id", systemId).put("fill_mm", fillMm).put("color_id", colorId)
        .put("color_inside_id", colorInsideId).put("installation", installation)
        .put("overrides", JSONArray(overrides.map { JSONObject().put("role", it.first).put("code", it.second) }))
        .put("complexity_off", complexityOff).put("bending_off", bendingOff)

    companion object {
        fun fromJson(o: JSONObject?) = if (o == null) Selection() else Selection(
            o.optString("system_id"), o.optInt("fill_mm", 32), o.optString("color_id"),
            o.optString("color_inside_id"), o.optBoolean("installation"),
            o.optJSONArray("overrides").objects().map { it.optString("role") to it.optString("code") },
            o.optBoolean("complexity_off"), o.optBoolean("bending_off"),
        )
    }
}

/** Что входит в КП: материалы (как КП BKM Aluminium) или изделие под ключ. */
enum class OfferScope(val key: String, val title: String) {
    MATERIALS("materials", "Материалы"), TURNKEY("turnkey", "Под ключ");
    companion object { fun of(k: String?) = if (k == "turnkey") TURNKEY else MATERIALS }
}

data class OfferOptions(
    val scope: OfferScope = OfferScope.MATERIALS,
    val cutting: Boolean = true,
    val gasketRound: Boolean = true,
    val discountPercent: Double = 0.0,
    val objectName: String = "",
) {
    fun toJson(): JSONObject = JSONObject().put("scope", scope.key).put("cutting", cutting).put("gasket_round", gasketRound)
        .put("discount_percent", discountPercent).put("object_name", objectName)

    companion object {
        fun fromJson(o: JSONObject?) = if (o == null) OfferOptions() else OfferOptions(
            OfferScope.of(o.optString("scope")), o.optBoolean("cutting", true), o.optBoolean("gasket_round", true),
            o.optDouble("discount_percent", 0.0), o.optString("object_name"),
        )
    }
}

/** Окно в КП. */
data class Position(
    val id: String = UUID.randomUUID().toString(),
    val mark: String = "ОК-1",
    val spec: WindowSpec = WindowSpec(),
    val selection: Selection = Selection(),
) {
    fun toJson(): JSONObject = JSONObject().put("id", id).put("mark", mark).put("spec", spec.toJson()).put("selection", selection.toJson())

    companion object {
        fun fromJson(o: JSONObject) = Position(
            o.optString("id").ifEmpty { UUID.randomUUID().toString() }, o.optString("mark", "ОК-1"),
            WindowSpec.fromJson(o.optJSONObject("spec") ?: JSONObject()), Selection.fromJson(o.optJSONObject("selection")),
        )
    }
}

enum class LineGroup(val title: String) {
    PROFILE("Профили"), GASKET("Уплотнители"), ACCESSORY("Комплектующие"), GLASS("Заполнение"),
    HARDWARE("Фурнитура"), COLOR("Цвет"), SHAPE("Сложная форма"), LABOR("Изготовление"), INSTALL("Монтаж"),
}

data class PriceLine(
    val group: LineGroup, val title: String, val code: String, val qty: Double, val unit: String, val price: Double,
    val amount: Double, val note: String = "",
) {
    val detail: String
        get() = if (group == LineGroup.COLOR) "+%.0f%% к профилям".format(qty)
        else if (group == LineGroup.SHAPE && unit == "%") "+%.0f%% к стоимости изделия".format(qty)
        else (if (unit == "шт") "%.0f".format(qty) else "%.2f".format(qty)) + " $unit × " + Money.format(price, "KZT") +
            (if (note.isEmpty()) "" else " · $note")
}

/** Нестандартный размер: предупреждение и рекомендуемый профиль. */
data class LimitWarning(val kind: String, val text: String, val role: String, val code: String, val rec: String, val applied: Boolean)

/** Расчёт одного окна в составе КП (цены за 1 шт). */
data class Breakdown(
    val lines: List<PriceLine>, val warnings: List<String>, val limits: List<LimitWarning>, val subtotal: Double, val markup: Double,
    val unitTotal: Double, val quantity: Int, val total: Double, val areaM2: Double, val currency: String,
) {
    fun sum(g: LineGroup) = lines.filter { it.group == g }.sumOf { it.amount }
    val pricePerM2: Double get() = if (areaM2 > 0) unitTotal / areaM2 else 0.0
}

/** Строка спецификации материалов по всему КП. */
data class MaterialLine(
    val group: LineGroup, val code: String, val name: String, val colorKey: String, val unit: String,
    val need: Double, val bought: Double, val bars: Int?, val barMm: Double?, val packM: Double?,
    val price: Double, val amount: Double, val kg: Double,
) {
    val wastePercent: Double get() = if (bought > 0) max(0.0, (bought - need) / bought * 100) else 0.0
}

data class OfferBreakdown(
    val items: List<Breakdown>, val materials: List<MaterialLine>, val subtotal: Double, val discount: Double,
    val total: Double, val vatIncluded: Double, val areaM2: Double, val weightKg: Double, val currency: String,
) {
    val bars: Map<String, Int>
        get() = materials.filter { it.group == LineGroup.PROFILE && it.bars != null }
            .groupBy { it.code }.mapValues { e -> e.value.sumOf { it.bars ?: 0 } }
}

/** Детали изделия (мм) и величины для расчёта, створки (для проверок), комплекты фурнитуры, доп. предупреждения. */
class Geometry(
    val v: Map<String, Double>,
    val pieces: Map<String, List<Int>>,
    val sashes: List<SashInfo>,
    val hardware: Map<String, Int> = emptyMap(),
    val extra: List<Pair<String, String>> = emptyList(),
) {
    operator fun get(k: String) = v[k] ?: 0.0
}

data class SashInfo(val ow: Int, val oh: Int, val gw: Int, val gh: Int, val name: String, val door: Boolean)

/** Та же логика, что в tools/pricing_ref.py и в iOS (PricingEngine.swift). */
object Pricing {

    private val piecesOf = mapOf(
        "frame_perimeter_m" to "frame", "impost_length_m" to "impost", "sash_perimeter_m" to "sash", "door_perimeter_m" to "door",
        "door_width_m" to "threshold", "bead_length_m" to "bead", "vert_len_m" to "vert", "horiz_len_m" to "horiz", "grid_len_m" to "grid",
        "door_out_perimeter_m" to "door_out", "door_in_perimeter_m" to "door_in",
        "door_out_width_m" to "threshold_out", "door_in_width_m" to "threshold_in",
        "door_out_shtulp_m" to "dshtulp_out", "door_in_shtulp_m" to "dshtulp_in", "sash_shtulp_m" to "wshtulp",
    )
    private val hardwareOrder = listOf("tilt_turn", "turn", "tilt", "top_hung", "slide", "door", "door_double")

    private fun r0(x: Double) = floor(x + 0.5)

    /** Стороны области: true — рама, false — импост (лево, верх, право, низ). */
    private data class Edges(val l: Boolean, val t: Boolean, val r: Boolean, val b: Boolean)

    fun geometry(spec: WindowSpec, system: SystemDef): Geometry {
        val geo = system.geo ?: Geo()
        val f = geo.frameFace
        val i2 = geo.impostFace / 2
        val ov = geo.sashOverlap.toInt()
        val sf = geo.sashFace.toInt()
        val df = geo.doorFace.toInt()
        val bd = geo.beadDeduct.toInt()
        val gap = geo.glassGap.toInt()
        val w = spec.widthMm
        val h = spec.heightMm
        val cols = spec.layout.split == Split.COLUMNS
        val doorProduct = spec.product == Product.DOOR
        val g = HashMap<String, Double>()
        fun add(k: String, v: Double) { g[k] = (g[k] ?: 0.0) + v }
        val p = HashMap<String, MutableList<Int>>()
        fun pc(k: String) = p.getOrPut(k) { mutableListOf() }
        val hw = HashMap<String, Int>()
        fun addHw(k: String) { hw[k] = (hw[k] ?: 0) + 1 }
        val sashes = mutableListOf<SashInfo>()
        val extra = mutableListOf<Pair<String, String>>()
        val poly = Outline.polygon(spec)
        var light: List<PolyPoint>? = null
        if (poly != null) {
            val fr = Outline.pieces(poly, if (doorProduct) h.toDouble() else null)
            pc("frame").addAll(fr.map { r0(it.length).toInt() })
            g["arc_m"] = fr.filter { it.arc }.fold(0.0) { a, x -> a + x.length } / 1000
            val n = poly.size
            g["frame_corners"] = (0 until n).count { !(poly[it].arc && poly[(it + 1) % n].arc) }.toDouble()
            g["area_m2"] = Outline.area(poly) / 1_000_000
            pc("vert"); pc("horiz")
            for (x in Outline.pieces(poly)) pc(if (x.vertical) "vert" else "horiz").add(r0(x.length).toInt())
            light = Outline.inset(poly, f)
        } else {
            pc("frame").addAll(if (doorProduct) listOf(w, h, h) else listOf(w, w, h, h))
            g["frame_corners"] = 4.0
            g["area_m2"] = w.toDouble() * h / 1_000_000
            pc("vert").addAll(listOf(h, h))
            pc("horiz").addAll(listOf(w, w))
        }
        val panes = mutableListOf<Triple<Double, Double, Boolean>>()
        fun dd(frame: Boolean) = if (frame) f else i2

        fun rectPane(glw: Int, glh: Int, inSash: Boolean) {
            pc("bead").addAll(listOf(glw, glw, glh - 2 * bd, glh - 2 * bd))
            val gw = max(glw - 2 * gap, 50)
            val gh = max(glh - 2 * gap, 50)
            panes += Triple((gw * gh).toDouble(), (2 * (gw + gh)).toDouble(), inSash)
        }

        fun rectLeaf(lw: Int, lh: Int, name: String, door: Boolean, inward: Boolean, owGiven: Int? = null): Int {
            val ow = owGiven ?: (lw + 2 * ov)
            val oh = lh + 2 * ov
            val face = if (door) df else sf
            val glw = ow - 2 * face
            val glh = oh - 2 * face
            if (door) {
                pc("door").addAll(listOf(ow, ow, oh, oh))
                pc(if (inward) "door_in" else "door_out").addAll(listOf(ow, ow, oh, oh))
                add("doors", 1.0)
            } else {
                pc("sash").addAll(listOf(ow, ow, oh, oh))
                add("sashes", 1.0)
            }
            sashes += SashInfo(ow, oh, glw - 2 * gap, glh - 2 * gap, name, door)
            rectPane(glw, glh, true)
            return oh
        }

        fun leaf(x0: Double, y0: Double, cw: Double, ch: Double, e: Edges, cell: Cell, path: List<Int>) {
            val lw = r0(cw - dd(e.l) - dd(e.r)).toInt()
            val lh = r0(ch - dd(e.t) - dd(e.b)).toInt()
            val op = cell.opening
            val door = cell.door && op != Opening.FIXED
            val inward = cell.inward
            val name = (if (door) "Дверь " else "Створка ") + path.joinToString(".") { (it + 1).toString() }
            val pair = cell.leaves == 2 && (op == Opening.TURN || op == Opening.TILT_TURN)
            var clipped: List<PolyPoint>? = null
            val lt = light
            if (lt != null) {
                val rect = listOf(PolyPoint(x0 + dd(e.l), y0 + dd(e.t)), PolyPoint(x0 + cw - dd(e.r), y0 + dd(e.t)),
                    PolyPoint(x0 + cw - dd(e.r), y0 + ch - dd(e.b)), PolyPoint(x0 + dd(e.l), y0 + ch - dd(e.b)))
                val full = (rect[1].x - rect[0].x) * (rect[2].y - rect[1].y)
                val c = Outline.clip(rect, lt)
                val a = if (c.isEmpty()) 0.0 else Outline.area(c)
                if (a < 2500) return                       // ячейка вне контура
                if (a < full * 0.99) clipped = c           // контур срезает больше 1 % проёма — фигурная ячейка
            }
            val cl = clipped
            if (cl != null) {
                if (op == Opening.FIXED) {
                    for (x in Outline.pieces(cl)) pc("bead").add(r0(x.length).toInt())
                    val gl = Outline.inset(cl, gap.toDouble())
                    if (gl.isNotEmpty()) panes += Triple(Outline.area(gl), Outline.pieces(gl).fold(0.0) { a, x -> a + x.length }, false)
                    return
                }
                val o = Outline.inset(cl, -ov.toDouble())
                val face = if (door) df else sf
                val key = if (door) (if (inward) "door_in" else "door_out") else "sash"
                for (x in Outline.pieces(o)) {
                    val v = r0(x.length).toInt()
                    pc(key).add(v)
                    if (door) pc("door").add(v)
                }
                if (door) {
                    add("doors", 1.0)
                    addHw("door")
                    pc(if (inward) "threshold_in" else "threshold_out").add(lw)
                    pc("threshold").add(lw)
                } else {
                    add("sashes", 1.0)
                    addHw(op.key)
                }
                val bead = Outline.inset(o, face.toDouble())
                if (bead.isNotEmpty()) {
                    for (x in Outline.pieces(bead)) pc("bead").add(r0(x.length).toInt())
                    val gl = Outline.inset(bead, gap.toDouble())
                    if (gl.isNotEmpty()) panes += Triple(Outline.area(gl), Outline.pieces(gl).fold(0.0) { a, x -> a + x.length }, true)
                }
                val ow = r0(o.maxOf { it.x } - o.minOf { it.x }).toInt()
                val oh = r0(o.maxOf { it.y } - o.minOf { it.y }).toInt()
                sashes += SashInfo(ow, oh, ow - 2 * face - 2 * gap, oh - 2 * face - 2 * gap, name, door)
                extra += "shaped_sash" to "$name: фигурная створка — уточните конструкцию у технолога"
                return
            }
            if (op == Opening.FIXED) { rectPane(lw, lh, false); return }
            if (!pair) {
                rectLeaf(lw, lh, name, door, inward)
                if (door) {
                    pc(if (inward) "threshold_in" else "threshold_out").add(lw)
                    pc("threshold").add(lw)
                    addHw("door")
                } else addHw(op.key)
                return
            }
            // Двухстворчатая: со штульпом (без импоста) или с импостом между створками
            if (cell.joint == Joint.IMPOST) {
                pc("impost").add(r0(lh.toDouble()).toInt())
                val lwa = r0((lw - 2 * i2) / 2).toInt()
                val lwb = r0(lw - 2 * i2 - lwa).toInt()
                rectLeaf(lwa, lh, "$name лев.", door, inward)
                rectLeaf(lwb, lh, "$name прав.", door, inward)
            } else {
                val owt = lw + 2 * ov
                val owa = r0(owt / 2.0).toInt()
                val oh = rectLeaf(lw, lh, "$name лев.", door, inward, owa)
                rectLeaf(lw, lh, "$name прав.", door, inward, owt - owa)
                if (door) pc(if (inward) "dshtulp_in" else "dshtulp_out").add(oh) else pc("wshtulp").add(oh)
            }
            if (door) {
                pc(if (inward) "threshold_in" else "threshold_out").add(lw)
                pc("threshold").add(lw)
                addHw("door_double")
            } else {
                addHw(op.key)
                addHw(if (cell.joint == Joint.SHTULP) "turn" else op.key)
            }
        }

        /** Части вдоль оси: импосты между ними, затем каждая часть (секции → ячейки → части ячейки → …). */
        fun walk(sizes: List<Int>, kids: List<Pair<List<Cell>?, Cell?>>, axis: Axis, x0: Double, y0: Double, nw: Double, nh: Double, e: Edges, path: List<Int>) {
            val n = sizes.size
            val lx = nw - dd(e.l) - dd(e.r)
            val ly = nh - dd(e.t) - dd(e.b)
            var pos = if (axis == Axis.X) x0 else y0
            for (k in 0 until n) {
                val size = sizes[k].toDouble()
                if (k > 0) {
                    val lt = light
                    if (axis == Axis.X) {
                        if (lt != null && poly != null) {
                            val v = Outline.clipSegment(PolyPoint(pos, y0 + dd(e.t)), PolyPoint(pos, y0 + nh - dd(e.b)), lt)
                            if (v >= 1) pc("impost").add(r0(v).toInt())
                            val m = Outline.clipSegment(PolyPoint(pos, y0), PolyPoint(pos, y0 + nh), poly)
                            if (m >= 1) pc("vert").add(r0(m).toInt())
                        } else {
                            pc("impost").add(r0(ly).toInt())
                            pc("vert").add(nh.toInt())
                        }
                    } else {
                        if (lt != null && poly != null) {
                            val v = Outline.clipSegment(PolyPoint(x0 + dd(e.l), pos), PolyPoint(x0 + nw - dd(e.r), pos), lt)
                            if (v >= 1) pc("impost").add(r0(v).toInt())
                            val m = Outline.clipSegment(PolyPoint(x0, pos), PolyPoint(x0 + nw, pos), poly)
                            if (m >= 1) pc("horiz").add(r0(m).toInt())
                        } else {
                            pc("impost").add(r0(lx).toInt())
                            pc("horiz").add(nw.toInt())
                        }
                    }
                }
                val first = k == 0
                val last = k == n - 1
                val cx: Double; val cy: Double; val cw: Double; val ch: Double
                val ce: Edges
                if (axis == Axis.X) {
                    cx = pos; cy = y0; cw = size; ch = nh
                    ce = Edges(if (first) e.l else false, e.t, if (last) e.r else false, e.b)
                } else {
                    cx = x0; cy = pos; cw = nw; ch = size
                    ce = Edges(e.l, if (first) e.t else false, e.r, if (last) e.b else false)
                }
                val (cells, cell) = kids[k]
                val sub = cells ?: cell?.parts ?: emptyList()
                if (sub.isNotEmpty()) walk(sub.map { it.sizeMm }, sub.map { null to it }, axis.other, cx, cy, cw, ch, ce, path + k)
                else if (cell != null) leaf(cx, cy, cw, ch, ce, cell, path + k)
                pos += size
            }
        }

        val secs = spec.layout.sections
        walk(secs.map { it.sizeMm }, secs.map { it.cells to null }, if (cols) Axis.X else Axis.Y, 0.0, 0.0, w.toDouble(), h.toDouble(), Edges(true, true, true, true), emptyList())
        p["grid"] = (pc("vert") + pc("horiz")).toMutableList()
        g["imposts"] = (p["impost"]?.size ?: 0).toDouble()
        for ((base, k) in piecesOf) g[base] = (p[k]?.sum() ?: 0) / 1000.0
        for ((area, per, inSash) in panes) {
            add("glass_area_m2", area / 1_000_000)
            add("glass_perimeter_m", per / 1000)
            add("panes", 1.0)
            if (inSash) add("sash_panes", 1.0)
        }
        return Geometry(g, p, sashes, hw, extra)
    }

    fun ruleCode(r: Rule, spec: WindowSpec, sel: Selection): String? {
        var code = r.code
        if (r.byFill != null) code = r.byFill.firstOrNull { sel.fillMm in it.min..it.max }?.code
        val byH = r.byHeight
        if (!byH.isNullOrEmpty()) code = (byH.firstOrNull { spec.heightMm <= it.max } ?: byH.last()).code
        if (spec.product == Product.DOOR && r.doorCode != null) code = if (r.doorCodeIn != null && spec.doorInward) r.doorCodeIn else r.doorCode
        return sel.override(r.role) ?: code
    }

    /** Предупреждения о нестандартных размерах. Считаем всё равно стандартными профилями (или применённой заменой). */
    fun checkLimits(spec: WindowSpec, sel: Selection, system: SystemDef, c: Catalog, g: Geometry): List<LimitWarning> {
        val out = mutableListOf<LimitWarning>()
        val lim = system.limits
        val recs = system.recommend.associateBy { it.`when` }
        fun add(kind: String, text: String) {
            val r = recs[kind]
            out += LimitWarning(kind, text, r?.role ?: "", r?.code ?: "", r?.text ?: "", r != null && sel.override(r.role) == r.code)
        }
        fun i(x: Double?) = (x ?: 0.0).toInt()
        val fr = system.rules.firstOrNull { it.base == "frame_perimeter_m" }
        val frameCode = fr?.let { ruleCode(it, spec, sel) }
        val longestFrame = g.pieces["frame"]?.maxOrNull()
        if (frameCode != null && longestFrame != null) {
            val usable = (c.barLength(frameCode) - c.trim - c.kerf).toInt()
            if (longestFrame > usable) add("frame_long", "Сторона рамы $longestFrame мм длиннее хлыста ($usable мм) — нужна стыковка, нестандарт")
        }
        val maxI = lim?.impostMaxMm
        val longestImpost = g.pieces["impost"]?.maxOrNull()
        if (maxI != null && longestImpost != null && longestImpost > maxI) {
            add("impost_long", "Импост $longestImpost мм длиннее стандартного (${maxI.toInt()} мм)")
        }
        system.rules.mapNotNull { it.byHeight?.lastOrNull() }.firstOrNull { spec.heightMm > it.max }?.let {
            add("height_over", "Высота ${spec.heightMm} мм больше ${it.max} мм — стойки и ригели подбираются индивидуально")
        }
        val kgM2 = c.glassItem(sel.fillMm)?.kgM2 ?: 25.0
        for (s in g.sashes) {
            val name = "${s.name} (${s.ow}×${s.oh} мм)"
            if (s.door) {
                if (lim != null && ((lim.doorMaxW != null && s.ow > lim.doorMaxW) || (lim.doorMaxH != null && s.oh > lim.doorMaxH))) {
                    add("door_big", "$name больше стандартной двери (${i(lim.doorMaxW)}×${i(lim.doorMaxH)} мм)")
                }
                continue
            }
            val l = lim ?: continue
            val kg = max(s.gw, 0).toDouble() * max(s.gh, 0) / 1_000_000 * kgM2 + 2.0 * (s.ow + s.oh) / 1000 * 1.65
            if (s.ow > (l.sashMaxW ?: Double.MAX_VALUE) || s.oh > (l.sashMaxH ?: Double.MAX_VALUE) || kg > (l.sashMaxKg ?: Double.MAX_VALUE)) {
                add("sash_big", "$name, ≈${Math.round(kg)} кг — больше стандартной (${i(l.sashMaxW)}×${i(l.sashMaxH)} мм, до ${i(l.sashMaxKg)} кг)")
            } else if (s.ow < (l.sashMinW ?: 0.0) || s.oh < (l.sashMinH ?: 0.0)) {
                add("sash_small", "$name меньше минимальной для фурнитуры (${i(l.sashMinW)}×${i(l.sashMinH)} мм)")
            }
        }
        for ((kind, text) in g.extra) add(kind, text)
        return out
    }

    class Need(
        val group: LineGroup, val role: String, val code: String, val unit: String, val qty: Double, val price: Double,
        val pieces: List<Int>?, val colorKey: String, var pool: String? = null,
    )

    private class ItemNeeds(val needs: List<Need>, val g: Geometry, val warnings: List<String>, val limits: List<LimitWarning>, val q: Int)

    private fun needs(spec: WindowSpec, sel: Selection, c: Catalog, scope: OfferScope): ItemNeeds {
        val warnings = mutableListOf<String>()
        val system = c.system(sel.systemId) ?: c.systems.firstOrNull()
            ?: return ItemNeeds(emptyList(), Geometry(emptyMap(), emptyMap(), emptyList()), listOf("Нет систем в каталоге"), emptyList(), 1)
        val g = geometry(spec, system)
        if (sel.fillMm < system.fillMin || sel.fillMm > system.fillMax) {
            warnings += "Заполнение ${sel.fillMm} мм вне диапазона ${system.name} (${system.fillMin}–${system.fillMax} мм)"
        }
        spec.layoutMismatch?.let { warnings += it }
        val colorKey = sel.colorId + "/" + sel.colorInsideId
        val out = mutableListOf<Need>()
        for (r in system.rules) {
            val qty = g[r.base] * r.qty + r.plus.sumOf { g[it.base] * it.qty }
            if (qty <= 0) continue
            val code = ruleCode(r, spec, sel)
            if (code == null) { warnings += "${r.role}: нет позиции под заполнение ${sel.fillMm} мм"; continue }
            val a = c.article(code)
            if (a == null) { warnings += "${r.role}: артикул $code не найден в прайсе"; continue }
            if (a.price <= 0) warnings += "$code: цена в прайсе не указана"
            val group = if (r.profile) LineGroup.PROFILE else if (a.kind == "gasket") LineGroup.GASKET else LineGroup.ACCESSORY
            val pieces = if (group == LineGroup.PROFILE && a.unit == "m" && r.plus.isEmpty() && r.qty == 1.0 && r.base in piecesOf)
                g.pieces[piecesOf[r.base]] ?: emptyList() else null
            out += Need(group, r.role, code, a.unit, qty, a.price, pieces, if (group == LineGroup.PROFILE) colorKey else "")
        }
        if (scope == OfferScope.TURNKEY) {
            c.glassItem(sel.fillMm)?.let { out += Need(LineGroup.GLASS, it.name, "", "m2", g["glass_area_m2"], it.pricePerM2, null, "") }
            for (key in hardwareOrder) {
                val n = g.hardware[key] ?: 0
                val hw = c.hardware.firstOrNull { it.opening == key } ?: continue
                if (n > 0) out += Need(LineGroup.HARDWARE, hw.name, "", "pc", n.toDouble(), hw.price, null, "")
            }
            val area = g["area_m2"]
            out += Need(LineGroup.LABOR, "Изготовление", "", "m2", area, c.laborPerM2, null, "")
            if (sel.installation) {
                val amount = max(c.installMin, area * c.installPerM2)
                out += Need(LineGroup.INSTALL, "Монтаж", "", "m2", area, if (area > 0) amount / area else 0.0, null, "")
            }
        }
        return ItemNeeds(out, g, warnings, checkLimits(spec, sel, system, c, g), max(1, spec.quantity))
    }

    /** Раскрой: первый подходящий хлыст, детали от длинных к коротким (пропил и обрезка концов). */
    fun cutBars(pieces: List<Int>, barMm: Double, kerf: Double, trim: Double): Pair<Int, Int> {
        val cap = barMm - trim
        val free = mutableListOf<Double>()
        var over = 0
        var extra = 0
        for (len in pieces.sortedDescending()) {
            val need = len + kerf
            if (need > cap) { over++; extra += ceil(need / cap).toInt(); continue }
            val i = free.indexOfFirst { it >= need }
            if (i >= 0) free[i] = free[i] - need else free += cap - need
        }
        return (free.size + extra) to over
    }

    private class Pool(val group: LineGroup, val code: String, val colorKey: String) {
        var need = 0.0
        val pieces = mutableListOf<Int>()
        val by = HashMap<String, Double>()
        var bought = 0.0
        var bars: Int? = null
        var barMm: Double? = null
    }

    /** Расчёт КП: все окна вместе (общий раскрой и округление уплотнителей). */
    fun offer(positions: List<Position>, opt: OfferOptions, c: Catalog): OfferBreakdown {
        val waste = 1 + c.wastePercent / 100
        val per = positions.map { needs(it.spec, it.selection, c, opt.scope) }
        val pools = LinkedHashMap<String, Pool>()
        per.forEachIndexed { i, x ->
            for (n in x.needs) {
                val key = when {
                    n.group == LineGroup.PROFILE && opt.cutting && !n.pieces.isNullOrEmpty() -> "profile|${n.code}|${n.colorKey}"
                    n.group == LineGroup.GASKET && opt.gasketRound && c.gasketStep > 0 && n.unit == "m" -> "gasket|${n.code}|"
                    else -> null
                } ?: continue
                val pool = pools.getOrPut(key) { Pool(n.group, n.code, n.colorKey) }
                val m = n.qty * x.q
                pool.need += m
                pool.by["$i|${n.role}"] = (pool.by["$i|${n.role}"] ?: 0.0) + m
                if (n.group == LineGroup.PROFILE) repeat(x.q) { pool.pieces.addAll(n.pieces!!) }
                n.pool = key
            }
        }
        for (pool in pools.values) {
            if (pool.group == LineGroup.PROFILE) {
                val bar = c.barLength(pool.code)
                val (bars, _) = cutBars(pool.pieces, bar, c.kerf, c.trim)
                pool.bars = bars; pool.barMm = bar
                pool.bought = bars * bar / 1000
            } else {
                pool.bought = ceil(pool.need / c.gasketStep - 1e-9) * c.gasketStep
            }
        }
        val items = mutableListOf<Breakdown>()
        val mats = LinkedHashMap<String, MaterialLine>()
        val groups = c.colorGroups.associate { it.id to it.surchargePercent }
        per.forEachIndexed { i, x ->
            val lines = mutableListOf<PriceLine>()
            var profiles = 0.0
            for (n in x.needs) {
                val pool = n.pool?.let { pools[it] }
                val qty: Double
                var note = ""
                if (pool != null) {
                    val share = if (pool.need > 0) (pool.by["$i|${n.role}"] ?: 0.0) / pool.need else 0.0
                    qty = pool.bought * share / x.q
                    note = if (pool.group == LineGroup.PROFILE) "раскрой по КП" else "кратно ${c.gasketStep.toInt()} м"
                } else if (n.group == LineGroup.PROFILE && n.unit == "m") {
                    qty = n.qty * waste
                    note = "+${c.wastePercent.toInt()}% отход"
                } else {
                    qty = n.qty
                }
                val amount = qty * n.price
                if (n.group == LineGroup.PROFILE) profiles += amount
                val unitTitle = when (n.unit) { "m" -> "м"; "m2" -> "м²"; else -> "шт" }
                lines += PriceLine(n.group, n.role, n.code, qty, unitTitle, n.price, amount, note)
                if (n.group == LineGroup.PROFILE || n.group == LineGroup.GASKET || n.group == LineGroup.ACCESSORY) {
                    val key = "${n.group}|${n.code}|${n.colorKey}"
                    val a = c.article(n.code)
                    val m = mats[key] ?: MaterialLine(n.group, n.code, a?.name ?: n.role, n.colorKey, unitTitle, 0.0, 0.0, null, null, a?.packM, n.price, 0.0, 0.0)
                    val bought = if (pool != null) pool.bought else m.bought + qty * x.q
                    mats[key] = m.copy(
                        need = m.need + n.qty * x.q, amount = m.amount + amount * x.q, bought = bought,
                        bars = pool?.bars ?: m.bars, barMm = pool?.barMm ?: m.barMm, kg = (a?.kgM ?: 0.0) * bought,
                    )
                }
            }
            val sel = positions[i].selection
            var pct = 0.0
            var colorTitle = ""
            c.color(sel.colorId)?.let { pct += groups[it.group] ?: 0.0; colorTitle = it.code }
            if (sel.colorInsideId.isNotEmpty() && sel.colorInsideId != sel.colorId) {
                pct += c.twoColorPercent
                colorTitle += " / внутри " + (c.color(sel.colorInsideId)?.code ?: "")
            }
            if (pct > 0) lines += PriceLine(LineGroup.COLOR, "Цвет: $colorTitle", "", pct, "%", 0.0, profiles * pct / 100)
            // Фигурное изделие: наценка за сложность (% от стоимости) и услуга гиба арки (за метр дуги)
            val kind = Outline.kind(positions[i].spec)
            if (kind != ShapeKind.RECT && !sel.complexityOff && c.complexityPercent > 0) {
                val base = lines.sumOf { it.amount }
                lines += PriceLine(LineGroup.SHAPE, "Наценка за сложность", "", c.complexityPercent, "%", 0.0, base * c.complexityPercent / 100)
            }
            val arc = x.g["arc_m"]
            if (kind == ShapeKind.ARCH && !sel.bendingOff && c.bendingPerM > 0 && arc > 0) {
                lines += PriceLine(LineGroup.SHAPE, "Услуга гиба", "", arc, "м", c.bendingPerM, arc * c.bendingPerM)
            }
            val subtotal = lines.sumOf { it.amount }
            val markup = if (opt.scope == OfferScope.TURNKEY) subtotal * c.markupPercent / 100 else 0.0
            val unitTotal = r0(subtotal + markup)
            items += Breakdown(lines, x.warnings, x.limits, subtotal, markup, unitTotal, x.q, unitTotal * x.q, x.g["area_m2"], c.currency)
        }
        val subtotal = items.sumOf { it.total }
        val discount = r0(subtotal * opt.discountPercent.coerceIn(0.0, 100.0) / 100)
        val total = subtotal - discount
        val vat = r0(total * c.vatPercent / (100 + c.vatPercent))
        val area = items.sumOf { it.areaM2 * it.quantity }
        val order = listOf(LineGroup.PROFILE, LineGroup.ACCESSORY, LineGroup.GASKET)
        val materials = mats.values.sortedWith(compareBy({ order.indexOf(it.group) }, { it.code }, { it.colorKey }))
        return OfferBreakdown(items, materials, subtotal, discount, total, vat, area, materials.sumOf { it.kg }, c.currency)
    }

    // ---------- Автоподбор по тексту с чертежа ----------

    fun autoSelection(spec: WindowSpec, c: Catalog): Selection {
        val system = matchSystem(spec, c)
        val fill = spec.fillMm ?: system?.fillDefault ?: 32
        val outside = matchColor(spec.color, c) ?: matchColor(spec.notes, c) ?: c.colors.firstOrNull()?.id ?: ""
        var inside = matchColor(spec.colorInside, c) ?: ""
        if (inside == outside) inside = ""
        return Selection(system?.id ?: "", fill, outside, inside)
    }

    fun matchSystem(spec: WindowSpec, c: Catalog): SystemDef? {
        val text = (spec.system + " " + spec.info.joinToString(" ") { "${it.label} ${it.value}" }).lowercase()
        val hits = mutableListOf<Pair<Int, SystemDef>>()
        for (s in c.systems) {
            for (k in s.keywords) {
                if (k.isEmpty()) continue
                val pos = text.indexOf(k.lowercase())
                if (pos >= 0) { hits += pos to s; break }
            }
        }
        hits.sortBy { it.first }
        val hit = hits.firstOrNull { spec.product.key in it.second.products } ?: hits.firstOrNull()
        if (hit != null) return hit.second
        if (spec.product == Product.FACADE) return c.system("bkf50") ?: c.systems.firstOrNull()
        return c.system("bkt77") ?: c.systems.firstOrNull()
    }

    fun matchColor(text: String, c: Catalog): String? {
        val t = text.lowercase()
        if (t.isBlank()) return null
        Regex("\\d{4}").find(t)?.let { m -> c.color("ral" + m.value)?.let { return it.id } }
        var best: Pair<Int, String>? = null
        for (col in c.colors) for (k in col.keywords) {
            if (k.length >= 3 && t.contains(k.lowercase()) && (best == null || k.length > best.first)) best = k.length to col.id
        }
        return best?.second
    }
}
