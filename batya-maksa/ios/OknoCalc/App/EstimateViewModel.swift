import SwiftUI
import Combine

/// Коммерческое предложение из нескольких окон. Редактируется «текущее» окно; «Добавить» — новое окно в КП,
/// «Новый» — начать КП заново.
@MainActor
final class EstimateViewModel: ObservableObject {
    enum Phase: Equatable {
        case idle
        case analyzing
        case ready
        case failed(String)
    }

    /// Стиль ИИ-фото
    enum RenderStyle: String, CaseIterable, Identifiable {
        case facade, interior, studio
        var id: String { rawValue }
        var title: String { ["facade": "Фасад", "interior": "Интерьер", "studio": "Студия"][rawValue] ?? rawValue }
    }

    @Published var phase: Phase = .idle
    @Published var tab: AppTab = .estimate
    @Published var positions: [Position] = []
    @Published var current: Int = 0
    @Published var options = OfferOptions()
    @Published var drawings: [UUID: UIImage] = [:]
    @Published var renders: [UUID: UIImage] = [:]
    @Published var rendering: Set<UUID> = []
    @Published var renderErrors: [UUID: String] = [:]
    @Published var renderStyle: RenderStyle = .facade
    /// Фото, которое сейчас распознаётся (для экрана анализа и «Повторить»)
    @Published var pendingImage: UIImage?

    private var historyId: UUID?
    private var savedState: [Position]?
    private var savedOptions: OfferOptions?
    /// Идёт распознавание чертежа (отменяется «Отмена» и «Новый»)
    private var analysisTask: Task<Void, Never>?
    /// Черновик КП на диске (в демо-режиме не пишется)
    private let draft: DraftStore
    private var persistDraft = true
    private var bag = Set<AnyCancellable>()

    private let settings: AppSettings
    private let catalogStore: CatalogStore
    private let history: HistoryStore

    init(settings: AppSettings, catalogStore: CatalogStore, history: HistoryStore) {
        self.settings = settings
        self.catalogStore = catalogStore
        self.history = history
        self.draft = DraftStore()
        applyLaunchArguments()
        if persistDraft { restoreDraft() }
        observeDraft()
        // Для проверки черновика в CI: одно окно вручную (черновик пишется как обычно)
        if ProcessInfo.processInfo.arguments.contains("-manual") { addManual() }
    }

    var companyName: String { settings.companyName }
    var catalog: Catalog { catalogStore.catalog }

    // MARK: Текущее окно

    private var cur: Int? { positions.indices.contains(current) ? current : nil }

    var spec: WindowSpec {
        get { cur.map { positions[$0].spec } ?? WindowSpec() }
        set { if let i = cur { positions[i].spec = newValue } }
    }
    var selection: Selection {
        get { cur.map { positions[$0].selection } ?? Selection() }
        set { if let i = cur { positions[i].selection = newValue } }
    }
    var mark: String {
        get { cur.map { positions[$0].mark } ?? "" }
        set { if let i = cur { positions[i].mark = newValue } }
    }
    var currentId: UUID? { cur.map { positions[$0].id } }
    var drawing: UIImage? { currentId.flatMap { drawings[$0] } }
    var renderImage: UIImage? { currentId.flatMap { renders[$0] } }
    var isRendering: Bool { currentId.map { rendering.contains($0) } ?? false }
    var renderError: String? { currentId.flatMap { renderErrors[$0] } }

    /// Расчёт всего КП (общий раскрой и уплотнители).
    var offer: OfferBreakdown { PricingEngine.offer(positions, options: options, catalog: catalog) }

    var isSaved: Bool { savedState == positions && savedOptions == options && !positions.isEmpty }

    // MARK: Добавление окон

    /// Новое окно по фото чертежа.
    func start(with image: UIImage) {
        let image = image.prepared()
        analysisTask?.cancel()
        pendingImage = image
        withAnimation(.spring(response: 0.45, dampingFraction: 0.9)) { phase = .analyzing }
        analysisTask = Task { await analyze(image) }
    }

