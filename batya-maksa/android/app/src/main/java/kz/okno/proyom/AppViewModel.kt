package kz.okno.proyom

import android.app.Application
import android.graphics.Bitmap
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import kotlin.math.max
import kotlin.math.min

enum class Tab { ESTIMATE, HISTORY, CATALOG, SETTINGS }

sealed interface Phase {
    data object Idle : Phase
    data object Analyzing : Phase
    data object Ready : Phase
    data class Failed(val message: String) : Phase
}

/** Стиль ИИ-фото. */
enum class RenderStyle(val key: String, val title: String) { FACADE("facade", "Фасад"), INTERIOR("interior", "Интерьер"), STUDIO("studio", "Студия") }

/** Размер на схеме, который можно изменить нажатием (выделен голубым). path — ячейка (часть) для CELL. */
data class SchemeDimension(val kind: Kind, val section: Int = 0, val index: Int = 0, val value: Int, val title: String,
                           val path: List<Int> = emptyList()) {
    enum class Kind { WIDTH, HEIGHT, SECTION, CELL }
}

/**
 * Коммерческое предложение из нескольких окон. Редактируется «текущее» окно;
 * «Добавить» — новое окно в КП, «Новый» — начать КП заново. Логика как в iOS (EstimateViewModel).
 */
@OptIn(FlowPreview::class, ExperimentalCoroutinesApi::class)
class AppViewModel(app: Application) : AndroidViewModel(app) {
    val prefs = Prefs(app)
    private val catalogStore = CatalogStore(app)
    private val historyStore = HistoryStore(app)
    private val draftStore = DraftStore(app)
    /** Файлы пишутся по очереди в фоне — без рывков интерфейса и без гонок записи. */
    private val io = Dispatchers.IO.limitedParallelism(1)

    var tab by mutableStateOf(Tab.ESTIMATE)
    var phase by mutableStateOf<Phase>(Phase.Idle)
    var positions by mutableStateOf(listOf<Position>())
        private set
    var current by mutableStateOf(0)
        private set
    var options by mutableStateOf(OfferOptions())
    var drawings by mutableStateOf(mapOf<String, Bitmap>())
        private set
    var renders by mutableStateOf(mapOf<String, Bitmap>())
        private set
    var rendering by mutableStateOf(setOf<String>())
        private set
    var renderErrors by mutableStateOf(mapOf<String, String>())
        private set
    var renderStyle by mutableStateOf(RenderStyle.FACADE)
    /** Фото, которое сейчас распознаётся (экран анализа и «Повторить»). */
    var pendingImage by mutableStateOf<Bitmap?>(null)
        private set
    var catalog by mutableStateOf(catalogStore.load())
        private set
    var catalogModified by mutableStateOf(catalogStore.isModified)
        private set
    var history by mutableStateOf(historyStore.load())
        private set
    var company by mutableStateOf(prefs.company)
        private set
    /** Тема: "system" | "light" | "dark" — как на iPhone. */
    var theme by mutableStateOf(prefs.theme)
        private set

    private var historyId: String? = null
    private var savedState by mutableStateOf<Pair<List<Position>, OfferOptions>?>(null)
    /** Идёт распознавание чертежа (отменяется «Отмена» и «Новый»). */
    private var analysisJob: Job? = null
    /** Черновик КП на диске (в демо-режиме не пишется). */
    private var persist = true

    private fun api() = Api(BuildConfig.WORKER_URL)

    init {
        restoreDraft()
        viewModelScope.launch {
            snapshotFlow { Triple(positions, options, current) }.drop(1).debounce(400).collect { writeDraft() }
        }
        viewModelScope.launch {
            snapshotFlow { drawings to renders }.drop(1).debounce(800).collect { (d, r) ->
                if (persist) withContext(io) { draftStore.syncImages(d, r) }
            }
        }
    }

    // ---------- Текущее окно ----------

