package kz.okno.proyom

import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.max
import kotlin.math.roundToInt

enum class Product(val key: String, val title: String) {
    WINDOW("window", "Окно"), DOOR("door", "Дверь"), BALCONY_BLOCK("balcony_block", "Балконный блок"),
    FACADE("facade", "Витраж / фасад"), PARTITION("partition", "Перегородка");

    companion object { fun of(k: String?) = entries.firstOrNull { it.key == k } }
}

enum class Hinge(val key: String, val title: String) {
    LEFT("left", "Петли слева"), RIGHT("right", "Петли справа"), TOP("top", "Петли сверху"),
    BOTTOM("bottom", "Петли снизу"), NONE("none", "—");

    companion object { fun of(k: String?) = entries.firstOrNull { it.key == k } ?: NONE }
}

enum class Opening(val key: String, val title: String) {
    FIXED("fixed", "Глухая"), TURN("turn", "Поворотная"), TILT("tilt", "Откидная"),
    TILT_TURN("tilt_turn", "Поворотно-откидная"), TOP_HUNG("top_hung", "Верхнеподвесная"), SLIDE("slide", "Раздвижная");

    /** Возможные стороны петель для этого открывания. */
    val hinges: List<Hinge>
        get() = when (this) {
            TURN, TILT_TURN -> listOf(Hinge.LEFT, Hinge.RIGHT)
            TILT -> listOf(Hinge.BOTTOM)
            TOP_HUNG -> listOf(Hinge.TOP)
            FIXED, SLIDE -> listOf(Hinge.NONE)
        }

    /** Можно сделать двухстворчатой (створки на боковых петлях). */
    val canPair: Boolean get() = this == TURN || this == TILT_TURN

    companion object { fun of(k: String?) = entries.firstOrNull { it.key == k } ?: FIXED }
}

enum class Split(val key: String, val title: String, val sectionName: String, val short: String) {
    COLUMNS("columns", "Колонки", "Колонка", "Колонки"), ROWS("rows", "Ряды", "Ряд", "Ряды");

    companion object { fun of(k: String?) = if (k == "rows") ROWS else COLUMNS }
}

/** Двухстворчатая ячейка: створки сходятся на штульпе (без импоста) или разделены импостом. */
enum class Joint(val key: String, val title: String) {
    SHTULP("shtulp", "Со штульпом"), IMPOST("impost", "С импостом");
    companion object { fun of(k: String?) = if (k == "impost") IMPOST else SHTULP }
}

/** Какая створка пары активная (с ручкой); вторая — пассивная. */
enum class LeafSide(val key: String, val title: String) {
    LEFT("left", "Левая"), RIGHT("right", "Правая");
    companion object { fun of(k: String?) = if (k == "left") LEFT else RIGHT }
}

/** Ось деления: X — части слева направо (размер = ширина), Y — сверху вниз (размер = высота). */
enum class Axis { X, Y; val other: Axis get() = if (this == X) Y else X }

enum class ShapeKind(val key: String, val title: String) {
    RECT("rect", "Прямоугольник"), ARCH("arch", "Арка"), TRIANGLE("triangle", "Треугольник"),
    TRAPEZOID("trapezoid", "Трапеция"), SLOPE("slope", "Скос"), POLYGON("polygon", "Многоугольник");
    companion object { fun of(k: String?) = entries.firstOrNull { it.key == k } ?: RECT }
}

/** Контур изделия в габарите ширина × высота: арка — дуга по всей ширине высотой riseMm, остальное — точки (мм, x вправо, y вниз). */
data class Shape(val kind: ShapeKind = ShapeKind.RECT, val riseMm: Int = 0, val points: List<List<Int>> = emptyList()) {
    val isRect: Boolean get() = kind == ShapeKind.RECT

    fun scaled(w0: Int, h0: Int, w1: Int, h1: Int): Shape = if (w0 <= 0 || h0 <= 0) this else
        copy(points = points.map { p -> listOf((p.getOrElse(0) { 0 } * w1.toDouble() / w0).roundToInt(), (p.getOrElse(1) { 0 } * h1.toDouble() / h0).roundToInt()) })

