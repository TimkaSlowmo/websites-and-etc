import Foundation

// MARK: - Перечисления (терпимы к неизвестным значениям от ИИ и старым данным)

enum Product: String, Codable, CaseIterable, Identifiable {
    case window, door, balcony_block, facade, partition

    var id: String { rawValue }
    var title: String {
        switch self {
        case .window: return "Окно"
        case .door: return "Дверь"
        case .balcony_block: return "Балконный блок"
        case .facade: return "Витраж / фасад"
        case .partition: return "Перегородка"
        }
    }

    init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = Product(rawValue: raw) ?? .window
    }
}

enum Opening: String, Codable, CaseIterable, Identifiable {
    case fixed, turn, tilt, tilt_turn, top_hung, slide

    var id: String { rawValue }
    var title: String {
        switch self {
        case .fixed: return "Глухая"
        case .turn: return "Поворотная"
        case .tilt: return "Откидная"
        case .tilt_turn: return "Поворотно-откидная"
        case .top_hung: return "Верхнеподвесная"
        case .slide: return "Раздвижная"
        }
    }
    /// Возможные стороны петель для этого открывания.
    var hinges: [Hinge] {
        switch self {
        case .turn, .tilt_turn: return [.left, .right]
        case .tilt: return [.bottom]
        case .top_hung: return [.top]
        case .fixed, .slide: return [.none]
        }
    }
    /// Можно сделать двухстворчатой (створки на боковых петлях).
    var canPair: Bool { self == .turn || self == .tilt_turn }

    init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = Opening(rawValue: raw) ?? .fixed
    }
}

enum Hinge: String, Codable, CaseIterable, Identifiable {
    case left, right, top, bottom, none

    var id: String { rawValue }
    var title: String {
        switch self {
        case .left: return "Петли слева"
        case .right: return "Петли справа"
        case .top: return "Петли сверху"
        case .bottom: return "Петли снизу"
        case .none: return "—"
        }
    }

    init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = Hinge(rawValue: raw) ?? .none
    }
}

enum Split: String, Codable, CaseIterable, Identifiable {
    case columns, rows
    var id: String { rawValue }
    var title: String { self == .columns ? "Колонки" : "Ряды" }
    var sectionName: String { self == .columns ? "Колонка" : "Ряд" }

    init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = Split(rawValue: raw) ?? .columns
    }
}

/// Двухстворчатая ячейка: створки сходятся на штульпе (без импоста) или разделены импостом.
enum Joint: String, Codable, CaseIterable, Identifiable {
    case shtulp, impost
    var id: String { rawValue }
    var title: String { self == .shtulp ? "Со штульпом" : "С импостом" }

    init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = Joint(rawValue: raw) ?? .shtulp
    }
}

/// Какая створка пары активная (с ручкой); вторая — пассивная.
enum LeafSide: String, Codable, CaseIterable, Identifiable {
    case left, right
    var id: String { rawValue }
    var title: String { self == .left ? "Левая" : "Правая" }

    init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = LeafSide(rawValue: raw) ?? .right
    }
}

/// Ось деления: x — части слева направо (размер = ширина), y — сверху вниз (размер = высота).
enum Axis { case x, y
    var other: Axis { self == .x ? .y : .x }
}

// MARK: - Форма изделия

enum ShapeKind: String, Codable, CaseIterable, Identifiable {
    case rect, arch, triangle, trapezoid, slope, polygon
    var id: String { rawValue }
    var title: String {
        switch self {
        case .rect: return "Прямоугольник"
        case .arch: return "Арка"
        case .triangle: return "Треугольник"
        case .trapezoid: return "Трапеция"
        case .slope: return "Скос"
        case .polygon: return "Многоугольник"
        }
    }

    init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = ShapeKind(rawValue: raw) ?? .rect
    }
}

/// Контур изделия в габарите ширина × высота. Арка — дуга по всей ширине высотой riseMm;
/// остальные фигуры — точки (мм от левого верхнего угла, x вправо, y вниз).
struct ProductShape: Codable, Hashable {
    var kind: ShapeKind = .rect
    var riseMm: Int = 0
    var points: [[Int]] = []