    private val cur: Int? get() = current.takeIf { it in positions.indices }
    var spec: WindowSpec
        get() = cur?.let { positions[it].spec } ?: WindowSpec()
        set(v) { cur?.let { i -> positions = positions.toMutableList().also { it[i] = it[i].copy(spec = v) } } }
    var selection: Selection
        get() = cur?.let { positions[it].selection } ?: Selection()
        set(v) { cur?.let { i -> positions = positions.toMutableList().also { it[i] = it[i].copy(selection = v) } } }
    var mark: String
        get() = cur?.let { positions[it].mark } ?: ""
        set(v) { cur?.let { i -> positions = positions.toMutableList().also { it[i] = it[i].copy(mark = v) } } }
    val currentId: String? get() = cur?.let { positions[it].id }
    val drawing: Bitmap? get() = currentId?.let { drawings[it] }
    val render: Bitmap? get() = currentId?.let { renders[it] }
    val isRendering: Boolean get() = currentId?.let { it in rendering } ?: false
    val renderError: String? get() = currentId?.let { renderErrors[it] }

    /** Расчёт всего КП (общий раскрой и уплотнители). */
    val offer: OfferBreakdown get() = Pricing.offer(positions, options, catalog)
    val isSaved: Boolean get() = positions.isNotEmpty() && savedState == (positions to options)

    fun updateSpec(f: (WindowSpec) -> WindowSpec) { spec = f(spec) }
    fun updateSelection(f: (Selection) -> Selection) { selection = f(selection) }
    fun updateOptions(f: (OfferOptions) -> OfferOptions) { options = f(options) }

    // ---------- Добавление окон ----------

    /** Новое окно по фото чертежа. */
    fun start(image: Bitmap) {
        analysisJob?.cancel()
        pendingImage = image
        phase = Phase.Analyzing
        analysisJob = viewModelScope.launch {
            try {
                val result = api().analyze(image)
                analysisJob = null
                val p = Position(mark = nextMark(), spec = result.copy(quantity = max(1, result.quantity)),
                    selection = Pricing.autoSelection(result, catalog))
                drawings = drawings + (p.id to image)
                pendingImage = null
                positions = positions + p
                current = positions.lastIndex
                phase = Phase.Ready
                // ИИ-фото — только по кнопке: одно фото тратит больше лимита ИИ, чем чтение чертежа
            } catch (e: CancellationException) {
                throw e // отменено кнопкой «Отмена» / «Новый»
            } catch (e: Exception) {
                analysisJob = null
                phase = Phase.Failed(e.message ?: "Ошибка")
            }
        }
    }

    fun retry() { pendingImage?.let { start(it) } }

    /** Отменить распознавание или вернуться к КП после ошибки. */
    fun cancelAdding() {
        analysisJob?.cancel(); analysisJob = null
        pendingImage = null; phase = if (positions.isEmpty()) Phase.Idle else Phase.Ready
    }

    /** Новое окно вручную (с выбором как у последнего окна КП). */
    fun addManual() {
        val last = positions.lastOrNull()
        val sel = last?.selection?.copy(overrides = emptyList()) ?: Pricing.autoSelection(WindowSpec(), catalog)
        append(Position(mark = nextMark(), selection = sel))
    }

    fun manual() = addManual()

    /** После неудачного распознавания: окно вручную, а фото чертежа остаётся у окна (вкладка «Чертёж»). */
    fun addManualFromPhoto() {
        val img = pendingImage
        analysisJob?.cancel(); analysisJob = null
        pendingImage = null
        addManual()
        if (img != null) positions.lastOrNull()?.let { drawings = drawings + (it.id to img) }
    }

    /** Копия текущего окна. */
    fun duplicateCurrent() {
        val i = cur ?: return
        val src = positions[i]
        val p = src.copy(id = java.util.UUID.randomUUID().toString(), mark = nextMark())
        drawings[src.id]?.let { drawings = drawings + (p.id to it) }
        renders[src.id]?.let { renders = renders + (p.id to it) }
        append(p)
    }

    fun removePosition(i: Int) {
        if (i !in positions.indices) return
        val id = positions[i].id
        positions = positions.filterIndexed { j, _ -> j != i }
        drawings = drawings - id; renders = renders - id; renderErrors = renderErrors - id
        // Убрали окно левее текущего — текущее сдвигается, чтобы осталось выбранным то же окно
        if (i < current) current -= 1
        current = min(current, max(0, positions.lastIndex))
        if (positions.isEmpty()) phase = Phase.Idle
    }