    /** Треугольник: вершина от левого края. */
    val apexMm: Int get() = points.minByOrNull { it.getOrElse(1) { 0 } }?.getOrElse(0) { 0 } ?: 0
    fun trapezoidWidths(h: Int): Pair<Int, Int> {
        val top = points.filter { it.getOrElse(1) { -1 } == 0 }.map { it[0] }
        val bottom = points.filter { it.getOrElse(1) { -1 } == h }.map { it[0] }
        return ((top.maxOrNull() ?: 0) - (top.minOrNull() ?: 0)) to ((bottom.maxOrNull() ?: 0) - (bottom.minOrNull() ?: 0))
    }
    fun slopeHeights(w: Int, h: Int): Pair<Int, Int> {
        val l = points.filter { it.getOrNull(0) == 0 && it.size > 1 }.minOfOrNull { it[1] } ?: 0
        val r = points.filter { it.getOrNull(0) == w && it.size > 1 }.minOfOrNull { it[1] } ?: 0
        return (h - l) to (h - r)
    }

    fun toJson(): JSONObject = JSONObject().put("kind", kind.key).put("rise_mm", riseMm)
        .put("points", JSONArray().apply { points.forEach { put(JSONArray(it)) } })

    companion object {
        fun fromJson(o: JSONObject?): Shape {
            if (o == null) return Shape()
            val pts = o.optJSONArray("points")?.let { a ->
                (0 until a.length()).mapNotNull { i -> a.optJSONArray(i)?.let { q -> if (q.length() >= 2) listOf(q.optDouble(0).safeInt(), q.optDouble(1).safeInt()) else null } }
            } ?: emptyList()
            return Shape(ShapeKind.of(o.optString("kind")), o.optDouble("rise_mm", 0.0).safeInt(), pts)
        }

        /** Стандартный контур фигуры по габариту (выбор формы в редакторе). */
        fun preset(kind: ShapeKind, w: Int, h: Int): Shape = when (kind) {
            ShapeKind.RECT -> Shape()
            ShapeKind.ARCH -> Shape(ShapeKind.ARCH, riseMm = minOf(w / 2, h / 3))
            ShapeKind.TRIANGLE -> Shape(ShapeKind.TRIANGLE, points = listOf(listOf(w / 2, 0), listOf(w, h), listOf(0, h)))
            ShapeKind.TRAPEZOID -> { val top = w * 3 / 5; trapezoid(w, h, top, w) }
            ShapeKind.SLOPE -> Shape(ShapeKind.SLOPE, points = listOf(listOf(0, h / 3), listOf(w, 0), listOf(w, h), listOf(0, h)))
            ShapeKind.POLYGON -> Shape(ShapeKind.POLYGON, points = listOf(listOf(w / 4, 0), listOf(w * 3 / 4, 0), listOf(w, h / 3), listOf(w, h), listOf(0, h), listOf(0, h / 3)))
        }
        fun trapezoid(w: Int, h: Int, top: Int, bottom: Int): Shape {
            val t = top.coerceIn(0, w); val b = bottom.coerceIn(0, w)
            return Shape(ShapeKind.TRAPEZOID, points = listOf(listOf((w - t) / 2, 0), listOf((w + t) / 2, 0), listOf((w + b) / 2, h), listOf((w - b) / 2, h)))
        }
        fun slope(w: Int, h: Int, left: Int, right: Int): Shape {
            val l = left.coerceIn(0, h); val r = right.coerceIn(0, h)
            return Shape(ShapeKind.SLOPE, points = listOf(listOf(0, h - l), listOf(w, h - r), listOf(w, h), listOf(0, h)))
        }
        fun triangle(w: Int, h: Int, apex: Int) = Shape(ShapeKind.TRIANGLE, points = listOf(listOf(apex.coerceIn(0, w), 0), listOf(w, h), listOf(0, h)))
    }
}

