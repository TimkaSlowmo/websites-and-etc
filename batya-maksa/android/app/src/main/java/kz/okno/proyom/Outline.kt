package kz.okno.proyom

import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

/** Точка многоугольника: мм от левого верхнего угла (y вниз); arc — ребро от предыдущей точки к этой — дуга. */
data class PolyPoint(val x: Double, val y: Double, val arc: Boolean = false)

/** Деталь по ребру контура: длина, гнутая (дуга), вертикальная. */
data class EdgePiece(val length: Double, val arc: Boolean, val vertical: Boolean)

/** Контур изделия и многоугольники для расчёта — та же арифметика, что в tools/pricing_ref.py и в iOS (Outline.swift). */
object Outline {
    const val ARC_SEGMENTS = 32

    fun area(p: List<PolyPoint>): Double {
        var s = 0.0
        val n = p.size
        for (i in 0 until n) {
            val a = p[(i - 1 + n) % n]
            val b = p[i]
            s += a.x * b.y - b.x * a.y
        }
        return s / 2
    }

    fun segLen(a: PolyPoint, b: PolyPoint): Double = sqrt((b.x - a.x) * (b.x - a.x) + (b.y - a.y) * (b.y - a.y))

    /** Часть многоугольника, где расстояние до прямой a→b внутрь ≥ d (Сазерленд — Ходжмен). cf — признак дуги нового ребра. */
    fun clipHalf(p: List<PolyPoint>, a: PolyPoint, b: PolyPoint, d: Double, cf: Boolean): List<PolyPoint> {
        val ex = b.x - a.x
        val ey = b.y - a.y
        val l = sqrt(ex * ex + ey * ey)
        if (l == 0.0) return p
        fun dist(q: PolyPoint) = (ex * (q.y - a.y) - ey * (q.x - a.x)) / l - d
        val out = mutableListOf<PolyPoint>()
        val n = p.size
        for (i in 0 until n) {
            val s = p[(i - 1 + n) % n]
            val e = p[i]
            val ds = dist(s)
            val de = dist(e)
            if (de >= 0) {
                if (ds < 0) {
                    val t = ds / (ds - de)
                    out += PolyPoint(s.x + t * (e.x - s.x), s.y + t * (e.y - s.y), cf)
                }
                out += e
            } else if (ds >= 0) {
                val t = ds / (ds - de)
                out += PolyPoint(s.x + t * (e.x - s.x), s.y + t * (e.y - s.y), e.arc)
            }
        }
        val res = mutableListOf<PolyPoint>()
        for (q in out) {
            val last = res.lastOrNull()
            if (last != null && abs(q.x - last.x) < 1e-6 && abs(q.y - last.y) < 1e-6) continue
            res += q
        }
        if (res.size > 1 && abs(res[0].x - res.last().x) < 1e-6 && abs(res[0].y - res.last().y) < 1e-6) {
            val last = res.removeAt(res.lastIndex)
            res[0] = res[0].copy(arc = last.arc)
        }
        return if (res.size >= 3) res else emptyList()
    }

    /** P ∩ C (C — выпуклый). */
    fun clip(p: List<PolyPoint>, c: List<PolyPoint>): List<PolyPoint> {
        var out = p
        val n = c.size
        for (i in 0 until n) {
            if (out.isEmpty()) return emptyList()
            out = clipHalf(out, c[(i - 1 + n) % n], c[i], 0.0, c[i].arc)
        }
        return out
    }

    /** Выпуклый контур, сдвинутый внутрь на d мм (d < 0 — наружу). */
    fun inset(c: List<PolyPoint>, d: Double): List<PolyPoint> {
        if (c.isEmpty()) return emptyList()
        val minX = c.minOf { it.x }
        val maxX = c.maxOf { it.x }
        val minY = c.minOf { it.y }
        val maxY = c.maxOf { it.y }
        val m = abs(d) + 1000
        var out = listOf(PolyPoint(minX - m, minY - m), PolyPoint(maxX + m, minY - m), PolyPoint(maxX + m, maxY + m), PolyPoint(minX - m, maxY + m))
        val n = c.size
        for (i in 0 until n) {
            if (out.isEmpty()) return emptyList()
            out = clipHalf(out, c[(i - 1 + n) % n], c[i], d, c[i].arc)
        }
        return out
    }

    /** Длина части отрезка p0→p1 внутри выпуклого C. */
    fun clipSegment(p0: PolyPoint, p1: PolyPoint, c: List<PolyPoint>): Double {
        var t0 = 0.0
        var t1 = 1.0
        val n = c.size
        for (i in 0 until n) {
            val a = c[(i - 1 + n) % n]
            val b = c[i]
            val ex = b.x - a.x
            val ey = b.y - a.y
            val l = sqrt(ex * ex + ey * ey)
            if (l == 0.0) continue
            val d0 = (ex * (p0.y - a.y) - ey * (p0.x - a.x)) / l
            val d1 = (ex * (p1.y - a.y) - ey * (p1.x - a.x)) / l
            if (d0 < 0 && d1 < 0) return 0.0
            if (d0 < 0) t0 = max(t0, d0 / (d0 - d1))
            else if (d1 < 0) t1 = min(t1, d0 / (d0 - d1))
            if (t1 <= t0) return 0.0
        }
        return (t1 - t0) * segLen(p0, p1)
    }

