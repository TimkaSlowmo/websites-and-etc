import Foundation

/// Точка многоугольника: мм от левого верхнего угла (y вниз); arc — ребро от предыдущей точки к этой — дуга.
struct PolyPoint: Hashable {
    var x: Double
    var y: Double
    var arc: Bool = false
}

/// Деталь по ребру контура: длина, гнутая (дуга), вертикальная.
struct EdgePiece {
    var length: Double
    var arc: Bool
    var vertical: Bool
}

/// Контур изделия и многоугольники для расчёта — та же арифметика, что в tools/pricing_ref.py
/// (одинаковый порядок действий, чтобы суммы совпадали до тенге на iOS, Android и в эталоне).
enum Outline {
    static let arcSegments = 32

    static func area(_ P: [PolyPoint]) -> Double {
        var s = 0.0
        let n = P.count
        for i in 0..<n {
            let a = P[(i - 1 + n) % n], b = P[i]
            s += a.x * b.y - b.x * a.y
        }
        return s / 2
    }

    static func segLen(_ a: PolyPoint, _ b: PolyPoint) -> Double {
        ((b.x - a.x) * (b.x - a.x) + (b.y - a.y) * (b.y - a.y)).squareRoot()
    }

    /// Часть многоугольника, где расстояние до прямой a→b внутрь ≥ d (Сазерленд — Ходжмен). cf — признак дуги нового ребра.
    static func clipHalf(_ P: [PolyPoint], _ a: PolyPoint, _ b: PolyPoint, _ d: Double, _ cf: Bool) -> [PolyPoint] {
        let ex = b.x - a.x, ey = b.y - a.y
        let L = (ex * ex + ey * ey).squareRoot()
        if L == 0 { return P }
        func dist(_ p: PolyPoint) -> Double { (ex * (p.y - a.y) - ey * (p.x - a.x)) / L - d }
        var out: [PolyPoint] = []
        let n = P.count
        for i in 0..<n {
            let s = P[(i - 1 + n) % n], e = P[i]
            let ds = dist(s), de = dist(e)
            if de >= 0 {
                if ds < 0 {
                    let t = ds / (ds - de)
                    out.append(PolyPoint(x: s.x + t * (e.x - s.x), y: s.y + t * (e.y - s.y), arc: cf))
                }
                out.append(e)
            } else if ds >= 0 {
                let t = ds / (ds - de)
                out.append(PolyPoint(x: s.x + t * (e.x - s.x), y: s.y + t * (e.y - s.y), arc: e.arc))
            }
        }
        var res: [PolyPoint] = []
        for p in out {
            if let l = res.last, abs(p.x - l.x) < 1e-6, abs(p.y - l.y) < 1e-6 { continue }
            res.append(p)
        }
        if res.count > 1, abs(res[0].x - res[res.count - 1].x) < 1e-6, abs(res[0].y - res[res.count - 1].y) < 1e-6 {
            let last = res.removeLast()
            res[0].arc = last.arc
        }
        return res.count >= 3 ? res : []
    }

    /// P ∩ C (C — выпуклый).
    static func clip(_ P: [PolyPoint], by C: [PolyPoint]) -> [PolyPoint] {
        var out = P
        let n = C.count
        for i in 0..<n {
            if out.isEmpty { return [] }
            out = clipHalf(out, C[(i - 1 + n) % n], C[i], 0, C[i].arc)
        }
        return out
    }

    /// Выпуклый контур, сдвинутый внутрь на d мм (d < 0 — наружу).
    static func inset(_ C: [PolyPoint], _ d: Double) -> [PolyPoint] {
        guard let minX = C.map(\.x).min(), let maxX = C.map(\.x).max(),
              let minY = C.map(\.y).min(), let maxY = C.map(\.y).max() else { return [] }
        let m = abs(d) + 1000
        var out = [PolyPoint(x: minX - m, y: minY - m), PolyPoint(x: maxX + m, y: minY - m),
                   PolyPoint(x: maxX + m, y: maxY + m), PolyPoint(x: minX - m, y: maxY + m)]
        let n = C.count
        for i in 0..<n {
            if out.isEmpty { return [] }
            out = clipHalf(out, C[(i - 1 + n) % n], C[i], d, C[i].arc)
        }
        return out
    }

    /// Длина части отрезка p0→p1 внутри выпуклого C.
    static func clipSegment(_ p0: PolyPoint, _ p1: PolyPoint, _ C: [PolyPoint]) -> Double {
        var t0 = 0.0, t1 = 1.0
        let n = C.count
        for i in 0..<n {
            let a = C[(i - 1 + n) % n], b = C[i]
            let ex = b.x - a.x, ey = b.y - a.y
            let L = (ex * ex + ey * ey).squareRoot()
            if L == 0 { continue }
            let d0 = (ex * (p0.y - a.y) - ey * (p0.x - a.x)) / L
            let d1 = (ex * (p1.y - a.y) - ey * (p1.x - a.x)) / L
            if d0 < 0 && d1 < 0 { return 0 }
            if d0 < 0 { t0 = max(t0, d0 / (d0 - d1)) }
            else if d1 < 0 { t1 = min(t1, d0 / (d0 - d1)) }
            if t1 <= t0 { return 0 }
        }
        return (t1 - t0) * segLen(p0, p1)
    }