/** Ячейка. В колонке size = высота (сверху вниз), в ряду size = ширина (слева направо).
 *  parts — деление ячейки поперёк (части по другой оси); leaves = 2 — двухстворчатая. */
data class Cell(
    val sizeMm: Int,
    val opening: Opening = Opening.FIXED,
    val hinge: Hinge = Hinge.NONE,
    val inward: Boolean = true,
    val door: Boolean = false,
    val leaves: Int = 1,
    val joint: Joint = Joint.SHTULP,
    val active: LeafSide = LeafSide.RIGHT,
    val parts: List<Cell> = emptyList(),
) {
    val isPair: Boolean get() = leaves == 2 && opening.canPair
    val isSplit: Boolean get() = parts.isNotEmpty()

    fun normalized(): Cell {
        val h = if (hinge in opening.hinges) hinge else opening.hinges.first()
        return copy(hinge = h, door = door && opening != Opening.FIXED, leaves = if (leaves == 2 && opening.canPair) 2 else 1,
            parts = parts.map { it.normalized() })
    }

    fun toJson(): JSONObject = JSONObject().put("size_mm", sizeMm).put("opening", opening.key).put("hinge", hinge.key)
        .put("inward", inward).put("door", door).apply {
            if (isPair) { put("leaves", leaves); put("joint", joint.key); put("active", active.key) }
            if (parts.isNotEmpty()) put("parts", JSONArray().apply { parts.forEach { put(it.toJson()) } })
        }

    companion object {
        fun fromJson(c: JSONObject): Cell = Cell(
            c.optDouble("size_mm", 0.0).safeInt(), Opening.of(c.optString("opening")), Hinge.of(c.optString("hinge")),
            c.optBoolean("inward", true), c.optBoolean("door", false), c.optInt("leaves", 1), Joint.of(c.optString("joint")),
            LeafSide.of(c.optString("active")), c.optJSONArray("parts").objects().map { fromJson(it) },
        ).normalized()
    }
}

data class Section(val sizeMm: Int, val cells: List<Cell>)

data class Layout(val split: Split = Split.COLUMNS, val sections: List<Section>) {
    companion object {
        fun single(width: Int, height: Int, opening: Opening = Opening.TILT_TURN) =
            Layout(Split.COLUMNS, listOf(Section(width, listOf(Cell(height, opening).normalized()))))
    }
}

/** Конечная ячейка: путь [секция, ячейка, часть, …] и прямоугольник в мм от левого верхнего угла. */
data class CellRect(val path: List<Int>, val x: Double, val y: Double, val w: Double, val h: Double, val cell: Cell) {
    val id: String get() = path.joinToString("-")
    val section: Int get() = path.firstOrNull() ?: 0
    val index: Int get() = path.getOrElse(1) { 0 }
    val label: String get() = path.joinToString(".") { (it + 1).toString() }
}

data class InfoItem(val label: String, val value: String)