    func retry() {
        guard let pendingImage else { return }
        start(with: pendingImage)
    }

    /// Отменить распознавание или вернуться к КП после ошибки.
    func cancelAdding() {
        analysisTask?.cancel()
        analysisTask = nil
        pendingImage = nil
        withAnimation { phase = positions.isEmpty ? .idle : .ready }
    }

    /// Новое окно вручную (параметры по умолчанию или как у последнего окна КП).
    func addManual() {
        var p = Position(mark: nextMark())
        if let last = positions.last {
            p.selection = last.selection
            p.selection.overrides = []
        } else {
            p.selection = PricingEngine.autoSelection(spec: p.spec, catalog: catalog)
        }
        append(p)
    }

    /// После неудачного распознавания: окно вручную, а фото чертежа остаётся у окна (вкладка «Чертёж»).
    func addManualFromPhoto() {
        let img = pendingImage
        analysisTask?.cancel()
        analysisTask = nil
        pendingImage = nil
        addManual()
        if let img, let id = positions.last?.id { drawings[id] = img }
    }

    /// Копия текущего окна (например, такое же окно другого размера).
    func duplicateCurrent() {
        guard let i = cur else { return }
        var p = positions[i]
        p.id = UUID()
        p.mark = nextMark()
        if let d = drawings[positions[i].id] { drawings[p.id] = d }
        if let r = renders[positions[i].id] { renders[p.id] = r }
        append(p)
    }

    func removePosition(_ i: Int) {
        guard positions.indices.contains(i) else { return }
        let id = positions[i].id
        withAnimation(.spring(response: 0.4, dampingFraction: 0.85)) {
            positions.remove(at: i)
            drawings[id] = nil; renders[id] = nil; renderErrors[id] = nil
            // Убрали окно левее текущего — текущее сдвигается, чтобы осталось выбранным то же окно
            if i < current { current -= 1 }
            current = min(current, max(0, positions.count - 1))
            if positions.isEmpty { phase = .idle }
        }
    }

    func select(_ i: Int) {
        guard positions.indices.contains(i) else { return }
        withAnimation(.easeInOut(duration: 0.25)) { current = i }
    }

    private func append(_ p: Position) {
        withAnimation(.spring(response: 0.45, dampingFraction: 0.88)) {
            positions.append(p)
            current = positions.count - 1
            phase = .ready
        }
    }

    private func nextMark() -> String {
        let used = positions.compactMap { Int($0.mark.filter(\.isNumber)) }
        return "ОК-\((used.max() ?? 0) + 1)"
    }

    /// «Новый»: начать КП заново.
    func reset() {
        analysisTask?.cancel()
        analysisTask = nil
        withAnimation(.spring(response: 0.45, dampingFraction: 0.9)) {
            phase = .idle
            positions = []
            current = 0
            options = OfferOptions()
            drawings = [:]; renders = [:]; renderErrors = [:]; rendering = []
            pendingImage = nil
            historyId = nil; savedState = nil; savedOptions = nil
        }
    }

    /// Первое окно вручную с главного экрана.
    func startManual() { addManual() }

    // MARK: История

    func saveToHistory() {
        guard !positions.isEmpty else { return }
        let o = offer
        let item = HistoryItem(id: historyId ?? UUID(), positions: positions, options: options, total: o.total, currency: o.currency)
        history.save(item, drawings: drawings, renders: renders)
        historyId = item.id
        savedState = positions
        savedOptions = options
        writeDraft()
    }

    func load(_ item: HistoryItem) {
        positions = item.positions.map { p in
            var p = p
            if catalog.system(p.selection.systemId) == nil { p.selection = PricingEngine.autoSelection(spec: p.spec, catalog: catalog) }
            return p
        }
        options = item.options
        drawings = [:]; renders = [:]; renderErrors = [:]
        for p in positions {
            if let d = history.drawing(p.id) { drawings[p.id] = d }
            if let r = history.render(p.id) { renders[p.id] = r }
        }
        current = 0
        historyId = item.id
        savedState = positions
        savedOptions = options
        phase = positions.isEmpty ? .idle : .ready
        tab = .estimate
        writeDraft()
    }