    fun select(i: Int) { if (i in positions.indices) current = i }

    private fun append(p: Position) {
        positions = positions + p
        current = positions.lastIndex
        phase = Phase.Ready
        tab = Tab.ESTIMATE
    }

    private fun nextMark(): String {
        val used = positions.mapNotNull { it.mark.filter(Char::isDigit).toIntOrNull() }
        return "ОК-${(used.maxOrNull() ?: 0) + 1}"
    }

    /** «Новый»: начать КП заново. */
    fun reset() {
        analysisJob?.cancel(); analysisJob = null
        phase = Phase.Idle
        positions = emptyList(); current = 0; options = OfferOptions()
        drawings = emptyMap(); renders = emptyMap(); renderErrors = emptyMap(); rendering = emptySet()
        pendingImage = null; historyId = null; savedState = null
    }

    // ---------- ИИ-фото по схеме ----------

    fun renderPhoto() {
        val i = cur ?: return
        val p = positions[i]
        if (p.id in rendering) return
        rendering = rendering + p.id
        renderErrors = renderErrors - p.id
        viewModelScope.launch {
            try {
                val col = catalog.color(p.selection.colorId)
                val scheme = withContext(Dispatchers.Default) { cleanSchemePng(p.spec, col?.hex ?: "#45494E") }
                val s = if (col != null) p.spec.copy(color = "${col.code} ${col.name}") else p.spec
                // Фото чертежа — главный образец (форма, створки как нарисовано), схема — точная геометрия
                val bmp = api().render(s, scheme, drawings[p.id], renderStyle.key)
                // Окно могли убрать из КП, пока рисовалось фото
                if (positions.any { it.id == p.id }) renders = renders + (p.id to bmp)
            } catch (e: CancellationException) {
                rendering = rendering - p.id
                throw e
            } catch (e: Exception) {
                if (positions.any { it.id == p.id }) renderErrors = renderErrors + (p.id to (e.message ?: "Ошибка"))
            }
            rendering = rendering - p.id
        }
    }

    // ---------- Нестандарт ----------

    fun applyRecommendation(w: LimitWarning) {
        if (w.role.isEmpty()) return
        selection = selection.withOverride(w.role, if (w.applied) null else w.code)
    }

    /** Изменение размера, нажатого на схеме. */
    fun applyDimension(d: SchemeDimension, value: Int) {
        when (d.kind) {
            SchemeDimension.Kind.WIDTH -> setSize(width = value)
            SchemeDimension.Kind.HEIGHT -> setSize(height = value)
            SchemeDimension.Kind.SECTION -> setSectionSize(d.section, value)
            SchemeDimension.Kind.CELL -> setCellSize(d.path, value)
        }
    }

    // ---------- Редактирование сетки ----------

    fun setSize(width: Int? = null, height: Int? = null) {
        val w = min(20000, max(100, width ?: spec.widthMm))
        val h = min(20000, max(100, height ?: spec.heightMm))
        // Фигура растягивается вместе с габаритом
        val sh = when {
            spec.shape.kind == ShapeKind.ARCH -> spec.shape.copy(riseMm = minOf(spec.shape.riseMm, w / 2, h))
            !spec.shape.isRect -> spec.shape.scaled(spec.widthMm, spec.heightMm, w, h)
            else -> spec.shape
        }
        spec = spec.copy(widthMm = w, heightMm = h, shape = sh).fitted()
    }

    // ---------- Форма изделия ----------

    fun setShape(kind: ShapeKind) {
        if (kind == spec.shape.kind) return
        val sh = Shape.preset(kind, spec.widthMm, spec.heightMm)
        var s = spec.copy(shape = sh)
        // Для арки — ряд под дугу, если сетка ещё простая
        if (kind == ShapeKind.ARCH && s.layout.sections.size == 1 && s.layout.sections[0].cells.size == 1) {
            val bottom = s.layout.sections[0].cells[0].copy(sizeMm = s.widthMm)
            s = s.copy(layout = Layout(Split.ROWS, listOf(Section(sh.riseMm, listOf(Cell(s.widthMm))), Section(s.heightMm - sh.riseMm, listOf(bottom)))))
        }
        spec = s.fitted()
    }