data class WindowSpec(
    val widthMm: Int = 1300,
    val heightMm: Int = 1400,
    val product: Product = Product.WINDOW,
    val quantity: Int = 1,
    val layout: Layout = Layout.single(1300, 1400),
    val shape: Shape = Shape(),
    val system: String = "",
    val fillMm: Int? = null,
    val glass: String = "",
    val color: String = "",
    val colorInside: String = "",
    val inward: Boolean = true,
    val info: List<InfoItem> = emptyList(),
    val notes: String = "",
    val confidence: Double = 1.0,
    val altWidths: List<Int> = emptyList(),
    val altHeights: List<Int> = emptyList(),
) {
    /** Площадь по контуру (у арки, треугольника и т. п. — меньше габарита). */
    val areaM2: Double get() = Outline.polygon(this)?.let { Outline.area(it) / 1_000_000 } ?: (widthMm.toDouble() * heightMm / 1_000_000)
    val mainTotal: Int get() = if (layout.split == Split.COLUMNS) widthMm else heightMm
    val crossTotal: Int get() = if (layout.split == Split.COLUMNS) heightMm else widthMm
    val rootAxis: Axis get() = if (layout.split == Split.COLUMNS) Axis.X else Axis.Y
    /** Ось деления на глубине пути (1 — секции, 2 — ячейки, 3 — части ячейки…). */
    fun axis(depth: Int): Axis = if (depth % 2 == 1) rootAxis else rootAxis.other

    /** Конечные ячейки (без частей) с координатами, обход как в расчёте. */
    val cellRects: List<CellRect>
        get() {
            val out = mutableListOf<CellRect>()
            fun walk(cells: List<Cell>, axis: Axis, x: Double, y: Double, w: Double, h: Double, path: List<Int>) {
                var pos = if (axis == Axis.X) x else y
                cells.forEachIndexed { i, c ->
                    val s = c.sizeMm.toDouble()
                    val cx = if (axis == Axis.X) pos else x
                    val cy = if (axis == Axis.X) y else pos
                    val cw = if (axis == Axis.X) s else w
                    val ch = if (axis == Axis.X) h else s
                    if (c.isSplit) walk(c.parts, axis.other, cx, cy, cw, ch, path + i)
                    else out += CellRect(path + i, cx, cy, cw, ch, c)
                    pos += s
                }
            }
            var a = 0.0
            layout.sections.forEachIndexed { si, s ->
                val sz = s.sizeMm.toDouble()
                if (layout.split == Split.COLUMNS) walk(s.cells, Axis.Y, a, 0.0, sz, heightMm.toDouble(), listOf(si))
                else walk(s.cells, Axis.X, 0.0, a, widthMm.toDouble(), sz, listOf(si))
                a += sz
            }
            return out
        }

    /** Текст расхождения сетки с общими размерами или null. */
    val layoutMismatch: String?
        get() {
            val main = layout.sections.sumOf { it.sizeMm }
            val cols = layout.split == Split.COLUMNS
            if (main != mainTotal) return "Сумма ${if (cols) "колонок" else "рядов"} $main мм, а ${if (cols) "ширина" else "высота"} $mainTotal мм"
            fun check(cells: List<Cell>, total: Int, other: Int, name: String): String? {
                val sum = cells.sumOf { it.sizeMm }
                if (sum != total) return "$name: сумма частей $sum мм, а должно быть $total мм"
                cells.forEachIndexed { i, c -> if (c.isSplit) check(c.parts, other, c.sizeMm, "$name.${i + 1}")?.let { return it } }
                return null
            }
            layout.sections.forEachIndexed { i, s -> check(s.cells, crossTotal, s.sizeMm, "${layout.split.sectionName} ${i + 1}")?.let { return it } }
            return null
        }

    /** Подгоняет секции, ячейки и части под общие размеры (пропорционально, остаток — в последнюю). */
    fun fitted(): WindowSpec {
        fun fitCells(cells: List<Cell>, total: Int, other: Int): List<Cell> {
            val list = cells.ifEmpty { listOf(Cell(total)) }
            val sizes = fit(list.map { it.sizeMm }, total)
            return list.mapIndexed { j, c ->
                val sized = c.copy(sizeMm = sizes[j])
                (if (sized.isSplit) sized.copy(parts = fitCells(sized.parts, other, sized.sizeMm)) else sized).normalized()
            }
        }
        val secs = layout.sections.ifEmpty { Layout.single(widthMm, heightMm).sections }
        val sizes = fit(secs.map { it.sizeMm }, mainTotal)
        val sh = if (!shape.isRect && shape.kind != ShapeKind.ARCH)
            shape.copy(points = shape.points.map { listOf(it.getOrElse(0) { 0 }.coerceIn(0, widthMm), it.getOrElse(1) { 0 }.coerceIn(0, heightMm)) }) else shape
        return copy(shape = sh, layout = layout.copy(sections = secs.mapIndexed { i, s -> Section(sizes[i], fitCells(s.cells, crossTotal, sizes[i])) }))
    }

    /** Направление двери изделия: по первой дверной створке, иначе по изделию. */
    val doorInward: Boolean get() = cellRects.firstOrNull { it.cell.door && it.cell.opening != Opening.FIXED }?.cell?.inward ?: inward

    // ---------- Ячейка по пути [секция, ячейка, часть, …] ----------

    fun cellAt(path: List<Int>): Cell? {
        if (path.size < 2) return null
        var cells = layout.sections.getOrNull(path[0])?.cells ?: return null
        var c: Cell? = null
        for (k in 1 until path.size) {
            c = cells.getOrNull(path[k]) ?: return null
            if (k < path.size - 1) cells = c.parts
        }
        return c
    }

    /** Соседние части того же уровня. */
    fun siblings(path: List<Int>): List<Cell> = when {
        path.size < 2 -> emptyList()
        path.size == 2 -> layout.sections.getOrNull(path[0])?.cells ?: emptyList()
        else -> cellAt(path.dropLast(1))?.parts ?: emptyList()
    }

    /** Новое изделие с изменённым списком ячеек, в котором лежит ячейка пути. */
    fun withSiblings(path: List<Int>, f: (MutableList<Cell>, Int) -> Unit): WindowSpec {
        if (path.size < 2 || path[0] !in layout.sections.indices) return this
        fun go(cells: List<Cell>, rest: List<Int>): List<Cell> {
            val i = rest.first()
            if (i !in cells.indices) return cells
            val list = cells.toMutableList()
            if (rest.size == 1) f(list, i) else list[i] = list[i].copy(parts = go(list[i].parts, rest.drop(1)))
            return list
        }
        val secs = layout.sections.toMutableList()
        secs[path[0]] = secs[path[0]].copy(cells = go(secs[path[0]].cells, path.drop(1)))
        return copy(layout = layout.copy(sections = secs))
    }

    fun toJson(): JSONObject = JSONObject().apply {
        put("width_mm", widthMm); put("height_mm", heightMm); put("product", product.key); put("quantity", quantity)
        put("layout", JSONObject().apply {
            put("split", layout.split.key)
            put("sections", JSONArray().apply {
                layout.sections.forEach { s ->
                    put(JSONObject().apply {
                        put("size_mm", s.sizeMm)
                        put("cells", JSONArray().apply { s.cells.forEach { put(it.toJson()) } })
                    })
                }
            })
        })
        if (!shape.isRect) put("shape", shape.toJson())
        put("system", system); put("fill_mm", fillMm ?: JSONObject.NULL); put("glass", glass)
        put("color", color); put("color_inside", colorInside); put("inward", inward)
        put("info", JSONArray().apply { info.forEach { put(JSONObject().put("label", it.label).put("value", it.value)) } })
        put("notes", notes); put("confidence", confidence)
    }

    companion object {
        fun fit(values: List<Int>, total: Int): List<Int> {
            if (values.isEmpty()) return emptyList()
            val sum = values.sum()
            if (sum == total) return values
            val out = if (sum <= 0) MutableList(values.size) { total / values.size }
            else values.map { max(1, (it.toDouble() * total / sum).roundToInt()) }.toMutableList()
            out[out.lastIndex] += total - out.sum()
            return out
        }

        private fun JSONObject.int(vararg keys: String): Int? {
            for (k in keys) if (has(k) && !isNull(k)) {
                val d = optDouble(k, Double.NaN)
                if (!d.isNaN()) return d.roundToInt()
            }
            return null
        }

        /** Разбор ответа сервера (snake_case) и сохранённой истории, включая старый формат со «sashes». */
        fun fromJson(o: JSONObject): WindowSpec {
            val w = o.int("width_mm") ?: 1300
            val h = o.int("height_mm") ?: 1400
            val product = Product.of(o.optString("product")) ?: when (o.optString("type")) {
                "balcony_door", "entrance_door", "interior_door" -> Product.DOOR
                "balcony_block" -> Product.BALCONY_BLOCK
                else -> Product.WINDOW
            }
            val lay = o.optJSONObject("layout")
            val layout = if (lay != null && (lay.optJSONArray("sections")?.length() ?: 0) > 0) {
                Layout(Split.of(lay.optString("split")), lay.optJSONArray("sections").objects().map { s ->
                    Section(s.int("size_mm") ?: 0, s.optJSONArray("cells").objects().map { Cell.fromJson(it) })
                })
            } else {
                val old = o.optJSONArray("sashes").objects()
                if (old.isEmpty()) Layout.single(w, h)
                else Layout(Split.COLUMNS, old.map { s ->
                    Section(s.int("width_mm") ?: (w / old.size), listOf(Cell(h, Opening.of(s.optString("opening"))).normalized()))
                })
            }
            val alt = o.optJSONObject("alternatives")
            return WindowSpec(
                widthMm = w, heightMm = h, product = product, quantity = max(1, o.int("quantity") ?: 1), layout = layout,
                shape = Shape.fromJson(o.optJSONObject("shape")),
                system = o.optString("system"), fillMm = o.int("fill_mm"), glass = o.optString("glass"),
                color = o.optString("color"), colorInside = o.optString("color_inside"), inward = o.optBoolean("inward", true),
                info = o.optJSONArray("info").objects().map { InfoItem(it.optString("label"), it.optString("value")) },
                notes = o.optString("notes"), confidence = o.optDouble("confidence", 1.0),
                altWidths = alt?.optJSONArray("width_mm").ints(), altHeights = alt?.optJSONArray("height_mm").ints(),
            ).fitted()
        }
    }
}