    // MARK: ИИ

    private func analyze(_ image: UIImage) async {
        do {
            let client = try APIClient(settings: settings)
            let result = try await client.analyze(drawing: image)
            guard !Task.isCancelled else { return }
            analysisTask = nil
            var p = Position(mark: nextMark(), spec: result, selection: PricingEngine.autoSelection(spec: result, catalog: catalog))
            p.spec.quantity = max(1, result.quantity)
            drawings[p.id] = image
            pendingImage = nil
            UINotificationFeedbackGenerator().notificationOccurred(result.confidence < 0.6 ? .warning : .success)
            withAnimation(.spring(response: 0.5, dampingFraction: 0.85)) {
                positions.append(p)
                current = positions.count - 1
                phase = .ready
            }
            // ИИ-фото — только по кнопке: одно фото тратит больше лимита ИИ, чем чтение чертежа
        } catch {
            // Отменено кнопкой «Отмена» / «Новый» — тихо
            if Task.isCancelled || error is CancellationError || (error as? URLError)?.code == .cancelled { return }
            analysisTask = nil
            UINotificationFeedbackGenerator().notificationOccurred(.error)
            withAnimation(.spring) { phase = .failed(error.localizedDescription) }
        }
    }

    /// ИИ-фото текущего изделия: по фото чертежа и картинке схемы (точная сетка и створки) в выбранном стиле.
    func renderPhoto() async {
        guard let i = cur, !rendering.contains(positions[i].id) else { return }
        let p = positions[i]
        rendering.insert(p.id)
        renderErrors[p.id] = nil
        defer { rendering.remove(p.id) }
        do {
            let client = try APIClient(settings: settings)
            var s = p.spec
            let col = catalog.color(p.selection.colorId)
            if let col { s.color = "\(col.code) \(col.name)" }
            let scheme = SchemeRender.cleanPNG(spec: p.spec, frameHex: col?.hex ?? "#45494E")
            // Фото чертежа — главный образец (форма, створки как нарисовано), схема — точная геометрия
            let drawing = drawings[p.id]
            let img = try await client.render(spec: s, scheme: scheme, drawing: drawing, style: renderStyle.rawValue)
            // Окно могли убрать из КП, пока рисовалось фото
            guard positions.contains(where: { $0.id == p.id }) else { return }
            withAnimation(.easeOut(duration: 0.5)) { renders[p.id] = img }
        } catch {
            if positions.contains(where: { $0.id == p.id }) { renderErrors[p.id] = error.localizedDescription }
        }
    }

    // MARK: Рекомендации для нестандарта

    func applyRecommendation(_ w: LimitWarning) {
        guard !w.role.isEmpty else { return }
        selection.setOverride(w.role, w.applied ? nil : w.code)
    }

    // MARK: Редактирование сетки

    func setSize(width: Int? = nil, height: Int? = nil) {
        let w0 = spec.widthMm, h0 = spec.heightMm
        if let width { spec.widthMm = min(max(100, width), 20000) }
        if let height { spec.heightMm = min(max(100, height), 20000) }
        // Фигура растягивается вместе с габаритом
        if !spec.shape.isRect && spec.shape.kind != .arch { spec.shape = spec.shape.scaled(from: w0, h0, to: spec.widthMm, spec.heightMm) }
        if spec.shape.kind == .arch { spec.shape.riseMm = min(spec.shape.riseMm, spec.widthMm / 2, spec.heightMm) }
        spec.fitLayout()
    }

    // MARK: Форма изделия

    func setShape(_ kind: ShapeKind) {
        guard kind != spec.shape.kind else { return }
        spec.shape = ProductShape.preset(kind, width: spec.widthMm, height: spec.heightMm)
        // Для арки — ряд под дугу, если сетка ещё простая
        if kind == .arch, spec.layout.sections.count == 1, spec.layout.sections[0].cells.count == 1 {
            let rise = spec.shape.riseMm
            var top = Cell(sizeMm: spec.widthMm)
            top.normalize()
            var bottom = spec.layout.sections[0].cells[0]
            bottom.sizeMm = spec.widthMm
            spec.layout = Layout(split: .rows, sections: [GridSection(sizeMm: rise, cells: [top]),
                                                          GridSection(sizeMm: spec.heightMm - rise, cells: [bottom])])
        }
        spec.fitLayout()
    }