    fun setArchRise(v: Int) {
        val rise = minOf(max(1, v), spec.widthMm / 2, spec.heightMm)
        var s = spec
        // Ряд под дугой следует за высотой арки
        val secs = s.layout.sections
        if (s.layout.split == Split.ROWS && secs.size >= 2 && secs[0].sizeMm == s.shape.riseMm) {
            val diff = rise - secs[0].sizeMm
            if (secs[1].sizeMm - diff >= 100) {
                val list = secs.toMutableList()
                list[0] = list[0].copy(sizeMm = rise)
                list[1] = list[1].copy(sizeMm = list[1].sizeMm - diff)
                s = s.copy(layout = s.layout.copy(sections = list))
            }
        }
        spec = s.copy(shape = s.shape.copy(riseMm = rise)).fitted()
    }
    fun setTriangleApex(v: Int) { spec = spec.copy(shape = Shape.triangle(spec.widthMm, spec.heightMm, v)) }
    fun setTrapezoid(top: Int? = null, bottom: Int? = null) {
        val (t, b) = spec.shape.trapezoidWidths(spec.heightMm)
        spec = spec.copy(shape = Shape.trapezoid(spec.widthMm, spec.heightMm, top ?: t, bottom ?: b))
    }
    fun setSlope(left: Int? = null, right: Int? = null) {
        val (l, r) = spec.shape.slopeHeights(spec.widthMm, spec.heightMm)
        spec = spec.copy(shape = Shape.slope(spec.widthMm, spec.heightMm, left ?: l, right ?: r))
    }
    fun setPoint(i: Int, x: Int? = null, y: Int? = null) {
        val pts = spec.shape.points.toMutableList()
        if (i !in pts.indices) return
        pts[i] = listOf((x ?: pts[i][0]).coerceIn(0, spec.widthMm), (y ?: pts[i][1]).coerceIn(0, spec.heightMm))
        spec = spec.copy(shape = spec.shape.copy(points = pts))
    }
    fun addPoint() {
        val pts = spec.shape.points
        val a = pts.lastOrNull() ?: return
        val b = pts.first()
        spec = spec.copy(shape = spec.shape.copy(points = pts + listOf(listOf((a[0] + b[0]) / 2, (a[1] + b[1]) / 2))))
    }
    fun removePoint(i: Int) {
        val pts = spec.shape.points
        if (pts.size <= 3 || i !in pts.indices) return
        spec = spec.copy(shape = spec.shape.copy(points = pts.filterIndexed { j, _ -> j != i }))
    }

    fun setSplit(split: Split) {
        if (split == spec.layout.split) return
        val main = if (split == Split.COLUMNS) spec.widthMm else spec.heightMm
        val cross = if (split == Split.COLUMNS) spec.heightMm else spec.widthMm
        val n = max(1, spec.layout.sections.size)
        val opened = spec.cellRects.map { it.cell }.firstOrNull { it.opening != Opening.FIXED }
        spec = spec.copy(layout = Layout(split, (0 until n).map { i ->
            val c = if (i == 0 && opened != null) Cell(cross, opened.opening, opened.hinge) else Cell(cross)
            Section(main / n, listOf(c.normalized()))
        })).fitted()
    }

    private fun sections(f: (MutableList<Section>) -> Unit) {
        val list = spec.layout.sections.toMutableList()
        f(list)
        spec = spec.copy(layout = spec.layout.copy(sections = list)).fitted()
    }

    fun addSection() = sections { list ->
        val n = list.size + 1
        for (i in list.indices) list[i] = list[i].copy(sizeMm = list[i].sizeMm * (n - 1) / n)
        list += Section(spec.mainTotal / n, listOf(Cell(spec.crossTotal)))
    }

    fun removeSection(i: Int) = sections { list ->
        if (list.size > 1 && i in list.indices) {
            val freed = list.removeAt(i).sizeMm
            val j = max(0, i - 1)
            list[j] = list[j].copy(sizeMm = list[j].sizeMm + freed)
        }
    }