/** Целое из числа JSON (NaN/бесконечность — 0). */
fun Double.safeInt(): Int = if (isNaN() || isInfinite()) 0 else roundToInt()

fun JSONArray?.strings(): List<String> = if (this == null) emptyList() else (0 until length()).map { optString(it) }
fun JSONArray?.ints(): List<Int> = if (this == null) emptyList() else (0 until length()).map { optInt(it) }.filter { it > 0 }
fun JSONArray?.objects(): List<JSONObject> = if (this == null) emptyList() else (0 until length()).mapNotNull { optJSONObject(it) }

// ---------- Каталог компании (catalog.json, tools/build_catalog.py) ----------

data class Article(
    val code: String, val name: String, val price: Double, val unit: String, val kind: String,
    val packM: Double? = null, val kgM: Double? = null,
) {
    val unitTitle: String get() = if (unit == "m") "м" else "шт"
}

data class FillCode(val min: Int, val max: Int, val code: String)

/** Артикул по высоте изделия: до max мм включительно. */
data class HeightCode(val max: Int, val code: String)

data class RulePlus(val base: String, val qty: Double)

data class Rule(
    val role: String, val code: String?, val base: String, val qty: Double, val profile: Boolean,
    val doorCode: String?, val byFill: List<FillCode>?, val plus: List<RulePlus> = emptyList(),
    /** Изделие «Дверь» внутрь (doorCode — наружу) */
    val doorCodeIn: String? = null,
    val byHeight: List<HeightCode>? = null,
)