    func setArchRise(_ v: Int) {
        let rise = min(max(1, v), spec.widthMm / 2, spec.heightMm)
        // Ряд под дугой следует за высотой арки
        if spec.layout.split == .rows, spec.layout.sections.count >= 2, spec.layout.sections[0].sizeMm == spec.shape.riseMm {
            let diff = rise - spec.layout.sections[0].sizeMm
            if spec.layout.sections[1].sizeMm - diff >= 100 {
                spec.layout.sections[0].sizeMm = rise
                spec.layout.sections[1].sizeMm -= diff
            }
        }
        spec.shape.riseMm = rise
    }
    func setTriangleApex(_ v: Int) { spec.shape = .triangle(width: spec.widthMm, height: spec.heightMm, apex: v) }
    func setTrapezoid(top: Int? = nil, bottom: Int? = nil) {
        let cur = spec.shape.trapezoidWidths(height: spec.heightMm)
        spec.shape = .trapezoid(width: spec.widthMm, height: spec.heightMm, top: top ?? cur.top, bottom: bottom ?? cur.bottom)
    }
    func setSlope(left: Int? = nil, right: Int? = nil) {
        let cur = spec.shape.slopeHeights(width: spec.widthMm, height: spec.heightMm)
        spec.shape = .slope(width: spec.widthMm, height: spec.heightMm, left: left ?? cur.left, right: right ?? cur.right)
    }
    func setPoint(_ i: Int, x: Int? = nil, y: Int? = nil) {
        guard spec.shape.points.indices.contains(i) else { return }
        if let x { spec.shape.points[i][0] = min(max(0, x), spec.widthMm) }
        if let y { spec.shape.points[i][1] = min(max(0, y), spec.heightMm) }
    }
    func addPoint() {
        let pts = spec.shape.points
        guard let last = pts.last, let first = pts.first else { return }
        spec.shape.points.append([(last[0] + first[0]) / 2, (last[1] + first[1]) / 2])
    }
    func removePoint(_ i: Int) {
        guard spec.shape.points.count > 3, spec.shape.points.indices.contains(i) else { return }
        spec.shape.points.remove(at: i)
    }

    func setSplit(_ split: Split) {
        guard split != spec.layout.split else { return }
        // Переворачиваем сетку: колонки ⇄ ряды, сохраняя ячейки там, где это однозначно.
        let main = split == .columns ? spec.widthMm : spec.heightMm
        let cross = split == .columns ? spec.heightMm : spec.widthMm
        let n = spec.layout.sections.count
        let opened = spec.cellRects.map(\.cell).first { $0.opening != .fixed }
        spec.layout = Layout(split: split, sections: (0..<max(1, n)).map { i in
            var c = Cell(sizeMm: cross, opening: i == 0 ? (opened?.opening ?? .fixed) : .fixed, hinge: i == 0 ? (opened?.hinge ?? .none) : .none)
            c.normalize()
            return GridSection(sizeMm: main / max(1, n), cells: [c])
        })
        spec.fitLayout()
    }

    func addSection() {
        let n = spec.layout.sections.count + 1
        let size = spec.mainTotal / n
        for i in spec.layout.sections.indices { spec.layout.sections[i].sizeMm = Int(Double(spec.layout.sections[i].sizeMm) * Double(n - 1) / Double(n)) }
        spec.layout.sections.append(GridSection(sizeMm: size, cells: [Cell(sizeMm: spec.crossTotal)]))
        spec.fitLayout()
    }

    func removeSection(_ i: Int) {
        guard spec.layout.sections.count > 1, spec.layout.sections.indices.contains(i) else { return }
        let freed = spec.layout.sections[i].sizeMm
        spec.layout.sections.remove(at: i)
        spec.layout.sections[max(0, i - 1)].sizeMm += freed
        spec.fitLayout()
    }