    /** Делит ячейку пополам вдоль её уровня (новая соседняя ячейка). */
    fun splitCell(path: List<Int>) {
        spec = spec.withSiblings(path) { cells, i ->
            val a = cells[i].sizeMm / 2
            cells[i] = cells[i].copy(sizeMm = cells[i].sizeMm - a)
            cells.add(i + 1, Cell(a))
        }.fitted()
    }

    /** Делит ячейку поперёк: две части по другой оси (например, створка над глухой частью внутри колонки). */
    fun splitAcross(path: List<Int>) {
        val across = if (path.size == 2) spec.layout.sections.getOrNull(path[0])?.sizeMm ?: 0 else spec.cellAt(path.dropLast(1))?.sizeMm ?: 0
        if (across <= 0) return
        spec = spec.withSiblings(path) { cells, i ->
            val first = cells[i].copy(parts = emptyList(), sizeMm = across - across / 2)
            cells[i] = cells[i].copy(parts = listOf(first, Cell(across / 2)), opening = Opening.FIXED, leaves = 1)
        }.fitted()
    }

    /** Убирает ячейку (объединяет с соседней). Если у родителя осталась одна часть — деление снимается. */
    fun removeCell(path: List<Int>) {
        if (spec.siblings(path).size < 2) return
        var s = spec.withSiblings(path) { cells, i ->
            val freed = cells.removeAt(i).sizeMm
            val j = max(0, i - 1)
            cells[j] = cells[j].copy(sizeMm = cells[j].sizeMm + freed)
        }
        if (path.size > 2) {
            val parent = path.dropLast(1)
            if (s.cellAt(parent)?.parts?.size == 1) s = s.withSiblings(parent) { cells, i -> cells[i] = cells[i].parts[0].copy(sizeMm = cells[i].sizeMm) }
        }
        spec = s.fitted()
    }

    /** Снять деление поперёк: ячейка берёт открывание первой части. */
    fun unsplit(path: List<Int>) {
        spec = spec.withSiblings(path) { cells, i ->
            val c = cells[i]
            val first = c.parts.firstOrNull() ?: return@withSiblings
            cells[i] = first.copy(sizeMm = c.sizeMm, parts = emptyList()).normalized()
        }.fitted()
    }

    fun updateCell(path: List<Int>, f: (Cell) -> Cell) {
        spec = spec.withSiblings(path) { cells, i -> cells[i] = f(cells[i]).normalized() }
    }

    /** Меняет размер секции, забирая разницу у соседней. */
    fun setSectionSize(i: Int, value: Int) = sections { list ->
        if (list.size < 2 || i !in list.indices) return@sections
        val j = if (i == list.lastIndex) i - 1 else i + 1
        val total = list[i].sizeMm + list[j].sizeMm
        val v = min(max(100, value), total - 100)
        list[i] = list[i].copy(sizeMm = v)
        list[j] = list[j].copy(sizeMm = total - v)
    }

    /** Меняет размер ячейки (части), забирая разницу у соседней на том же уровне. */
    fun setCellSize(path: List<Int>, value: Int) {
        if (spec.siblings(path).size < 2) return
        spec = spec.withSiblings(path) { cells, index ->
            val j = if (index == cells.lastIndex) index - 1 else index + 1
            val total = cells[index].sizeMm + cells[j].sizeMm
            val v = min(max(100, value), total - 100)
            cells[index] = cells[index].copy(sizeMm = v)
            cells[j] = cells[j].copy(sizeMm = total - v)
        }.fitted()
    }

    // ---------- История ----------

    fun saveToHistory() {
        if (positions.isEmpty()) return
        val o = offer
        val item = HistoryItem(id = historyId ?: java.util.UUID.randomUUID().toString(), positions = positions, options = options,
            total = o.total, currency = o.currency)
        // Окна, убранные из КП после прошлого сохранения, — их картинки больше не нужны
        val removed = history.firstOrNull { it.id == item.id }?.positions.orEmpty().map { it.id } - positions.map { it.id }.toSet()
        val d = drawings; val r = renders
        history = listOf(item) + history.filter { it.id != item.id }
        val list = history
        historyId = item.id
        savedState = positions to options
        writeDraft()
        viewModelScope.launch(io) {
            for (p in item.positions) {
                historyStore.writeImage(p.id, "d", d[p.id])
                historyStore.writeImage(p.id, "r", r[p.id])
            }
            removed.forEach { historyStore.deleteImages(it) }
            historyStore.save(list)
        }
    }