/** Вычеты профилей системы, мм (как в ORGADATA). */
data class Geo(
    val frameFace: Double = 42.0, val impostFace: Double = 42.0, val sashOverlap: Double = 6.0, val sashFace: Double = 59.0,
    val doorFace: Double = 73.0, val beadDeduct: Double = 22.0, val glassGap: Double = 6.0,
)

/** Стандартные размеры для утверждённых профилей. */
data class Limits(
    val sashMinW: Double?, val sashMinH: Double?, val sashMaxW: Double?, val sashMaxH: Double?, val sashMaxKg: Double?,
    val doorMaxW: Double?, val doorMaxH: Double?, val impostMaxMm: Double?,
)

data class Recommendation(val `when`: String, val role: String, val code: String, val text: String)

data class SystemDef(
    val id: String, val name: String, val description: String, val keywords: List<String>, val products: List<String>,
    val fillMin: Int, val fillMax: Int, val fillDefault: Int,
    val geo: Geo?, val limits: Limits?, val recommend: List<Recommendation>, val rules: List<Rule>,
)

data class BarLength(val prefix: String, val mm: Double, val title: String? = null)

data class GlassItem(val fillMm: Int, val name: String, val pricePerM2: Double, val kgM2: Double? = null)
data class HardwareItem(val opening: String, val name: String, val price: Double)
data class ColorGroup(val id: String, val name: String, val surchargePercent: Double)
data class ColorItem(val id: String, val code: String, val name: String, val hex: String, val group: String, val keywords: List<String>) {
    val title: String get() = "$code · $name"
}