    /// Делит ячейку пополам вдоль её уровня (новая соседняя ячейка).
    func splitCell(_ path: [Int]) {
        spec.modifySiblings(of: path) { cells, i in
            let a = cells[i].sizeMm / 2
            cells[i].sizeMm -= a
            cells.insert(Cell(sizeMm: a), at: i + 1)
        }
        spec.fitLayout()
    }

    /// Делит ячейку поперёк: две части по другой оси (например, створка над глухой частью внутри колонки).
    func splitAcross(_ path: [Int]) {
        // Размер ячейки поперёк её уровня — это размер родителя по другой оси
        let across: Int
        if path.count == 2 { across = spec.layout.sections.indices.contains(path[0]) ? spec.layout.sections[path[0]].sizeMm : 0 }
        else { across = spec.cell(at: Array(path.dropLast())).map(\.sizeMm) ?? 0 }
        guard across > 0 else { return }
        spec.modifySiblings(of: path) { cells, i in
            var first = cells[i]
            first.parts = []
            first.sizeMm = across - across / 2
            cells[i].parts = [first, Cell(sizeMm: across / 2)]
            cells[i].opening = .fixed
            cells[i].leaves = 1
        }
        spec.fitLayout()
    }

    /// Убирает ячейку (объединяет с соседней). Если у родителя осталась одна часть — деление снимается.
    func removeCell(_ path: [Int]) {
        guard spec.siblings(of: path).count > 1 else { return }
        spec.modifySiblings(of: path) { cells, i in
            let freed = cells.remove(at: i).sizeMm
            cells[max(0, i - 1)].sizeMm += freed
        }
        if path.count > 2 {
            let parent = Array(path.dropLast())
            if let pc = spec.cell(at: parent), pc.parts.count == 1 {
                spec.modifySiblings(of: parent) { cells, i in
                    let size = cells[i].sizeMm
                    var only = cells[i].parts[0]
                    only.sizeMm = size
                    cells[i] = only
                }
            }
        }
        spec.fitLayout()
    }

    /// Снять деление поперёк: ячейка берёт открывание первой части.
    func unsplit(_ path: [Int]) {
        spec.modifySiblings(of: path) { cells, i in
            guard let first = cells[i].parts.first else { return }
            let size = cells[i].sizeMm
            var c = first
            c.sizeMm = size
            c.parts = []
            c.normalize()
            cells[i] = c
        }
        spec.fitLayout()
    }

    func updateCell(_ path: [Int], _ change: (inout Cell) -> Void) {
        spec.modifySiblings(of: path) { cells, i in
            change(&cells[i])
            cells[i].normalize()
        }
    }

    /// Меняет размер секции, забирая разницу у соседней.
    func setSectionSize(_ i: Int, _ value: Int) {
        guard spec.layout.sections.indices.contains(i), spec.layout.sections.count > 1 else { return }
        let j = i == spec.layout.sections.count - 1 ? i - 1 : i + 1
        let total = spec.layout.sections[i].sizeMm + spec.layout.sections[j].sizeMm
        let v = min(max(100, value), total - 100)
        spec.layout.sections[i].sizeMm = v
        spec.layout.sections[j].sizeMm = total - v
        spec.fitLayout()
    }

    /// Меняет размер ячейки (части), забирая разницу у соседней на том же уровне.
    func setCellSize(_ path: [Int], _ value: Int) {
        guard spec.siblings(of: path).count > 1 else { return }
        spec.modifySiblings(of: path) { cells, index in
            let j = index == cells.count - 1 ? index - 1 : index + 1
            let total = cells[index].sizeMm + cells[j].sizeMm
            let v = min(max(100, value), total - 100)
            cells[index].sizeMm = v
            cells[j].sizeMm = total - v
        }
        spec.fitLayout()
    }

    /// Изменение размера, нажатого на схеме.
    func applyDimension(_ d: SchemeDimension, value: Int) {
        switch d.kind {
        case .width: setSize(width: value)
        case .height: setSize(height: value)
        case .section: setSectionSize(d.section, value)
        case .cell: setCellSize(d.path, value)
        }
    }