    /// Детали по рёбрам: подряд идущие рёбра дуги — одна гнутая деталь. skipBottom = H — без низа (у двери порог).
    static func pieces(_ P: [PolyPoint], skipBottom: Double? = nil) -> [EdgePiece] {
        let n = P.count
        guard n >= 3 else { return [] }
        var start = 0
        for i in 0..<n where !(P[i].arc && P[(i - 1 + n) % n].arc) { start = i; break }
        var out: [EdgePiece] = []
        var cur: EdgePiece? = nil
        for k in 0..<n {
            let i = (start + k) % n
            let a = P[(i - 1 + n) % n], b = P[i]
            let L = segLen(a, b)
            let f = b.arc
            if let sb = skipBottom, !f, a.y >= sb - 0.5, b.y >= sb - 0.5 {
                if let c = cur { out.append(c) }
                cur = nil
                continue
            }
            if f, let c = cur, c.arc {
                cur = EdgePiece(length: c.length + L, arc: true, vertical: false)
                continue
            }
            if let c = cur { out.append(c) }
            cur = EdgePiece(length: L, arc: f, vertical: abs(b.y - a.y) > abs(b.x - a.x))
        }
        if let c = cur { out.append(c) }
        return out.filter { $0.length >= 1 }
    }

    /// Выпуклая оболочка целых точек (монотонная цепочка), обход с положительной площадью.
    static func convexHull(_ pts: [[Int]]) -> [PolyPoint] {
        struct P2: Hashable, Comparable {
            var x: Int, y: Int
            static func < (a: P2, b: P2) -> Bool { (a.x, a.y) < (b.x, b.y) }
        }
        let ps = Array(Set(pts.compactMap { $0.count >= 2 ? P2(x: $0[0], y: $0[1]) : nil })).sorted()
        guard ps.count >= 3 else { return [] }
        func cross(_ o: P2, _ a: P2, _ b: P2) -> Int { (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x) }
        var lower: [P2] = [], upper: [P2] = []
        for p in ps {
            while lower.count >= 2 && cross(lower[lower.count - 2], lower[lower.count - 1], p) <= 0 { lower.removeLast() }
            lower.append(p)
        }
        for p in ps.reversed() {
            while upper.count >= 2 && cross(upper[upper.count - 2], upper[upper.count - 1], p) <= 0 { upper.removeLast() }
            upper.append(p)
        }
        let hull = Array(lower.dropLast()) + Array(upper.dropLast())
        guard hull.count >= 3 else { return [] }
        var P = hull.map { PolyPoint(x: Double($0.x), y: Double($0.y)) }
        if area(P) < 0 { P.reverse() }
        return P
    }

    /// Контур изделия или nil (прямоугольник). Точки дуги — рациональная параметризация (только + − × ÷).
    static func polygon(_ spec: WindowSpec) -> [PolyPoint]? {
        let W = spec.widthMm, H = spec.heightMm
        switch spec.shape.kind {
        case .rect:
            return nil
        case .arch:
            var h = Double(min(max(spec.shape.riseMm, 0), H))
            h = min(h, Double(W) / 2)
            if h < 1 { return nil }
            let Wd = Double(W)
            let R = (Wd * Wd / 4 + h * h) / (2 * h)
            let T = (Wd / 2) / (2 * R - h)
            var P = [PolyPoint(x: 0, y: Double(H)), PolyPoint(x: 0, y: h)]
            for k in 1..<arcSegments {
                let t = -T + 2 * T * Double(k) / Double(arcSegments)
                let q = 1 + t * t
                P.append(PolyPoint(x: Wd / 2 + R * (2 * t / q), y: R - R * ((1 - t * t) / q), arc: true))
            }
            P.append(PolyPoint(x: Wd, y: h, arc: true))
            P.append(PolyPoint(x: Wd, y: Double(H)))
            return P
        default:
            let pts = spec.shape.points.compactMap { p -> [Int]? in
                guard p.count >= 2 else { return nil }
                return [min(max(p[0], 0), W), min(max(p[1], 0), H)]
            }
            let P = convexHull(pts)
            return P.isEmpty ? nil : P
        }
    }

    /// Точка внутри выпуклого контура (для подписей на схеме).
    static func contains(_ P: [PolyPoint], x: Double, y: Double) -> Bool {
        let n = P.count
        for i in 0..<n {
            let a = P[(i - 1 + n) % n], b = P[i]
            if (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x) < 0 { return false }
        }
        return true
    }

    /// Длина дуги арки по раме, мм (для услуги гиба).
    static func arcLength(_ spec: WindowSpec) -> Double {
        guard spec.shape.kind == .arch, let P = polygon(spec) else { return 0 }
        return pieces(P).filter(\.arc).reduce(0) { $0 + $1.length }
    }

    /// Вид контура для расчёта (арка с нулевой дугой — прямоугольник).
    static func kind(_ spec: WindowSpec) -> ShapeKind { polygon(spec) == nil ? .rect : spec.shape.kind }
}