data class Catalog(
    val raw: JSONObject,
    val name: String,
    val currency: String,
    val vatPercent: Double,
    val markupPercent: Double,
    val wastePercent: Double,
    val laborPerM2: Double,
    val installPerM2: Double,
    val installMin: Double,
    val twoColorPercent: Double,
    /** Фигурное изделие: наценка за сложность, %, и услуга гиба арки, ₸ за метр дуги */
    val complexityPercent: Double,
    val bendingPerM: Double,
    /** Ревизия правил: новее встроенная — правки цен переносятся на неё */
    val revision: Int,
    val barDefaultMm: Double,
    val barLengths: List<BarLength>,
    val kerf: Double,
    val trim: Double,
    val gasketStep: Double,
    val validDays: Int,
    val colorGroups: List<ColorGroup>,
    val glass: List<GlassItem>,
    val hardware: List<HardwareItem>,
    val colors: List<ColorItem>,
    val systems: List<SystemDef>,
    val articles: List<Article>,
) {
    private val index: Map<String, Article> by lazy { articles.associateBy { it.code } }

    fun article(code: String) = index[code]
    fun system(id: String) = systems.firstOrNull { it.id == id }
    fun color(id: String) = colors.firstOrNull { it.id == id }
    fun group(id: String) = colorGroups.firstOrNull { it.id == id }

    /** Длина хлыста: самое длинное совпадение начала артикула, иначе по умолчанию. */
    fun barLength(code: String): Double =
        barLengths.filter { code.startsWith(it.prefix) }.maxByOrNull { it.prefix.length }?.mm ?: barDefaultMm

    /** Стеклопакет под заполнение: ближайший не тоньше, иначе самый толстый. */
    fun glassItem(fill: Int): GlassItem? {
        val sorted = glass.sortedBy { it.fillMm }
        return sorted.firstOrNull { it.fillMm >= fill } ?: sorted.lastOrNull()
    }

    /** Каталог с изменёнными ставками — правки пишутся в исходный JSON, чтобы сохранить файл целиком. */
    fun edited(change: (JSONObject) -> Unit): Catalog {
        val copy = JSONObject(raw.toString())
        change(copy)
        return parse(copy.toString())
    }

    fun toJsonString(): String = raw.toString()

    companion object {
        fun parse(text: String): Catalog {
            val o = JSONObject(text)
            require(o.optInt("version", 1) >= 3) { "Каталог старого формата" }
            fun JSONObject.dbl(k: String): Double? = if (has(k) && !isNull(k)) optDouble(k) else null
            val systems = o.optJSONArray("systems").objects().map { s ->
                SystemDef(
                    s.getString("id"), s.getString("name"), s.optString("description"), s.optJSONArray("keywords").strings(),
                    s.optJSONArray("products").strings(), s.optInt("fill_min"), s.optInt("fill_max"), s.optInt("fill_default", 32),
                    s.optJSONObject("geo")?.let { g ->
                        Geo(g.optDouble("frame_face", 42.0), g.optDouble("impost_face", 42.0), g.optDouble("sash_overlap", 6.0),
                            g.optDouble("sash_face", 59.0), g.optDouble("door_face", 73.0), g.optDouble("bead_deduct", 22.0), g.optDouble("glass_gap", 6.0))
                    },
                    s.optJSONObject("limits")?.let { l ->
                        Limits(l.dbl("sash_min_w"), l.dbl("sash_min_h"), l.dbl("sash_max_w"), l.dbl("sash_max_h"), l.dbl("sash_max_kg"),
                            l.dbl("door_max_w"), l.dbl("door_max_h"), l.dbl("impost_max_mm"))
                    },
                    s.optJSONArray("recommend").objects().map { Recommendation(it.optString("when"), it.optString("role"), it.optString("code"), it.optString("text")) },
                    s.optJSONArray("rules").objects().map { r ->
                        Rule(
                            r.getString("role"), if (r.isNull("code") || !r.has("code")) null else r.getString("code"),
                            r.getString("base"), r.optDouble("qty", 1.0), r.optBoolean("profile"),
                            if (r.has("door_code")) r.getString("door_code") else null,
                            r.optJSONArray("by_fill")?.objects()?.map { FillCode(it.getInt("min"), it.getInt("max"), it.getString("code")) },
                            r.optJSONArray("plus").objects().map { RulePlus(it.getString("base"), it.optDouble("qty", 1.0)) },
                            if (r.has("door_code_in")) r.getString("door_code_in") else null,
                            r.optJSONArray("by_height")?.objects()?.map { HeightCode(it.getInt("max"), it.getString("code")) },
                        )
                    },
                )
            }
            val articles = o.optJSONArray("articles").objects().map {
                Article(it.getString("code"), it.optString("name"), it.optDouble("price", 0.0), it.optString("unit"), it.optString("kind"),
                    it.dbl("pack_m"), it.dbl("kg_m"))
            }
            require(systems.isNotEmpty() && articles.isNotEmpty()) { "В каталоге нет систем или прайса" }
            return Catalog(
                raw = o,
                name = o.optString("name", "Каталог"),
                currency = o.optString("currency", "KZT"),
                vatPercent = o.optDouble("vat_percent", 0.0),
                markupPercent = o.optDouble("markup_percent", 0.0),
                wastePercent = o.optDouble("waste_percent", 0.0),
                laborPerM2 = o.optDouble("labor_per_m2", 0.0),
                installPerM2 = o.optDouble("install_per_m2", 0.0),
                installMin = o.optDouble("install_min", 0.0),
                twoColorPercent = o.optDouble("two_color_percent", 0.0),
                complexityPercent = o.optDouble("complexity_percent", 0.0),
                bendingPerM = o.optDouble("bending_per_m", 0.0),
                revision = o.optInt("revision", 1),
                barDefaultMm = o.optDouble("bar_default_mm", 6500.0),
                barLengths = o.optJSONArray("bar_lengths").objects().map { BarLength(it.getString("prefix"), it.optDouble("mm", 6500.0), it.optString("title").ifEmpty { null }) },
                kerf = o.optDouble("saw_kerf_mm", 10.0),
                trim = o.optDouble("bar_trim_mm", 20.0),
                gasketStep = o.optDouble("gasket_step_m", 20.0),
                validDays = o.optInt("offer_valid_days", 5),
                colorGroups = o.optJSONArray("color_groups").objects().map { ColorGroup(it.getString("id"), it.optString("name"), it.optDouble("surcharge_percent", 0.0)) },
                glass = o.optJSONArray("glass").objects().map { GlassItem(it.getInt("fill_mm"), it.optString("name"), it.optDouble("price_per_m2", 0.0), it.dbl("kg_m2")) },
                hardware = o.optJSONArray("hardware").objects().map { HardwareItem(it.getString("opening"), it.optString("name"), it.optDouble("price", 0.0)) },
                colors = o.optJSONArray("colors").objects().map {
                    ColorItem(it.getString("id"), it.optString("code"), it.optString("name"), it.optString("hex", "#45494E"), it.optString("group"), it.optJSONArray("keywords").strings())
                },
                systems = systems,
                articles = articles,
            )
        }
    }
}

object Money {
    fun format(v: Double, currency: String): String {
        val s = String.format(java.util.Locale.US, "%,d", Math.round(v)).replace(",", " ")
        val sym = mapOf("KZT" to "₸", "RUB" to "₽", "USD" to "$", "EUR" to "€")[currency] ?: currency
        return "$s $sym"
    }
}