    /** Детали по рёбрам: подряд идущие рёбра дуги — одна гнутая деталь. skipBottom = H — без низа (у двери порог). */
    fun pieces(p: List<PolyPoint>, skipBottom: Double? = null): List<EdgePiece> {
        val n = p.size
        if (n < 3) return emptyList()
        var start = 0
        for (i in 0 until n) if (!(p[i].arc && p[(i - 1 + n) % n].arc)) { start = i; break }
        val out = mutableListOf<EdgePiece>()
        var cur: EdgePiece? = null
        for (k in 0 until n) {
            val i = (start + k) % n
            val a = p[(i - 1 + n) % n]
            val b = p[i]
            val len = segLen(a, b)
            val f = b.arc
            if (skipBottom != null && !f && a.y >= skipBottom - 0.5 && b.y >= skipBottom - 0.5) {
                cur?.let { out += it }
                cur = null
                continue
            }
            val c = cur
            if (f && c != null && c.arc) {
                cur = EdgePiece(c.length + len, true, false)
                continue
            }
            if (c != null) out += c
            cur = EdgePiece(len, f, abs(b.y - a.y) > abs(b.x - a.x))
        }
        cur?.let { out += it }
        return out.filter { it.length >= 1 }
    }

    /** Выпуклая оболочка целых точек (монотонная цепочка), обход с положительной площадью. */
    fun convexHull(pts: List<List<Int>>): List<PolyPoint> {
        val ps = pts.filter { it.size >= 2 }.map { it[0] to it[1] }.toSet().sortedWith(compareBy({ it.first }, { it.second }))
        if (ps.size < 3) return emptyList()
        fun cross(o: Pair<Int, Int>, a: Pair<Int, Int>, b: Pair<Int, Int>) =
            (a.first - o.first).toLong() * (b.second - o.second) - (a.second - o.second).toLong() * (b.first - o.first)
        val lower = mutableListOf<Pair<Int, Int>>()
        val upper = mutableListOf<Pair<Int, Int>>()
        for (q in ps) {
            while (lower.size >= 2 && cross(lower[lower.size - 2], lower[lower.size - 1], q) <= 0) lower.removeAt(lower.lastIndex)
            lower += q
        }
        for (q in ps.reversed()) {
            while (upper.size >= 2 && cross(upper[upper.size - 2], upper[upper.size - 1], q) <= 0) upper.removeAt(upper.lastIndex)
            upper += q
        }
        val hull = lower.dropLast(1) + upper.dropLast(1)
        if (hull.size < 3) return emptyList()
        var res = hull.map { PolyPoint(it.first.toDouble(), it.second.toDouble()) }
        if (area(res) < 0) res = res.reversed()
        return res
    }

    /** Контур изделия или null (прямоугольник). Точки дуги — рациональная параметризация (только + − × ÷). */
    fun polygon(spec: WindowSpec): List<PolyPoint>? {
        val w = spec.widthMm
        val h = spec.heightMm
        return when (spec.shape.kind) {
            ShapeKind.RECT -> null
            ShapeKind.ARCH -> {
                var rise = spec.shape.riseMm.coerceIn(0, maxOf(0, h)).toDouble()
                rise = min(rise, w.toDouble() / 2)
                if (rise < 1) return null
                val wd = w.toDouble()
                val r = (wd * wd / 4 + rise * rise) / (2 * rise)
                val t0 = (wd / 2) / (2 * r - rise)
                val p = mutableListOf(PolyPoint(0.0, h.toDouble()), PolyPoint(0.0, rise))
                for (k in 1 until ARC_SEGMENTS) {
                    val t = -t0 + 2 * t0 * k / ARC_SEGMENTS
                    val q = 1 + t * t
                    p += PolyPoint(wd / 2 + r * (2 * t / q), r - r * ((1 - t * t) / q), true)
                }
                p += PolyPoint(wd, rise, true)
                p += PolyPoint(wd, h.toDouble())
                p
            }
            else -> convexHull(spec.shape.points.filter { it.size >= 2 }.map { listOf(it[0].coerceIn(0, w), it[1].coerceIn(0, h)) }).ifEmpty { null }
        }
    }

    /** Точка внутри выпуклого контура (для подписей на схеме). */
    fun contains(p: List<PolyPoint>, x: Double, y: Double): Boolean {
        val n = p.size
        for (i in 0 until n) {
            val a = p[(i - 1 + n) % n]
            val b = p[i]
            if ((b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x) < 0) return false
        }
        return true
    }

    /** Длина дуги арки по раме, мм (для услуги гиба). */
    fun arcLength(spec: WindowSpec): Double {
        if (spec.shape.kind != ShapeKind.ARCH) return 0.0
        val p = polygon(spec) ?: return 0.0
        return pieces(p).filter { it.arc }.fold(0.0) { a, x -> a + x.length }
    }

    /** Вид контура для расчёта (арка с нулевой дугой — прямоугольник). */
    fun kind(spec: WindowSpec): ShapeKind = if (polygon(spec) == null) ShapeKind.RECT else spec.shape.kind
}