    fun open(item: HistoryItem) {
        positions = item.positions.map { p ->
            if (catalog.system(p.selection.systemId) != null) p else p.copy(selection = Pricing.autoSelection(p.spec, catalog))
        }
        options = item.options
        drawings = emptyMap(); renders = emptyMap()
        renderErrors = emptyMap()
        current = 0
        historyId = item.id
        savedState = positions to options
        phase = if (positions.isEmpty()) Phase.Idle else Phase.Ready
        tab = Tab.ESTIMATE
        writeDraft()
        // Картинки читаются в фоне: интерфейс открывается сразу
        val ids = positions.map { it.id }
        viewModelScope.launch {
            val (d, r) = withContext(io) {
                ids.mapNotNull { id -> historyStore.image(id, "d")?.let { id to it } }.toMap() to
                    ids.mapNotNull { id -> historyStore.image(id, "r")?.let { id to it } }.toMap()
            }
            if (historyId == item.id) { drawings = drawings + d; renders = renders + r }
        }
    }

    fun delete(item: HistoryItem) {
        history = history.filter { it.id != item.id }
        val list = history
        viewModelScope.launch(io) {
            item.positions.forEach { historyStore.deleteImages(it.id) }
            historyStore.save(list)
        }
    }

    /** Миниатюра для списка истории (вызывать в фоне). */
    fun thumbnail(item: HistoryItem): Bitmap? =
        item.positions.firstNotNullOfOrNull { historyStore.thumb(it.id, "r") ?: historyStore.thumb(it.id, "d") }

    // ---------- Черновик КП ----------

    private fun restoreDraft() {
        val d = draftStore.load() ?: return
        positions = d.positions.map { p ->
            if (catalog.system(p.selection.systemId) != null) p else p.copy(selection = Pricing.autoSelection(p.spec, catalog))
        }
        options = d.options
        current = d.current.coerceIn(0, positions.lastIndex)
        drawings = positions.mapNotNull { p -> draftStore.image(p.id, "d")?.let { p.id to it } }.toMap()
        renders = positions.mapNotNull { p -> draftStore.image(p.id, "r")?.let { p.id to it } }.toMap()
        historyId = d.historyId
        if (d.saved) savedState = positions to options
        phase = Phase.Ready
    }

    private fun writeDraft() {
        if (!persist) return
        val d = if (positions.isEmpty()) null else DraftStore.Draft(positions, options, current, historyId, isSaved)
        viewModelScope.launch(io) { draftStore.save(d) }
    }

    // ---------- Настройки и каталог ----------

    fun changeCompany(v: String) { company = v; prefs.company = v }
    fun changeTheme(v: String) { theme = v; prefs.theme = v }

    /** Правка ставок: изменения пишутся в JSON каталога и сохраняются. */
    fun editCatalog(change: (JSONObject) -> Unit) {
        catalog = catalog.edited(change)
        catalogStore.save(catalog)
        catalogModified = true
    }

    fun resetCatalog() { catalog = catalogStore.reset(); catalogModified = false }

    fun summary(): String {
        val o = offer
        return buildString {
            append(if (options.objectName.isEmpty()) "Коммерческое предложение\n" else "КП: ${options.objectName}\n")
            positions.forEachIndexed { i, p ->
                val b = o.items[i]
                val sys = catalog.system(p.selection.systemId)?.name ?: ""
                val col = catalog.color(p.selection.colorId)?.code ?: ""
                append("\n${i + 1}. ${p.mark}: ${p.spec.product.title} ${p.spec.widthMm}×${p.spec.heightMm} мм, $sys, $col")
                append("\n   ${b.quantity} шт × ${Money.format(b.unitTotal, b.currency)} = ${Money.format(b.total, b.currency)}")
            }
            append("\n\nПлощадь: ${"%.2f".format(o.areaM2)} м²")
            if (o.discount > 0) append("\nСкидка ${options.discountPercent.toInt()}%: −${Money.format(o.discount, o.currency)}")
            append("\nИтого: ${Money.format(o.total, o.currency)} (в т. ч. НДС ${catalog.vatPercent.toInt()}%: ${Money.format(o.vatIncluded, o.currency)})")
            append("\n" + if (options.scope == OfferScope.MATERIALS) "В цену входят: алюминиевый профиль, комплектующие, уплотнители."
                else "В цену входят: профиль, комплектующие, уплотнители, стеклопакеты, фурнитура, изготовление" +
                    (if (positions.any { it.selection.installation }) ", монтаж" else "") + ".")
        }
    }