    enum CodingKeys: String, CodingKey { case kind, riseMm, points }

    init(kind: ShapeKind = .rect, riseMm: Int = 0, points: [[Int]] = []) {
        self.kind = kind; self.riseMm = riseMm; self.points = points
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        kind = (try? c.decode(ShapeKind.self, forKey: .kind)) ?? .rect
        riseMm = (try? c.decode(Int.self, forKey: .riseMm)) ?? Int((try? c.decode(Double.self, forKey: .riseMm)) ?? 0)
        if let p = try? c.decode([[Int]].self, forKey: .points) { points = p }
        else if let p = try? c.decode([[Double]].self, forKey: .points) { points = p.map { $0.map { Int($0.rounded()) } } }
    }

    var isRect: Bool { kind == .rect }

    /// Стандартный контур фигуры по габариту (для выбора формы в редакторе).
    static func preset(_ kind: ShapeKind, width W: Int, height H: Int) -> ProductShape {
        switch kind {
        case .rect: return ProductShape()
        case .arch: return ProductShape(kind: .arch, riseMm: min(W / 2, H / 3))
        case .triangle: return ProductShape(kind: .triangle, points: [[W / 2, 0], [W, H], [0, H]])
        case .trapezoid:
            let top = W * 3 / 5
            return ProductShape(kind: .trapezoid, points: [[(W - top) / 2, 0], [(W + top) / 2, 0], [W, H], [0, H]])
        case .slope: return ProductShape(kind: .slope, points: [[0, H / 3], [W, 0], [W, H], [0, H]])
        case .polygon: return ProductShape(kind: .polygon, points: [[W / 4, 0], [W * 3 / 4, 0], [W, H / 3], [W, H], [0, H], [0, H / 3]])
        }
    }

    /// Точки пропорционально новому габариту.
    func scaled(from w0: Int, _ h0: Int, to w1: Int, _ h1: Int) -> ProductShape {
        guard w0 > 0, h0 > 0 else { return self }
        var s = self
        s.points = points.map { p in
            [Int((Double(p.first ?? 0) * Double(w1) / Double(w0)).rounded()), Int((Double(p.count > 1 ? p[1] : 0) * Double(h1) / Double(h0)).rounded())]
        }
        return s
    }

    // Параметры фигур для редактора
    /// Треугольник: вершина от левого края.
    var apexMm: Int { points.min { ($0.count > 1 ? $0[1] : 0) < ($1.count > 1 ? $1[1] : 0) }?.first ?? 0 }
    /// Трапеция: ширина верхнего и нижнего основания.
    func trapezoidWidths(height H: Int) -> (top: Int, bottom: Int) {
        let top = points.filter { $0.count > 1 && $0[1] == 0 }.map { $0[0] }
        let bottom = points.filter { $0.count > 1 && $0[1] == H }.map { $0[0] }
        return ((top.max() ?? 0) - (top.min() ?? 0), (bottom.max() ?? 0) - (bottom.min() ?? 0))
    }
    /// Скос: высота левой и правой стороны.
    func slopeHeights(width W: Int, height H: Int) -> (left: Int, right: Int) {
        let l = points.filter { $0.first == 0 }.compactMap { $0.count > 1 ? $0[1] : nil }.min() ?? 0
        let r = points.filter { $0.first == W }.compactMap { $0.count > 1 ? $0[1] : nil }.min() ?? 0
        return (H - l, H - r)
    }
    static func trapezoid(width W: Int, height H: Int, top: Int, bottom: Int) -> ProductShape {
        let t = min(max(top, 0), W), b = min(max(bottom, 0), W)
        return ProductShape(kind: .trapezoid, points: [[(W - t) / 2, 0], [(W + t) / 2, 0], [(W + b) / 2, H], [(W - b) / 2, H]])
    }
    static func slope(width W: Int, height H: Int, left: Int, right: Int) -> ProductShape {
        let l = min(max(left, 0), H), r = min(max(right, 0), H)
        return ProductShape(kind: .slope, points: [[0, H - l], [W, H - r], [W, H], [0, H]])
    }
    static func triangle(width W: Int, height H: Int, apex: Int) -> ProductShape {
        ProductShape(kind: .triangle, points: [[min(max(apex, 0), W), 0], [W, H], [0, H]])
    }
}

