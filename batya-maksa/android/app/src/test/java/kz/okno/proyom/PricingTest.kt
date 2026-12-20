package kz.okno.proyom

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** Сверка с эталонным расчётом tools/pricing_ref.py (test-cases.json) — те же суммы, что в iOS. */
class PricingTest {
    private val catalog = Catalog.parse(File("src/main/assets/catalog.json").readText())

    @Test fun catalogLoads() {
        assertEquals(listOf("bkt77", "bkf50", "bko45", "opc40", "wdc47"), catalog.systems.map { it.id })
        assertTrue(catalog.articles.size > 500)
        assertEquals(16.0, catalog.vatPercent, 0.0)
        for (s in catalog.systems) for (r in s.rules) {
            (listOfNotNull(r.code, r.doorCode, r.doorCodeIn) + (r.byFill ?: emptyList()).map { it.code } + (r.byHeight ?: emptyList()).map { it.code }).forEach {
                assertNotNull("${s.id}: $it", catalog.article(it))
            }
        }
    }

    @Test fun matchesReferenceCalculation() = checkCases("test-cases.json", 19)

    /** 118 изделий всех видов (tools/variants.py): прямоугольные, двери, арки, треугольники, трапеции, скосы, «домики», фасады BKF 50. */
    @Test fun matchesVariants() = checkCases("variants.json", 121)

    private fun checkCases(file: String, count: Int) {
        val text = javaClass.classLoader!!.getResource(file).readText()
        val cases = JSONArray(text)
        assertEquals(count, cases.length())
        for (i in 0 until cases.length()) {
            val t = cases.getJSONObject(i)
            val offer = t.getJSONObject("offer")
            val opt = OfferOptions.fromJson(offer.getJSONObject("options"))
            val positions = offer.getJSONArray("items").objects().map {
                Position(spec = WindowSpec.fromJson(it.getJSONObject("spec")), selection = Selection.fromJson(it.getJSONObject("selection")))
            }
            val e = t.getJSONObject("expected")
            val b = Pricing.offer(positions, opt, catalog)
            val name = t.getString("name")
            fun doubles(k: String) = e.getJSONArray(k).let { a -> (0 until a.length()).map { a.getDouble(it) } }
            assertEquals(name, doubles("unit_totals"), b.items.map { it.unitTotal })
            assertEquals(name, doubles("totals"), b.items.map { it.total })
            assertEquals(name, e.getDouble("subtotal"), b.subtotal, 0.0)
            assertEquals(name, e.getDouble("discount"), b.discount, 0.0)
            assertEquals(name, e.getDouble("total"), b.total, 0.0)
            assertEquals(name, e.getDouble("vat_included"), b.vatIncluded, 0.0)
            val bars = e.getJSONObject("bars").let { o -> o.keys().asSequence().associateWith { o.getInt(it) } }
            assertEquals(name, bars, b.bars)
            val warns = e.getJSONArray("warnings").let { a -> (0 until a.length()).map { a.getJSONArray(it).strings() } }
            assertEquals(name, warns, b.items.map { it.limits.map { w -> w.kind } })
        }
    }

    /** Карты раскроя ORGADATA (окно 1500×2300): длины деталей до миллиметра. */
    @Test fun geometryMatchesOrgadata() {
        val s = WindowSpec(widthMm = 1500, heightMm = 2300, layout = Layout(Split.COLUMNS, listOf(
            Section(750, listOf(Cell(1650, Opening.TILT_TURN, Hinge.LEFT), Cell(650))),
            Section(750, listOf(Cell(1650), Cell(650))))))
        val g = Pricing.geometry(s, catalog.system("bkt77")!!)
        assertEquals(listOf(1500, 1500, 2300, 2300), g.pieces["frame"]!!.sorted())
        assertEquals(listOf(687, 687, 2216), g.pieces["impost"]!!.sorted())
        assertEquals(listOf(699, 699, 1599, 1599), g.pieces["sash"]!!.sorted())
        assertEquals(13416, g.pieces["bead"]!!.sum())
    }

    @Test fun workerResponseAndAutoSelection() {
        val o = JSONObject("""
            {"width_mm":1200,"height_mm":2700,"product":"window","quantity":1,
             "layout":{"split":"columns","sections":[{"size_mm":800,"cells":[{"size_mm":1700,"opening":"tilt_turn","hinge":"left","inward":true,"door":false},{"size_mm":1000,"opening":"fixed","hinge":"none"}]},{"size_mm":400,"cells":[{"size_mm":2700,"opening":"fixed"}]}]},
             "system":"BKT 77, BKF 50","fill_mm":32,"color":"RAL 7024","info":[{"label":"Система","value":"BKT 77"}],"confidence":0.9}
        """)
        val s = WindowSpec.fromJson(o)
        assertEquals(listOf(800, 400), s.layout.sections.map { it.sizeMm })
        assertEquals(Opening.TILT_TURN, s.layout.sections[0].cells[0].opening)
        assertNull(s.layoutMismatch)
        val sel = Pricing.autoSelection(s, catalog)
        assertEquals("bkt77", sel.systemId)
        assertEquals("ral7024", sel.colorId)
        assertEquals(32, sel.fillMm)
        // Обратно в JSON и снова — без потерь.
        assertEquals(s, WindowSpec.fromJson(s.toJson()))
    }