    /** Демо для проверки: тот же пример, что в iOS (-demo) — КП из двух окон. */
    /** Для автотеста: открыть изделие КП по номеру. */
    fun demoSelect(i: Int) { if (i in positions.indices) current = i }

    fun demo() {
        persist = false
        val s = WindowSpec(
            widthMm = 1200, heightMm = 2700, product = Product.WINDOW,
            layout = Layout(Split.COLUMNS, listOf(
                Section(800, listOf(Cell(1700, Opening.TILT_TURN, Hinge.LEFT), Cell(1000))),
                Section(400, listOf(Cell(2700))),
            )),
            system = "BKT 77", fillMm = 32, color = "RAL 7024", confidence = 0.9,
            info = listOf(InfoItem("Система", "BKT 77"), InfoItem("Заполнение", "32 мм"), InfoItem("Цвет", "RAL 7024"),
                InfoItem("Схема открывания", "поворотно-откидная, петли слева")),
            notes = "1200 2700 1700 1000 800 400. Система BKT 77, заполнение 32, цвет RAL 7024",
        )
        val s2 = WindowSpec(
            widthMm = 1500, heightMm = 2300, quantity = 2,
            layout = Layout(Split.COLUMNS, listOf(
                Section(750, listOf(Cell(1650, Opening.TILT_TURN, Hinge.LEFT), Cell(650))),
                Section(750, listOf(Cell(1650), Cell(650))),
            )),
        )
        // Фигурные изделия и двухстворчатая дверь (эскизы бати Макса)
        val arch = WindowSpec(
            widthMm = 1400, heightMm = 2600, shape = Shape(ShapeKind.ARCH, riseMm = 500),
            layout = Layout(Split.ROWS, listOf(
                Section(500, listOf(Cell(1400))),
                Section(2100, listOf(Cell(700), Cell(700, parts = listOf(Cell(1500, Opening.TILT_TURN, Hinge.RIGHT), Cell(600))))),
            )), system = "BKT 77",
        )
        val door = WindowSpec(
            widthMm = 1600, heightMm = 2200, product = Product.DOOR, inward = false,
            layout = Layout(Split.COLUMNS, listOf(Section(1600, listOf(Cell(2200, Opening.TURN, Hinge.LEFT, inward = false, door = true, leaves = 2))))),
            system = "BKT 77",
        )
        val tri = WindowSpec(
            widthMm = 2100, heightMm = 2300, shape = Shape(ShapeKind.TRIANGLE, points = listOf(listOf(1050, 0), listOf(2100, 2300), listOf(0, 2300))),
            layout = Layout(Split.ROWS, listOf(
                Section(700, listOf(Cell(2100))),
                Section(1600, listOf(Cell(810), Cell(480, Opening.TILT_TURN, Hinge.LEFT), Cell(810))),
            )), system = "BKT 77",
        )
        val sel = Pricing.autoSelection(s, catalog)
        positions = listOf(Position(mark = "ОК-1", spec = s, selection = sel), Position(mark = "ОК-2", spec = s2, selection = sel),
            Position(mark = "ОК-3", spec = arch, selection = sel), Position(mark = "ОК-4", spec = door, selection = sel),
            Position(mark = "ОК-5", spec = tri, selection = sel))
        options = OfferOptions(objectName = "Демо-объект")
        current = 0
        phase = Phase.Ready
        tab = Tab.ESTIMATE
    }
}