// MARK: - Сетка изделия

/// Ячейка. В колонке size = высота (сверху вниз), в ряду size = ширина (слева направо).
/// parts — деление ячейки поперёк (части по другой оси), у частей снова могут быть части.
struct Cell: Codable, Identifiable, Hashable {
    var id = UUID()
    var sizeMm: Int
    var opening: Opening = .fixed
    var hinge: Hinge = .none
    var inward: Bool = true
    var door: Bool = false
    /// 2 — двухстворчатая (две створки в одном проёме)
    var leaves: Int = 1
    var joint: Joint = .shtulp
    var active: LeafSide = .right
    var parts: [Cell] = []

    enum CodingKeys: String, CodingKey { case sizeMm, opening, hinge, inward, door, leaves, joint, active, parts }

    init(sizeMm: Int, opening: Opening = .fixed, hinge: Hinge = .none, inward: Bool = true, door: Bool = false,
         leaves: Int = 1, joint: Joint = .shtulp, active: LeafSide = .right, parts: [Cell] = []) {
        self.sizeMm = sizeMm; self.opening = opening; self.hinge = hinge; self.inward = inward; self.door = door
        self.leaves = leaves; self.joint = joint; self.active = active; self.parts = parts
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        sizeMm = (try? c.decode(Int.self, forKey: .sizeMm)) ?? Int((try? c.decode(Double.self, forKey: .sizeMm)) ?? 0)
        opening = (try? c.decode(Opening.self, forKey: .opening)) ?? .fixed
        hinge = (try? c.decode(Hinge.self, forKey: .hinge)) ?? .none
        inward = (try? c.decode(Bool.self, forKey: .inward)) ?? true
        door = (try? c.decode(Bool.self, forKey: .door)) ?? false
        leaves = (try? c.decode(Int.self, forKey: .leaves)) ?? 1
        joint = (try? c.decode(Joint.self, forKey: .joint)) ?? .shtulp
        active = (try? c.decode(LeafSide.self, forKey: .active)) ?? .right
        parts = (try? c.decode([Cell].self, forKey: .parts)) ?? []
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(sizeMm, forKey: .sizeMm)
        try c.encode(opening, forKey: .opening)
        try c.encode(hinge, forKey: .hinge)
        try c.encode(inward, forKey: .inward)
        try c.encode(door, forKey: .door)
        if isPair {
            try c.encode(leaves, forKey: .leaves)
            try c.encode(joint, forKey: .joint)
            try c.encode(active, forKey: .active)
        }
        if !parts.isEmpty { try c.encode(parts, forKey: .parts) }
    }

    /// Двухстворчатая (две створки на боковых петлях).
    var isPair: Bool { leaves == 2 && opening.canPair }
    var isSplit: Bool { !parts.isEmpty }

    /// Приводит петли, признак двери и пару створок в соответствие с открыванием.
    mutating func normalize() {
        if !opening.hinges.contains(hinge) { hinge = opening.hinges.first ?? .none }
        if opening == .fixed { door = false }
        if leaves != 2 || !opening.canPair { leaves = 1 }
        for i in parts.indices { parts[i].normalize() }
    }
}

/// Секция сетки: колонка (size = ширина) или ряд (size = высота).
struct GridSection: Codable, Identifiable, Hashable {
    var id = UUID()
    var sizeMm: Int
    var cells: [Cell]

    enum CodingKeys: String, CodingKey { case sizeMm, cells }

    init(sizeMm: Int, cells: [Cell]) { self.sizeMm = sizeMm; self.cells = cells }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        sizeMm = (try? c.decode(Int.self, forKey: .sizeMm)) ?? Int((try? c.decode(Double.self, forKey: .sizeMm)) ?? 0)
        cells = (try? c.decode([Cell].self, forKey: .cells)) ?? []
    }
}

struct Layout: Codable, Hashable {
    var split: Split = .columns
    var sections: [GridSection]