    @Test fun legacyHistoryAndGridEditing() {
        val old = WindowSpec.fromJson(JSONObject("""{"width_mm":1800,"height_mm":1400,"type":"double_sash","sashes":[{"width_mm":900,"opening":"tilt_turn"},{"opening":"fixed"}]}"""))
        assertEquals(2, old.layout.sections.size)
        assertEquals(1800, old.layout.sections.sumOf { it.sizeMm })
        val door = WindowSpec(widthMm = 1000, heightMm = 2000, layout = Layout(Split.ROWS, listOf(
            Section(700, listOf(Cell(1000, Opening.TILT))), Section(1300, listOf(Cell(1000, Opening.TURN, Hinge.LEFT, door = true))))))
        assertEquals(listOf(listOf(0.0, 0.0, 1000.0, 700.0), listOf(0.0, 700.0, 1000.0, 1300.0)), door.cellRects.map { listOf(it.x, it.y, it.w, it.h) })
        val bigger = door.copy(heightMm = 2100)
        assertNotNull(bigger.layoutMismatch)
        assertNull(bigger.fitted().layoutMismatch)
        assertEquals(Hinge.BOTTOM, Cell(100, Opening.TILT, Hinge.LEFT).normalized().hinge)
        // Пара створок только у поворотных; деление ячейки поперёк
        assertEquals(1, Cell(100, Opening.TILT, leaves = 2).normalized().leaves)
        assertEquals(2, Cell(100, Opening.TURN, Hinge.LEFT, leaves = 2).normalized().leaves)
        val split = WindowSpec(widthMm = 1400, heightMm = 2600, shape = Shape(ShapeKind.ARCH, riseMm = 500), layout = Layout(Split.ROWS, listOf(
            Section(500, listOf(Cell(1400))),
            Section(2100, listOf(Cell(700), Cell(700, parts = listOf(Cell(1500, Opening.TILT_TURN, Hinge.RIGHT), Cell(600))))))))
        assertNull(split.layoutMismatch)
        assertEquals(listOf("1.1", "2.1", "2.2.1", "2.2.2"), split.cellRects.map { it.label })
        assertEquals(listOf(700.0, 500.0, 700.0, 1500.0), split.cellRects[2].let { listOf(it.x, it.y, it.w, it.h) })
        assertEquals(split, WindowSpec.fromJson(split.toJson()))
        assertTrue(split.areaM2 < 1.4 * 2.6)
    }

    /** Двухстворчатая дверь: профили T наружу, Z внутрь; витраж: стойки и ригели по высоте. */
    @Test fun doorProfilesAndFacadeHeights() {
        val bkt = catalog.system("bkt77")!!
        val door = WindowSpec(widthMm = 1600, heightMm = 2200, product = Product.DOOR, layout = Layout(Split.COLUMNS, listOf(
            Section(1600, listOf(Cell(2200, Opening.TURN, Hinge.LEFT, inward = false, door = true, leaves = 2))))))
        val sel = Selection("bkt77", 32, "ral7024")
        val codes = bkt.rules.mapNotNull { r -> Pricing.ruleCode(r, door, sel)?.takeIf { Pricing.geometry(door, bkt)[r.base] > 0 } }
        assertTrue(codes.containsAll(listOf("WDT.77.F0004", "WDT.77.V0007", "WDT.77.A0003", "WDT.77.P0003", "WDT.67.G0003")))
        val inDoor = door.copy(layout = Layout(Split.COLUMNS, listOf(Section(1600, listOf(Cell(2200, Opening.TURN, Hinge.LEFT, inward = true, door = true, leaves = 2))))))
        val codesIn = bkt.rules.mapNotNull { r -> Pricing.ruleCode(r, inDoor, sel)?.takeIf { Pricing.geometry(inDoor, bkt)[r.base] > 0 } }
        assertTrue(codesIn.containsAll(listOf("WDT.77.F0005", "WDT.77.V0008", "WDT.77.A0004", "WDT.77.P0002", "WDT.67.G0003")))
        val bkf = catalog.system("bkf50")!!
        val stoyka = bkf.rules.first { it.base == "vert_len_m" && it.profile }
        fun code(h: Int) = Pricing.ruleCode(stoyka, WindowSpec(widthMm = 2000, heightMm = h, product = Product.FACADE), Selection("bkf50"))
        assertEquals("FST.50.S0005", code(3000))
        assertEquals("FST.50.S0006", code(3500))
        assertEquals("FST.50.S0007", code(4500))
    }
}