    // MARK: Текст КП

    var summaryText: String {
        let o = offer
        var t = options.objectName.isEmpty ? "Коммерческое предложение\n" : "КП: \(options.objectName)\n"
        for (i, p) in positions.enumerated() {
            let b = o.items[i]
            let sys = catalog.system(p.selection.systemId)?.name ?? ""
            let col = catalog.color(p.selection.colorId)?.code ?? ""
            t += "\n\(i + 1). \(p.mark): \(p.spec.product.title) \(p.spec.widthMm)×\(p.spec.heightMm) мм, \(sys), \(col)"
            t += "\n   \(b.quantity) шт × \(Money.format(b.unitTotal, currency: b.currency)) = \(Money.format(b.total, currency: b.currency))"
        }
        t += "\n\nПлощадь: \(String(format: "%.2f", o.areaM2)) м²"
        if o.discount > 0 { t += "\nСкидка \(Int(options.discountPercent))%: −\(Money.format(o.discount, currency: o.currency))" }
        t += "\nИтого: \(Money.format(o.total, currency: o.currency)) (в т. ч. НДС \(Int(catalog.vatPercent))%: \(Money.format(o.vatIncluded, currency: o.currency)))"
        t += "\n" + (options.scope == .materials
            ? "В цену входят: алюминиевый профиль, комплектующие, уплотнители."
            : "В цену входят: профиль, комплектующие, уплотнители, стеклопакеты, фурнитура, изготовление\(positions.contains { $0.selection.installation } ? ", монтаж" : "").")
        return t
    }

    // MARK: Черновик КП

    private func restoreDraft() {
        guard let d = draft.load() else { return }
        positions = d.positions.map { p in
            var p = p
            if catalog.system(p.selection.systemId) == nil { p.selection = PricingEngine.autoSelection(spec: p.spec, catalog: catalog) }
            return p
        }
        options = d.options
        current = min(max(0, d.current), positions.count - 1)
        for p in positions {
            if let img = draft.image(p.id, "d") { drawings[p.id] = img }
            if let img = draft.image(p.id, "r") { renders[p.id] = img }
        }
        historyId = d.historyId
        if d.saved { savedState = positions; savedOptions = options }
        phase = .ready
    }

    private func observeDraft() {
        Publishers.CombineLatest3($positions, $options, $current)
            .dropFirst()
            .debounce(for: .milliseconds(400), scheduler: RunLoop.main)
            .sink { [weak self] _ in MainActor.assumeIsolated { self?.writeDraft() } }
            .store(in: &bag)
        Publishers.CombineLatest($drawings, $renders)
            .dropFirst()
            .debounce(for: .milliseconds(800), scheduler: RunLoop.main)
            .sink { [weak self] d, r in
                MainActor.assumeIsolated {
                    guard let self, self.persistDraft else { return }
                    self.draft.syncImages(drawings: d, renders: r)
                }
            }
            .store(in: &bag)
    }

    private func writeDraft() {
        guard persistDraft else { return }
        draft.save(positions.isEmpty ? nil : DraftStore.Draft(positions: positions, options: options, current: current,
                                                               historyId: historyId, saved: isSaved))
    }

    // MARK: Демо для проверки (запуск с аргументом -demo)