    static func single(width: Int, height: Int, opening: Opening = .tilt_turn) -> Layout {
        var cell = Cell(sizeMm: height, opening: opening)
        cell.normalize()
        return Layout(split: .columns, sections: [GridSection(sizeMm: width, cells: [cell])])
    }
}

/// Прямоугольник конечной ячейки в мм от левого верхнего угла. path: [секция, ячейка, часть, …].
struct CellRect: Identifiable {
    var path: [Int]
    var x: Double, y: Double, w: Double, h: Double
    var cell: Cell
    var id: String { path.map(String.init).joined(separator: "-") }
    var section: Int { path.first ?? 0 }
    var index: Int { path.count > 1 ? path[1] : 0 }
    /// «1.2» или «1.2.1» — номер для подписей.
    var label: String { path.map { String($0 + 1) }.joined(separator: ".") }
}

struct InfoItem: Codable, Hashable, Identifiable {
    var label: String
    var value: String
    var id: String { label + "|" + value }
}

/// Другие значения, которые увидела вторая модель ИИ.
struct Alternatives: Codable, Equatable, Hashable {
    var widthMm: [Int]? = nil
    var heightMm: [Int]? = nil
}

// MARK: - Изделие

struct WindowSpec: Codable, Equatable, Hashable {
    var widthMm: Int = 1300
    var heightMm: Int = 1400
    var product: Product = .window
    var quantity: Int = 1
    var layout: Layout = .single(width: 1300, height: 1400)
    var shape = ProductShape()
    var system: String = ""
    var fillMm: Int? = nil
    var glass: String = ""
    var color: String = ""
    var colorInside: String = ""
    var inward: Bool = true
    var info: [InfoItem] = []
    var notes: String = ""
    var confidence: Double = 1
    var alternatives: Alternatives? = nil

    enum CodingKeys: String, CodingKey {
        case widthMm, heightMm, product, quantity, layout, shape, system, fillMm, glass, color, colorInside, inward, info, notes, confidence, alternatives
        case sashes, type // старый формат
    }

    init() {}

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func int(_ k: CodingKeys) -> Int? {
            if let v = try? c.decode(Int.self, forKey: k) { return v }
            if let v = try? c.decode(Double.self, forKey: k) { return Int(v.rounded()) }
            return nil
        }
        widthMm = int(.widthMm) ?? 1300
        heightMm = int(.heightMm) ?? 1400
        quantity = max(1, int(.quantity) ?? 1)
        if let p = try? c.decode(Product.self, forKey: .product) {
            product = p
        } else {
            let t = (try? c.decode(String.self, forKey: .type)) ?? ""
            product = ["balcony_door", "entrance_door", "interior_door"].contains(t) ? .door : (t == "balcony_block" ? .balcony_block : .window)
        }
        shape = (try? c.decode(ProductShape.self, forKey: .shape)) ?? ProductShape()
        system = (try? c.decode(String.self, forKey: .system)) ?? ""
        fillMm = int(.fillMm)
        glass = (try? c.decode(String.self, forKey: .glass)) ?? ""
        color = (try? c.decode(String.self, forKey: .color)) ?? ""
        colorInside = (try? c.decode(String.self, forKey: .colorInside)) ?? ""
        inward = (try? c.decode(Bool.self, forKey: .inward)) ?? true
        info = (try? c.decode([InfoItem].self, forKey: .info)) ?? []
        notes = (try? c.decode(String.self, forKey: .notes)) ?? ""
        confidence = (try? c.decode(Double.self, forKey: .confidence)) ?? 1
        alternatives = try? c.decode(Alternatives.self, forKey: .alternatives)

        if let l = try? c.decode(Layout.self, forKey: .layout), !l.sections.isEmpty {
            layout = l
        } else {
            // Старый формат: створки слева направо.
            struct OldSash: Decodable { var widthMm: Int?; var opening: Opening? }
            let old = (try? c.decode([OldSash].self, forKey: .sashes)) ?? []
            if old.isEmpty {
                layout = .single(width: widthMm, height: heightMm)
            } else {
                let each = widthMm / old.count
                layout = Layout(split: .columns, sections: old.map { s in
                    var cell = Cell(sizeMm: heightMm, opening: s.opening ?? .fixed)
                    cell.normalize()
                    return GridSection(sizeMm: s.widthMm ?? each, cells: [cell])
                })
            }
        }
        fitLayout()
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(widthMm, forKey: .widthMm)
        try c.encode(heightMm, forKey: .heightMm)
        try c.encode(product, forKey: .product)
        try c.encode(quantity, forKey: .quantity)
        try c.encode(layout, forKey: .layout)
        if !shape.isRect { try c.encode(shape, forKey: .shape) }
        try c.encode(system, forKey: .system)
        try c.encodeIfPresent(fillMm, forKey: .fillMm)
        try c.encode(glass, forKey: .glass)
        try c.encode(color, forKey: .color)
        try c.encode(colorInside, forKey: .colorInside)
        try c.encode(inward, forKey: .inward)
        try c.encode(info, forKey: .info)
        try c.encode(notes, forKey: .notes)
        try c.encode(confidence, forKey: .confidence)
        try c.encodeIfPresent(alternatives, forKey: .alternatives)
    }

    /// Площадь по контуру (у арки, треугольника и т. п. — меньше габарита).
    var areaM2: Double {
        if let P = Outline.polygon(self) { return Outline.area(P) / 1_000_000 }
        return Double(widthMm) * Double(heightMm) / 1_000_000
    }

    /// Ось секций: колонки — слева направо.
    var rootAxis: Axis { layout.split == .columns ? .x : .y }
    /// Ось деления на глубине пути (1 — секции, 2 — ячейки, 3 — части ячейки…).
    func axis(depth: Int) -> Axis { depth % 2 == 1 ? rootAxis : rootAxis.other }

    /// Размер секций вдоль главной оси и размер ячеек поперёк.
    var mainTotal: Int { layout.split == .columns ? widthMm : heightMm }
    var crossTotal: Int { layout.split == .columns ? heightMm : widthMm }

    /// Конечные ячейки (без частей) с координатами, обход как в расчёте.
    var cellRects: [CellRect] {
        var out: [CellRect] = []
        func walk(_ cells: [Cell], _ axis: Axis, _ x: Double, _ y: Double, _ w: Double, _ h: Double, _ path: [Int]) {
            var pos = axis == .x ? x : y
            for (i, c) in cells.enumerated() {
                let s = Double(c.sizeMm)
                let (cx, cy, cw, ch) = axis == .x ? (pos, y, s, h) : (x, pos, w, s)
                if c.isSplit { walk(c.parts, axis.other, cx, cy, cw, ch, path + [i]) }
                else { out.append(CellRect(path: path + [i], x: cx, y: cy, w: cw, h: ch, cell: c)) }
                pos += s
            }
        }
        var a = 0.0
        let W = Double(widthMm), H = Double(heightMm)
        for (si, s) in layout.sections.enumerated() {
            let sz = Double(s.sizeMm)
            if layout.split == .columns { walk(s.cells, .y, a, 0, sz, H, [si]) }
            else { walk(s.cells, .x, 0, a, W, sz, [si]) }
            a += sz
        }
        return out
    }

    /// Сумма секций и ячеек (и частей) совпадает с размерами?
    var layoutMismatch: String? {
        let main = layout.sections.reduce(0) { $0 + $1.sizeMm }
        if main != mainTotal {
            return "Сумма \(layout.split == .columns ? "колонок" : "рядов") \(main) мм, а \(layout.split == .columns ? "ширина" : "высота") \(mainTotal) мм"
        }
        func check(_ cells: [Cell], _ total: Int, _ other: Int, _ name: String) -> String? {
            let sum = cells.reduce(0) { $0 + $1.sizeMm }
            if sum != total { return "\(name): сумма частей \(sum) мм, а должно быть \(total) мм" }
            for (i, c) in cells.enumerated() where c.isSplit {
                if let m = check(c.parts, other, c.sizeMm, "\(name).\(i + 1)") { return m }
            }
            return nil
        }
        for (i, s) in layout.sections.enumerated() {
            if let m = check(s.cells, crossTotal, s.sizeMm, "\(layout.split.sectionName) \(i + 1)") { return m }
        }
        return nil
    }

    /// Подгоняет размеры секций, ячеек и частей под общие размеры (пропорционально, остаток — в последнюю).
    mutating func fitLayout() {
        if layout.sections.isEmpty { layout = .single(width: widthMm, height: heightMm) }
        func fitCells(_ cells: [Cell], _ total: Int, _ other: Int) -> [Cell] {
            let cells = cells.isEmpty ? [Cell(sizeMm: total)] : cells
            let sizes = Self.fit(cells.map(\.sizeMm), to: total)
            return cells.enumerated().map { j, c in
                var c = c
                c.sizeMm = sizes[j]
                if c.isSplit { c.parts = fitCells(c.parts, other, c.sizeMm) }
                c.normalize()
                return c
            }
        }
        layout.sections = Self.fit(layout.sections.map(\.sizeMm), to: mainTotal).enumerated().map { i, v in
            var s = layout.sections[i]
            s.sizeMm = v
            s.cells = fitCells(s.cells, crossTotal, v)
            return s
        }
        if !shape.isRect && shape.kind != .arch {
            shape.points = shape.points.map { [min(max($0.first ?? 0, 0), widthMm), min(max($0.count > 1 ? $0[1] : 0, 0), heightMm)] }
        }
    }

    static func fit(_ values: [Int], to total: Int) -> [Int] {
        guard !values.isEmpty else { return [] }
        let sum = values.reduce(0, +)
        var out: [Int]
        if sum <= 0 {
            out = values.map { _ in total / values.count }
        } else if sum == total {
            return values
        } else {
            out = values.map { max(1, Int((Double($0) * Double(total) / Double(sum)).rounded())) }
        }
        out[out.count - 1] += total - out.reduce(0, +)
        return out
    }

    var openingCount: Int { cellRects.filter { $0.cell.opening != .fixed }.reduce(0) { $0 + ($1.cell.isPair ? 2 : 1) } }

    /// Направление двери изделия: по первой дверной створке, иначе по изделию.
    var doorInward: Bool {
        cellRects.first { $0.cell.door && $0.cell.opening != .fixed }?.cell.inward ?? inward
    }

    // MARK: Ячейка по пути [секция, ячейка, часть, …]

    func cell(at path: [Int]) -> Cell? {
        guard path.count >= 2, layout.sections.indices.contains(path[0]) else { return nil }
        var cells = layout.sections[path[0]].cells
        var c: Cell?
        for (k, i) in path.dropFirst().enumerated() {
            guard cells.indices.contains(i) else { return nil }
            c = cells[i]
            if k < path.count - 2 { cells = cells[i].parts }
        }
        return c
    }

    /// Соседние части того же уровня (для размеров и «объединить»).
    func siblings(of path: [Int]) -> [Cell] {
        guard path.count >= 2 else { return [] }
        if path.count == 2 { return layout.sections.indices.contains(path[0]) ? layout.sections[path[0]].cells : [] }
        return cell(at: Array(path.dropLast()))?.parts ?? []
    }

    /// Размер родителя вдоль оси частей (сумма соседних частей).
    func extent(of path: [Int]) -> Int { siblings(of: path).reduce(0) { $0 + $1.sizeMm } }

    /// Изменить список ячеек, в котором лежит ячейка пути (последний индекс — её номер).
    mutating func modifySiblings(of path: [Int], _ f: (inout [Cell], Int) -> Void) {
        guard path.count >= 2, layout.sections.indices.contains(path[0]) else { return }
        func go(_ cells: inout [Cell], _ rest: ArraySlice<Int>) {
            guard let i = rest.first, cells.indices.contains(i) else { return }
            if rest.count == 1 { f(&cells, i) } else { go(&cells[i].parts, rest.dropFirst()) }
        }
        go(&layout.sections[path[0]].cells, path.dropFirst())
    }
}

extension JSONDecoder {
    static let snake: JSONDecoder = {
        let d = JSONDecoder()
        d.keyDecodingStrategy = .convertFromSnakeCase
        return d
    }()
}

extension JSONEncoder {
    static let snake: JSONEncoder = {
        let e = JSONEncoder()
        e.keyEncodingStrategy = .convertToSnakeCase
        e.outputFormatting = [.sortedKeys]
        return e
    }()
}