    private func applyLaunchArguments() {
        let args = ProcessInfo.processInfo.arguments
        if args.contains("-demo") {
            persistDraft = false
            var s = WindowSpec()
            s.widthMm = 1200; s.heightMm = 2700; s.product = .window
            s.layout = Layout(split: .columns, sections: [
                GridSection(sizeMm: 800, cells: [Cell(sizeMm: 1700, opening: .tilt_turn, hinge: .left), Cell(sizeMm: 1000)]),
                GridSection(sizeMm: 400, cells: [Cell(sizeMm: 2700)]),
            ])
            s.system = "BKT 77"; s.fillMm = 32; s.color = "RAL 7024"; s.confidence = 0.9
            s.info = [InfoItem(label: "Система", value: "BKT 77"), InfoItem(label: "Заполнение", value: "32 мм"),
                      InfoItem(label: "Цвет", value: "RAL 7024"), InfoItem(label: "Схема открывания", value: "поворотно-откидная, петли слева")]
            s.notes = "1200 2700 1700 1000 800 400. Система BKT 77, заполнение 32, цвет RAL 7024"
            let sel = PricingEngine.autoSelection(spec: s, catalog: catalog)
            var s2 = WindowSpec()
            s2.widthMm = 1500; s2.heightMm = 2300
            s2.layout = Layout(split: .columns, sections: [
                GridSection(sizeMm: 750, cells: [Cell(sizeMm: 1650, opening: .tilt_turn, hinge: .left), Cell(sizeMm: 650)]),
                GridSection(sizeMm: 750, cells: [Cell(sizeMm: 1650), Cell(sizeMm: 650)]),
            ])
            s2.quantity = 2
            // Фигурные изделия и двухстворчатая дверь (эскизы бати Макса)
            var arch = WindowSpec()
            arch.widthMm = 1400; arch.heightMm = 2600; arch.system = "BKT 77"
            arch.shape = ProductShape(kind: .arch, riseMm: 500)
            arch.layout = Layout(split: .rows, sections: [
                GridSection(sizeMm: 500, cells: [Cell(sizeMm: 1400)]),
                GridSection(sizeMm: 2100, cells: [Cell(sizeMm: 700), Cell(sizeMm: 700, parts: [Cell(sizeMm: 1500, opening: .tilt_turn, hinge: .right), Cell(sizeMm: 600)])]),
            ])
            var door = WindowSpec()
            door.widthMm = 1600; door.heightMm = 2200; door.product = .door; door.inward = false; door.system = "BKT 77"
            door.layout = Layout(split: .columns, sections: [GridSection(sizeMm: 1600, cells: [Cell(sizeMm: 2200, opening: .turn, hinge: .left, inward: false, door: true, leaves: 2)])])
            var tri = WindowSpec()
            tri.widthMm = 2100; tri.heightMm = 2300; tri.system = "BKT 77"
            tri.shape = ProductShape(kind: .triangle, points: [[1050, 0], [2100, 2300], [0, 2300]])
            tri.layout = Layout(split: .rows, sections: [
                GridSection(sizeMm: 700, cells: [Cell(sizeMm: 2100)]),
                GridSection(sizeMm: 1600, cells: [Cell(sizeMm: 810), Cell(sizeMm: 480, opening: .tilt_turn, hinge: .left), Cell(sizeMm: 810)]),
            ])
            positions = [Position(mark: "ОК-1", spec: s, selection: sel), Position(mark: "ОК-2", spec: s2, selection: sel),
                         Position(mark: "ОК-3", spec: arch, selection: sel), Position(mark: "ОК-4", spec: door, selection: sel),
                         Position(mark: "ОК-5", spec: tri, selection: sel)]
            options.objectName = "Демо-объект"
            current = 0
            phase = .ready
            // Для проверки в CI: КП демо в PDF → Documents/demo-kp.pdf
            if args.contains("-pdf") {
                let imgs = Dictionary(uniqueKeysWithValues: positions.map { ($0.id, PDFExporter.Images(drawing: nil, render: nil)) })
                if let url = PDFExporter.makeOffer(positions: positions, options: options, breakdown: offer, catalog: catalog,
                                                   company: "BENKAM", images: imgs) {
                    let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("demo-kp.pdf")
                    try? FileManager.default.removeItem(at: docs)
                    try? FileManager.default.copyItem(at: url, to: docs)
                }
            }
        }
        if let i = args.firstIndex(of: "-current"), i + 1 < args.count, let n = Int(args[i + 1]), positions.indices.contains(n) {
            current = n
        }
        if let i = args.firstIndex(of: "-tab"), i + 1 < args.count {
            let map: [String: AppTab] = ["history": .history, "catalog": .catalog, "settings": .settings]
            tab = map[args[i + 1]] ?? .estimate
        }
    }
}
