import test from "node:test";
import assert from "node:assert";
import { extractJson, normalizeSpec, buildRenderPrompt, reconcile, fitSizes, parseNum, selfScore } from "../src/index.js";

test("extractJson tolerates prose and trailing commas", () => {
  const r = extractJson('Here: {"width_mm": 1300, "height_mm": "1400", "layout": {"sections": [],},}');
  assert.equal(r.width_mm, 1300);
});

test("parseNum handles comma decimals and units", () => {
  assert.equal(parseNum("1,80"), 1.8);
  assert.equal(parseNum("2 700 мм"), 2700);
  assert.equal(parseNum(null), null);
});

test("fitSizes: metres, missing values, mismatch", () => {
  assert.deepEqual(fitSizes(["0,8", "0,4"], 1200).sizes, [800, 400]);
  assert.deepEqual(fitSizes([1700, null], 2700).sizes, [1700, 1000]);
  const r = fitSizes([800, 500], 1200);
  assert.equal(r.ok, false);
  assert.equal(r.sizes.reduce((a, b) => a + b, 0), 1200);
});

test("photo 1: column split with vertical division only in the left column", () => {
  const s = normalizeSpec({
    numbers: ["1200", "2700", "1700", "1000", "800", "400"], width_mm: 1200, height_mm: 2700, product: "window",
    layout: { split: "columns", sections: [
      { size_mm: 800, cells: [{ size_mm: 1700, opening: "tilt_turn", hinge: "left" }, { size_mm: 1000, opening: "fixed" }] },
      { size_mm: 400, cells: [{ size_mm: 2700, opening: "fixed" }] },
    ] },
    system: "BKT 77", fill_mm: "32", color: "RAL 7024",
    info: [{ label: "Система", value: "BKT 77" }, { label: "Заполнение", value: "32" }],
  });
  assert.equal(s.layout.split, "columns");
  assert.deepEqual(s.layout.sections.map((x) => x.size_mm), [800, 400]);
  assert.deepEqual(s.layout.sections[0].cells.map((x) => x.size_mm), [1700, 1000]);
  assert.equal(s.layout.sections[0].cells[0].opening, "tilt_turn");
  assert.equal(s.layout.sections[0].cells[0].hinge, "left");
  assert.equal(s.layout.sections[1].cells[0].hinge, "none");
  assert.equal(s.fill_mm, 32);
  assert.equal(s.info.length, 2);
  assert.equal(s._layout_ok, true);
  assert.equal(selfScore(s), 4);
  assert.equal(s.sashes.length, 3); // старый формат для прежних версий
});

test("photo 4: door with transom (rows) — bottom opening cell becomes a door leaf", () => {
  const s = normalizeSpec({
    width_mm: 1000, height_mm: 2000, product: "door",
    layout: { split: "rows", sections: [{ size_mm: 700, cells: [{ opening: "tilt" }] }, { size_mm: null, cells: [{ opening: "turn" }] }] },
  });
  assert.deepEqual(s.layout.sections.map((x) => x.size_mm), [700, 1300]);
  assert.equal(s.layout.sections[0].cells[0].hinge, "bottom");
  assert.equal(s.layout.sections[0].cells[0].door, false);
  assert.equal(s.layout.sections[1].cells[0].door, true);
  assert.equal(s.layout.sections[1].cells[0].size_mm, 1000);
});

test("metres on the drawing (photo 2 style) are converted", () => {
  const s = normalizeSpec({ width_mm: "1,80", height_mm: "1,60", layout: { split: "columns", sections: [{ size_mm: 1.8, cells: [{}] }] } });
  assert.equal(s.width_mm, 1800);
  assert.equal(s.height_mm, 1600);
  assert.equal(s.layout.sections[0].cells[0].size_mm, 1600);
});

test("legacy sashes are converted to columns; garbage is safe", () => {
  const s = normalizeSpec({ width_mm: 1800, height_mm: 1400, sashes: [{ width_mm: 900, opening: "turn" }, { opening: "fixed" }] });
  assert.equal(s.layout.sections.length, 2);
  assert.deepEqual(s.layout.sections.map((x) => x.size_mm), [900, 900]);
  const g = normalizeSpec({ width_mm: "abc", layout: "nonsense", product: "ufo", fill_mm: 500, quantity: -3 });
  assert.equal(g.width_mm, 1300);
  assert.equal(g.product, "window");
  assert.equal(g.fill_mm, null);
  assert.equal(g.quantity, 1);
});

test("reconcile merges info and gives alternatives on disagreement", () => {
  const base = { width_mm: 1200, height_mm: 2700, layout: { split: "columns", sections: [{ size_mm: 800, cells: [{}, {}] }, { size_mm: 400, cells: [{}] }] } };
  const a = normalizeSpec({ ...base, numbers: ["1200", "2700"], confidence: 0.6, info: [{ label: "Система", value: "BKT 77" }] });
  const b = normalizeSpec({ ...base, numbers: ["1200", "2700"], confidence: 0.7, info: [{ label: "Цвет", value: "RAL 7024" }], color: "RAL 7024" });
  const r = reconcile([a, b]);
  assert.ok(r.confidence >= 0.9);
  assert.equal(r.info.length, 2);
  assert.equal(r.color, "RAL 7024");
  assert.equal(r._layout_ok, undefined);
  const c = normalizeSpec({ ...base, width_mm: 1700, numbers: ["1700"] });
  const r2 = reconcile([a, c]);
  assert.ok(r2.confidence <= 0.5);
  assert.equal(r2.alternatives.width_mm.length, 1);
});

test("render prompt describes the grid and colour", () => {
  const s = normalizeSpec({
    width_mm: 1200, height_mm: 2700, color: "RAL 7024",
    layout: { split: "columns", sections: [{ size_mm: 800, cells: [{ size_mm: 1700, opening: "tilt_turn" }, { size_mm: 1000 }] }, { size_mm: 400, cells: [{}] }] },
  });
  const p = buildRenderPrompt(s);
  assert.match(p, /graphite grey/);
  assert.match(p, /left 0\.80 m wide column: upper 1\.70 m tilt-and-turn sash and lower 1\.00 m fixed glazing/);
  assert.match(p, /right 0\.40 m wide column/);
});

import { chainFix, explicitQuantity } from "../src/index.js";

test("chain fix: misread 1200 as 7200 is corrected by 800+400", () => {
  const raw = { numbers: ["7200", "1700", "1000", "800", "400", "2700"], layout: { split: "columns", sections: [{ size_mm: 800, cells: [{ size_mm: 1700 }, { size_mm: 1000 }] }, { size_mm: 400, cells: [{}] }] } };
  assert.deepEqual(chainFix(raw, 7200, 2700), { W: 1200, H: 2700 });
  const s = normalizeSpec({ ...raw, width_mm: 7200, height_mm: 2700 });
  assert.equal(s.width_mm, 1200);
  assert.deepEqual(s.layout.sections.map((x) => x.size_mm), [800, 400]);
});

test("quantity only when written explicitly", () => {
  assert.equal(explicitQuantity({ quantity: 61, notes: "6. Схема открывания" }), 1);
  assert.equal(explicitQuantity({ quantity: 3, notes: "окно 3 шт" }), 3);
  assert.equal(explicitQuantity({ quantity: 4, info: [{ label: "Количество", value: "4" }] }), 4);
});

import { mergeOpenings, cellRects } from "../src/index.js";

test("photo 3: simpler grid wins, openings transferred by overlap", () => {
  const gemma = normalizeSpec({ numbers: ["1200", "2700", "1350", "400", "800"], width_mm: 1200, height_mm: 2700, layout: { split: "rows", sections: [
    { size_mm: 1350, cells: [{ size_mm: 400 }, { size_mm: 800, opening: "tilt" }] },
    { size_mm: 1350, cells: [{ size_mm: 400 }, { size_mm: 800, opening: "top_hung" }] }] } });
  gemma.model = "@cf/google/gemma-4-26b-a4b-it";
  const mistral = normalizeSpec({ numbers: ["1200", "2700", "1350", "400", "800"], width_mm: 1200, height_mm: 2700, layout: { split: "columns", sections: [
    { size_mm: 400, cells: [{ size_mm: 1350 }, { size_mm: 1350 }] }, { size_mm: 800, cells: [{ size_mm: 2700 }] }] } });
  mistral.model = "@cf/mistralai/mistral-small-3.1-24b-instruct";
  const r = reconcile([gemma, mistral]);
  assert.equal(r.layout.split, "columns");
  assert.deepEqual(r.layout.sections.map((x) => x.size_mm), [400, 800]);
  assert.notEqual(r.layout.sections[1].cells[0].opening, "fixed");
  assert.equal(r.layout.sections[0].cells[0].opening, "fixed");
});

test("cell rectangles", () => {
  const s = normalizeSpec({ width_mm: 1200, height_mm: 2700, layout: { split: "columns", sections: [{ size_mm: 800, cells: [{ size_mm: 1700 }, { size_mm: 1000 }] }, { size_mm: 400, cells: [{}] }] } });
  assert.deepEqual(cellRects(s).map((r) => [r.x, r.y, r.w, r.h]), [[0, 0, 800, 1700], [0, 1700, 800, 1000], [800, 0, 400, 2700]]);
});

import { coverage } from "../src/index.js";

test("photo 3 (second run): grid explaining 400/800 beats full-width rows", () => {
  const nums = ["1200", "2700", "1350", "1350", "400", "800"];
  const gemma = normalizeSpec({ numbers: nums, width_mm: 1200, height_mm: 2700, layout: { split: "rows", sections: [
    { size_mm: 1350, cells: [{ opening: "tilt_turn", hinge: "left" }] }, { size_mm: 1350, cells: [{ opening: "tilt_turn", hinge: "right" }] }] } });
  gemma.model = "@cf/google/gemma-4-26b-a4b-it";
  const mistral = normalizeSpec({ numbers: nums, width_mm: 1200, height_mm: 2700, layout: { split: "columns", sections: [
    { size_mm: 400, cells: [{ size_mm: 1350 }, { size_mm: 1350 }] }, { size_mm: 800, cells: [{ size_mm: 2700 }] }] } });
  mistral.model = "@cf/mistralai/mistral-small-3.1-24b-instruct";
  assert.ok(coverage(mistral) > coverage(gemma));
  const r = reconcile([gemma, mistral]);
  assert.equal(r.layout.split, "columns");
  assert.deepEqual(r.layout.sections.map((x) => x.size_mm), [400, 800]);
});

test("info: numbering and checkmarks are cleaned, duplicates and unconfirmed quantity dropped", () => {
  const a = normalizeSpec({ width_mm: 1800, height_mm: 1600, info: [{ label: "3. Система", value: "BKT 77, BKF 50 ✓" }, { label: "1. Высота", value: "✓" }] });
  a.model = "@cf/google/gemma-4-26b-a4b-it";
  const b = normalizeSpec({ width_mm: 1800, height_mm: 1600, info: [{ label: "Система", value: "BKT 72" }, { label: "Количество", value: "61" }, { label: "Цвет", value: "RAL 7024" }] });
  b.model = "@cf/mistralai/mistral-small-3.1-24b-instruct";
  const r = reconcile([a, b]);
  assert.deepEqual(r.info.map((x) => [x.label, x.value]), [["3. Система", "BKT 77, BKF 50"], ["1. Высота", "✓"], ["Цвет", "RAL 7024"]]);
});

test("reference render: prompt keeps the grid, size follows proportions", async () => {
  const { buildReferencePrompt, renderSize, REFERENCE_MODELS } = await import("../src/index.js");
  const p = buildReferencePrompt({ product: "window", color: "RAL 7024", width_mm: 1500, height_mm: 2300 }, "interior");
  assert.match(p, /Image 0/);
  assert.match(p, /graphite grey/);
  assert.match(p, /living room/);
  assert.deepEqual(renderSize({ width_mm: 1500, height_mm: 2300 }), { width: 640, height: 1024 });
  assert.deepEqual(renderSize({ width_mm: 3200, height_mm: 1700 }), { width: 1024, height: 576 });
  assert.equal(REFERENCE_MODELS[0], "@cf/black-forest-labs/flux-2-klein-4b");
});

test("analyze: лимит ИИ исчерпан — честная ошибка 429, а не размеры по умолчанию", async () => {
  const { default: worker } = await import("../src/index.js");
  const env = { AI: { run: async () => { throw new Error("4006: you have used up your daily free allocation of 10,000 neurons"); } } };
  const req = new Request("https://w.local/analyze", { method: "POST", body: JSON.stringify({ image: "AAAA" }) });
  const res = await worker.fetch(req, env);
  assert.equal(res.status, 429);
  const body = await res.json();
  assert.equal(body.error, "ai_quota");
  assert.match(body.message, /05:00/);
  assert.equal(body.spec, undefined);
});

test("analyze: все модели упали — ошибка 502 без выдуманного окна", async () => {
  const { default: worker } = await import("../src/index.js");
  const env = { AI: { run: async () => { throw new Error("model overloaded"); } } };
  const req = new Request("https://w.local/analyze", { method: "POST", body: JSON.stringify({ image: "AAAA" }) });
  const res = await worker.fetch(req, env);
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.equal(body.error, "ai_failed");
  assert.equal(body.spec, undefined);
});

test("render: лимит исчерпан — 429 с понятным текстом", async () => {
  const { default: worker } = await import("../src/index.js");
  const env = { AI: { run: async () => { throw new Error("4006: daily free allocation"); } } };
  const req = new Request("https://w.local/render", { method: "POST", body: JSON.stringify({ spec: { width_mm: 1000, height_mm: 2000 }, scheme: "iVBORw0KGgo=" }) });
  const res = await worker.fetch(req, env);
  assert.equal(res.status, 429);
  assert.equal((await res.json()).error, "ai_quota");
});

test("дверь 1000×2000 с фрамугой 700: «700 + 2000 = 2700» пересобирается в 700 + 1300 под написанные 2000", async () => {
  const { normalizeSpec, reconcile } = await import("../src/index.js");
  const gemma = normalizeSpec({
    numbers: ["1000", "700", "2000"], width_mm: 1000, height_mm: 2700, product: "door", confidence: 0.8,
    layout: { split: "rows", sections: [
      { size_mm: 700, cells: [{ size_mm: 1000, opening: "tilt", hinge: "bottom" }] },
      { size_mm: 2000, cells: [{ size_mm: 1000, opening: "fixed", hinge: "none" }] }] },
  });
  gemma.model = "@cf/google/gemma-4-26b-a4b-it";
  const mistral = normalizeSpec({
    numbers: ["1000", "700", "2000"], width_mm: 1000, height_mm: 2000, product: "window", confidence: 0.9,
    layout: { split: "columns", sections: [
      { size_mm: 700, cells: [{ size_mm: 1000, opening: "turn", hinge: "right" }, { size_mm: 1000, opening: "fixed", hinge: "none" }] },
      { size_mm: 300, cells: [{ size_mm: 2000, opening: "fixed", hinge: "none" }] }] },
  });
  mistral.model = "@cf/mistralai/mistral-small-3.1-24b-instruct";
  const r = reconcile([mistral, gemma]);
  assert.equal(r.width_mm, 1000);
  assert.equal(r.height_mm, 2000);
  assert.equal(r.layout.split, "rows");
  assert.deepEqual(r.layout.sections.map((x) => x.size_mm), [700, 1300]);
  assert.equal(r.layout.sections[0].cells[0].opening, "tilt");
  assert.equal(r.layout.sections[1].cells[0].opening, "fixed");
});

// ---------- 0.10: формы, двухстворчатые, части ячеек, второй проход, фото по чертежу ----------
import { normalizeShape, isComplex, chooseRefined, buildDrawingPrompt, describeLayout } from "../src/index.js";

test("фото 1: арка 1400×2600, дуга 500, часть ячейки поперёк (створка над глухой)", () => {
  const s = normalizeSpec({
    numbers: ["1400", "2600", "500", "1500", "600"], width_mm: 1400, height_mm: 2600, product: "window",
    shape: { kind: "arch", rise_mm: 500 },
    layout: { split: "rows", sections: [
      { size_mm: 500, cells: [{ size_mm: 1400, opening: "fixed" }] },
      { size_mm: 2100, cells: [{ size_mm: 700, opening: "fixed" }, { size_mm: 700, opening: "fixed", parts: [{ size_mm: 1500, opening: "tilt_turn", hinge: "right" }, { size_mm: 600, opening: "fixed" }] }] },
    ] },
  });
  assert.deepStrictEqual(s.shape, { kind: "arch", rise_mm: 500 });
  const c = s.layout.sections[1].cells[1];
  assert.strictEqual(c.opening, "fixed");
  assert.deepStrictEqual(c.parts.map((x) => [x.size_mm, x.opening, x.hinge]), [[1500, "tilt_turn", "right"], [600, "fixed", "none"]]);
  assert.deepStrictEqual(cellRects(s).map((r) => [r.x, r.y, r.w, r.h]), [[0, 0, 1400, 500], [0, 500, 700, 2100], [700, 500, 700, 1500], [700, 2000, 700, 600]]);
  assert.strictEqual(s.sashes.length, 4);
  assert.ok(isComplex({ ...s, confidence: 0.9 }));
});

test("фото 4: двухстворчатая дверь со штульпом, пассивная слева, наружу", () => {
  const s = normalizeSpec({
    numbers: ["1600", "2200"], width_mm: 1600, height_mm: 2200, product: "door", inward: false,
    layout: { split: "columns", sections: [{ size_mm: 1600, cells: [{ size_mm: 2200, opening: "turn", hinge: "left", door: true, leaves: 2, joint: "shtulp", active: "right" }] }] },
  });
  const c = s.layout.sections[0].cells[0];
  assert.deepStrictEqual([c.leaves, c.joint, c.active, c.door, c.inward], [2, "shtulp", "right", true, false]);
  // Пара только у поворотных створок
  const t = normalizeSpec({ width_mm: 1000, height_mm: 1000, layout: { split: "columns", sections: [{ size_mm: 1000, cells: [{ opening: "tilt", leaves: 2 }] }] } });
  assert.strictEqual(t.layout.sections[0].cells[0].leaves, undefined);
  const text = describeLayout(s).parts.join(" ");
  assert.match(text, /double door with two leaves/);
  assert.strictEqual(describeLayout(s).panes, 2);
});

test("формы: треугольник, трапеция, скос, многоугольник, метры", () => {
  assert.deepStrictEqual(normalizeShape({ kind: "triangle", apex_mm: 1050 }, 2100, 2300), { kind: "triangle", points: [[1050, 0], [2100, 2300], [0, 2300]] });
  assert.deepStrictEqual(normalizeShape({ kind: "trapezoid", top_mm: 2700, bottom_mm: 1500 }, 2700, 1450).points, [[0, 0], [2700, 0], [2100, 1450], [600, 1450]]);
  assert.deepStrictEqual(normalizeShape({ kind: "slope", left_mm: 1000, right_mm: 1500 }, 2000, 1500).points, [[0, 500], [2000, 0], [2000, 1500], [0, 1500]]);
  assert.strictEqual(normalizeShape({ kind: "polygon", points: [[0, 0], [1, 2]] }, 1000, 1000), null);
  assert.strictEqual(normalizeShape({ kind: "rect" }, 1000, 1000), null);
  assert.strictEqual(normalizeShape({ kind: "arch", rise_mm: 0.5 }, 1400, 2600).rise_mm, 500);
  assert.strictEqual(normalizeShape({ kind: "arch", rise_mm: 2000 }, 1400, 2600).rise_mm, 700);
});

test("второй проход: исправленная схема берётся, если объясняет больше размеров", () => {
  const written = ["1400", "2600", "500", "700", "1500", "600"];
  const base = normalizeSpec({ numbers: written, width_mm: 1400, height_mm: 2600, layout: { split: "rows", sections: [{ size_mm: 500, cells: [{ opening: "fixed" }] }, { size_mm: 2100, cells: [{ opening: "fixed" }] }] } });
  const ref = normalizeSpec({ numbers: written, width_mm: 1400, height_mm: 2600, shape: { kind: "arch", rise_mm: 500 },
    layout: { split: "rows", sections: [{ size_mm: 500, cells: [{ size_mm: 1400, opening: "fixed" }] }, { size_mm: 2100, cells: [{ size_mm: 700, opening: "fixed" }, { size_mm: 700, opening: "fixed", parts: [{ size_mm: 1500, opening: "tilt_turn" }, { size_mm: 600 }] }] }] } });
  const got = chooseRefined({ ...base, info: [{ label: "Система", value: "BKT 77" }] }, ref, written.map(Number));
  assert.strictEqual(got.refined, true);
  assert.strictEqual(got.shape.kind, "arch");
  assert.ok(got.info.some((x) => x.label === "Система"));
  // Хуже — остаётся первый
  const worse = normalizeSpec({ numbers: written, width_mm: 1400, height_mm: 2600, layout: { split: "columns", sections: [{ size_mm: 1400, cells: [{ opening: "fixed" }] }] } });
  assert.strictEqual(chooseRefined(ref, worse, written.map(Number)).refined, undefined);
  // Не лучше по проверяемым признакам — тоже остаётся первый (модель могла испортить открывания)
  assert.strictEqual(chooseRefined(ref, JSON.parse(JSON.stringify(ref)), written.map(Number)).refined, undefined);
});

test("render: фото чертежа — образец 0, схема — образец 1", async () => {
  const { default: worker } = await import("../src/index.js");
  let sent = null;
  const env = { AI: { run: async (model, input) => {
    const form = await new Response(input.multipart.body, { headers: { "content-type": input.multipart.contentType } }).formData();
    sent = { model, keys: [...form.keys()], prompt: form.get("prompt") };
    return { image: "AAAA" };
  } } };
  const spec = normalizeSpec({ width_mm: 1600, height_mm: 2200, product: "door", layout: { split: "columns", sections: [{ size_mm: 1600, cells: [{ opening: "turn", door: true, leaves: 2 }] }] } });
  const img = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");
  const res = await worker.fetch(new Request("https://x/render", { method: "POST", body: JSON.stringify({ spec, scheme: img, drawing: img, style: "studio" }) }), env);
  const out = await res.json();
  assert.strictEqual(res.status, 200);
  assert.strictEqual(out.drawing, true);
  assert.deepStrictEqual(sent.keys.filter((k) => k.startsWith("input_image")), ["input_image_0", "input_image_1"]);
  assert.match(sent.prompt, /Image 0 is a photo of a hand-drawn sketch/);
  assert.match(sent.prompt, /NOT bars/);
  assert.match(buildDrawingPrompt(spec, "facade", false), /^Image 0/);
});

test("analyze: проверка контура и линий → второй проход; берётся только лучшее", async () => {
  const { default: worker } = await import("../src/index.js");
  const calls = [];
  const nums = ["5300", "3500", "1200", "2300", "1300"];
  // Как прочитала Gemma фасад заказчика: 4 колонки вместо 5, 1300 не на месте
  const first = { numbers: nums, width_mm: 5300, height_mm: 3500, product: "facade", system: "BKF 50", confidence: 0.8,
    layout: { split: "columns", sections: [{ size_mm: 1325, cells: [{ opening: "fixed" }] },
      { size_mm: 1325, cells: [{ size_mm: 1200, opening: "fixed" }, { size_mm: 2300, opening: "tilt_turn" }] },
      { size_mm: 1325, cells: [{ size_mm: 1200, opening: "fixed" }, { size_mm: 2300, opening: "tilt_turn" }] }, { size_mm: 1325, cells: [{ opening: "fixed" }] }] } };
  const col = (sash) => ({ size_mm: 1060, cells: sash ? [{ size_mm: 1200, opening: "fixed" }, { size_mm: 1300, opening: "top_hung" }, { size_mm: 1000, opening: "fixed" }] : [{ size_mm: 1200, opening: "fixed" }, { size_mm: 2300, opening: "fixed" }] });
  const fixed = { ...first, layout: { split: "columns", sections: [col(false), col(true), col(false), col(true), col(false)] }, confidence: 0.9 };
  const probe = { outline: "rect", vertical_lines: 4, horizontal_lines: 1, panes: 12 };
  const env = { AI: { run: async (model, input) => {
    const text = input.messages[1].content[0].text;
    const kind = text.startsWith("You are checking") ? "refine" : text.startsWith("Look ONLY") ? "probe" : "read";
    calls.push(kind);
    return { response: kind === "refine" ? fixed : kind === "probe" ? probe : first };
  } } };
  const img = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");
  const res = await worker.fetch(new Request("https://x/analyze", { method: "POST", body: JSON.stringify({ image: img }) }), env);
  const out = await res.json();
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(calls.filter((c) => c === "probe").length, 2);
  assert.ok(calls.includes("refine"));
  assert.strictEqual(out.spec.refine, "applied");
  assert.deepStrictEqual(out.spec.layout.sections.map((x) => x.cells.length), [2, 3, 2, 3, 2]);
  assert.deepStrictEqual(out.spec.probe, { outline: "rect", v: 4, h: 1, panes: 12 });
});

test("layoutLines и probeMatch: шов пары створок — линия, стёкол два; фасад 5×2", async () => {
  const { layoutLines, probeMatch, agreeProbes, normalizeProbe } = await import("../src/index.js");
  const pair = postFix(normalizeSpec(photos.door4));
  assert.deepStrictEqual(layoutLines(pair), { v: 1, h: 0, panes: 2 });
  const arch = postFix(normalizeSpec(photos.arch1));
  assert.deepStrictEqual(layoutLines(arch), { v: 0, h: 1, panes: 4 });
  assert.deepStrictEqual(probeMatch(arch, { outline: "arch", v: 0, h: 1, panes: 4 }).bad, []);
  assert.deepStrictEqual(probeMatch(arch, { outline: "rect", v: null, h: null, panes: null }).bad, ["outline"]);
  assert.deepStrictEqual(agreeProbes(normalizeProbe({ outline: "trapezoid", vertical_lines: 3, horizontal_lines: 0, panes: "5" }), normalizeProbe({ outline: "polygon", vertical_lines: 2, horizontal_lines: 0, panes: 5 })),
    { outline: "nonrect", v: null, h: null, panes: null });
  assert.deepStrictEqual(agreeProbes(normalizeProbe({ outline: "rect", vertical_lines: 4, horizontal_lines: 1, panes: 12 }), normalizeProbe({ outline: "rect", vertical_lines: 3, horizontal_lines: 1, panes: 12 })),
    { outline: "rect", v: null, h: 1, panes: 12 });
  assert.strictEqual(agreeProbes(normalizeProbe({ outline: "rect" }), normalizeProbe({ outline: "arch" })), null);
  assert.strictEqual(agreeProbes(null, normalizeProbe({ outline: "rect" })), null);
});

// ---- Правила после ИИ и подсказки второму проходу (по реальным ответам моделей на чертежи заказчика) ----
import { readFileSync } from "node:fs";
import { postFix, activeSide, refineIssues, agreedNumbers, layoutWords, REFINE_PROMPT } from "../src/index.js";
const photos = JSON.parse(readFileSync(new URL("./fixtures/photos.json", import.meta.url), "utf8"));

test("postFix: две дверные створки + «актив./пассив.» → одна двухстворчатая (штульп), активная справа", () => {
  const s = postFix(normalizeSpec(photos.door4));
  assert.strictEqual(s.layout.sections.length, 1);
  const c = s.layout.sections[0].cells[0];
  assert.deepStrictEqual([s.layout.sections[0].size_mm, c.size_mm, c.leaves, c.joint, c.active, c.door, c.opening], [1600, 2200, 2, "shtulp", "right", true, "turn"]);
  assert.strictEqual(s.sashes.length, 1);
  assert.strictEqual(s.type, "entrance_door");
  // Повторно — без изменений
  assert.deepStrictEqual(postFix(s).layout, s.layout);
});

test("activeSide: голоса по фразам, «пасив.» с одной с, противоречивые пары не перевешивают", () => {
  assert.deepStrictEqual(activeSide(photos.door4), { mentioned: true, side: "right" });
  assert.deepStrictEqual(activeSide({ info: [{ label: "Левая створка", value: "активная" }], notes: "" }), { mentioned: true, side: "left" });
  assert.deepStrictEqual(activeSide({ info: [], notes: "неактивная створка" }).mentioned, true);
  assert.deepStrictEqual(activeSide({ info: [], notes: "1400 2600" }), { mentioned: false, side: null });
});

test("postFix: без надписей две створки не склеиваются; несколько пар — тоже не трогаем", () => {
  const plain = JSON.parse(JSON.stringify(photos.door4));
  plain.info = []; plain.notes = "1600 2200";
  assert.strictEqual(postFix(normalizeSpec(plain)).layout.sections.length, 2);
  const many = JSON.parse(JSON.stringify(photos.door4));
  many.width_mm = 3200;
  many.layout.sections = [...many.layout.sections, ...JSON.parse(JSON.stringify(many.layout.sections))];
  assert.strictEqual(postFix(normalizeSpec(many)).layout.sections.length, 4);
});

test("postFix: ряд со створками в одной строке (rows) склеивается в пару без потери фрамуги", () => {
  const s = postFix(normalizeSpec({
    width_mm: 1500, height_mm: 2600, product: "door", notes: "левая пассив, правая актив",
    layout: { split: "rows", sections: [{ size_mm: 500, cells: [{ size_mm: 1500, opening: "fixed" }] },
      { size_mm: 2100, cells: [{ size_mm: 750, opening: "turn", hinge: "left", door: true }, { size_mm: 750, opening: "turn", hinge: "right", door: true }] }] },
  }));
  assert.deepStrictEqual(s.layout.sections.map((x) => x.cells.length), [1, 1]);
  assert.deepStrictEqual([s.layout.sections[1].cells[0].size_mm, s.layout.sections[1].cells[0].leaves, s.layout.sections[1].cells[0].active], [1500, 2, "right"]);
});

test("postFix: сегмент арки не бывает поворотным; откидная фрамуга остаётся", () => {
  const s = postFix(normalizeSpec(photos.arch1));
  assert.strictEqual(s.layout.sections[0].cells[0].opening, "fixed");
  assert.strictEqual(s.layout.sections[1].cells[1].parts[0].opening, "tilt_turn");
  const t = JSON.parse(JSON.stringify(photos.arch1));
  t.layout.sections[0].cells[0].opening = "tilt";
  assert.strictEqual(postFix(normalizeSpec(t)).layout.sections[0].cells[0].opening, "tilt");
});

test("postFix: система BKF 50 → фасад", () => {
  assert.strictEqual(postFix(normalizeSpec(photos.facade5)).product, "facade");
  assert.strictEqual(postFix(normalizeSpec({ ...photos.facade5, system: "BKT 77", info: [], notes: "" })).product, "window");
});

test("refineIssues: неиспользованные размеры (только те, что выписали обе модели), расхождения, форма, пара", () => {
  const a = normalizeSpec(photos.facade5);
  const b = normalizeSpec({ ...photos.facade5, numbers: ["5300", "3500", "1300", "4200"],
    layout: { split: "columns", sections: [{ size_mm: 1700, cells: [{ opening: "fixed" }] }, { size_mm: 3600, cells: [{ opening: "fixed" }] }] } });
  const nums = agreedNumbers([a, b]);
  assert.deepStrictEqual(nums.sort(), [1300, 3500, 5300]);
  const issues = refineIssues(a, b, nums);
  assert.ok(issues[0].includes("1300") && !issues[0].includes("4200"), issues[0]);
  assert.ok(issues.some((x) => x.includes("disagree about the divisions")));
  const tri = normalizeSpec({ width_mm: 2100, height_mm: 2300, notes: "за сложность", layout: { split: "columns", sections: [{ cells: [{ opening: "fixed" }] }] } });
  assert.ok(refineIssues(tri, null, []).some((x) => x.includes("за сложность")));
  const arch = normalizeSpec({ width_mm: 1400, height_mm: 2600, info: [{ label: "услуга", value: "гиба" }], layout: { split: "columns", sections: [{ cells: [{ opening: "fixed" }] }] } });
  assert.ok(refineIssues(arch, null, []).some((x) => x.includes("bending")));
  assert.ok(refineIssues(normalizeSpec(photos.door4), null, []).some((x) => x.includes("leaves 2")));
});

test("REFINE_PROMPT: оба прочтения словами и проблемы", () => {
  const a = postFix(normalizeSpec(photos.arch1));
  const words = layoutWords(a);
  assert.ok(words.startsWith("1400×2600 window, arch with rise 500, rows top→bottom"), words);
  assert.ok(words.includes("700 divided across into (1500 tilt_turn hinges left + 600 fixed)"), words);
  const p = REFINE_PROMPT(a, normalizeSpec(photos.facade5), ["x problem"]);
  assert.ok(p.includes("Reading B") && p.includes("- x problem") && p.includes('"layout"'));
  assert.ok(!REFINE_PROMPT(a, null, []).includes("Reading B"));
});

test("отладка без ключа выключена: debug_models игнорируется, идёт обычное чтение", async () => {
  const { default: worker } = await import("../src/index.js");
  const seen = [];
  const reading = { numbers: ["1000", "1500"], width_mm: 1000, height_mm: 1500, product: "window", layout: { split: "columns", sections: [{ size_mm: 1000, cells: [{ opening: "fixed" }] }] }, confidence: 0.9 };
  const env = { AI: { run: async (model, input) => { seen.push(model); return { response: input.messages[1].content[0].text.startsWith("Look ONLY") ? { outline: "rect", vertical_lines: 0, horizontal_lines: 0, panes: 1 } : reading }; } } };
  const img = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");
  const body = JSON.stringify({ image: img, debug_models: ["@cf/meta/llama-4-scout-17b-16e-instruct"] });
  const out = await (await worker.fetch(new Request("https://x/analyze", { method: "POST", body }), env)).json();
  assert.ok(out.spec && !out.results);
  assert.ok(!seen.includes("@cf/meta/llama-4-scout-17b-16e-instruct"));
  const keyed = await (await worker.fetch(new Request("https://x/analyze", { method: "POST", body, headers: { "X-Debug-Key": "k" } }), { ...env, DEBUG_KEY: "k" })).json();
  assert.ok(Array.isArray(keyed.results));
  const wrong = await (await worker.fetch(new Request("https://x/analyze", { method: "POST", body, headers: { "X-Debug-Key": "x" } }), { ...env, DEBUG_KEY: "k" })).json();
  assert.ok(wrong.spec && !wrong.results);
});

test("ошибки: пользователю без внутренних деталей", async () => {
  const { default: worker } = await import("../src/index.js");
  const env = { AI: { run: async () => { throw new Error("internal: upstream 0xdeadbeef at node-17"); } } };
  const big = await worker.fetch(new Request("https://x/analyze", { method: "POST", body: JSON.stringify({}) }), env);
  assert.strictEqual(big.status, 400);
  const spec = normalizeSpec({ width_mm: 1000, height_mm: 1000, layout: { split: "columns", sections: [{ cells: [{ opening: "fixed" }] }] } });
  const res = await worker.fetch(new Request("https://x/render", { method: "POST", body: JSON.stringify({ spec }) }), env);
  const out = await res.json();
  assert.strictEqual(res.status, 502);
  assert.ok(!out.message.includes("deadbeef"), out.message);
});

// ---- Форма голосованием: прочтения + проверки контура + надписи ----
import { decideShape, withShape, shapeNumbers, normalizeProbe, shapeConflict } from "../src/index.js";
const rectRead = (W, H, extra = {}) => normalizeSpec({ width_mm: W, height_mm: H, layout: { split: "columns", sections: [{ cells: [{ opening: "fixed" }] }] }, ...extra });
const pr = (outline, sizes = {}) => normalizeProbe({ outline, vertical_lines: 0, horizontal_lines: 0, panes: 1, sizes });

test("decideShape: оба прочтения «прямоугольник», обе проверки — фигура → трапеция с прочитанными размерами", () => {
  const a = rectRead(2700, 1450), b = rectRead(2700, 1450);
  // Один конкретный голос + «какой-то многоугольник» — сомнение: решает вопрос-выбор
  assert.deepStrictEqual(shapeConflict(a, [a, b], [pr("trapezoid", { top_mm: 2700, bottom_mm: 1500 }), pr("polygon")]), ["rect", "trapezoid", "slope", "polygon", "triangle"]);
  assert.strictEqual(decideShape(a, [a, b], [pr("trapezoid", { top_mm: 2700, bottom_mm: 1500 }), pr("polygon")], [2700, 1500, 1450], ["rect", "rect"]).shape, null);
  const r = decideShape(a, [a, b], [pr("trapezoid", { top_mm: 2700, bottom_mm: 1500 }), pr("polygon")], [2700, 1500, 1450], ["trapezoid", "trapezoid"]);
  assert.strictEqual(r.shape.kind, "trapezoid");
  assert.deepStrictEqual(shapeNumbers(r.shape).sort(), [1500, 2700]);
  assert.strictEqual(r.votes, "read:rect,read:rect,probe:trapezoid,probe:polygon,choice:trapezoid,choice:trapezoid");
  // Значок открывания принят за фигуру двумя проверками («многоугольник» без точек) — остаётся прямоугольник
  assert.strictEqual(decideShape(a, [a, b], [pr("polygon"), pr("polygon")], [2700, 1450]).shape, null);
});

test("decideShape: «услуга гиба» на чертеже — арка, стрелка — верхний ряд", () => {
  const a = normalizeSpec({ width_mm: 1400, height_mm: 2600, info: [{ label: "услуга", value: "гиба" }],
    layout: { split: "rows", sections: [{ size_mm: 500, cells: [{ opening: "fixed" }] }, { size_mm: 2100, cells: [{ opening: "fixed" }] }] } });
  const r = decideShape(a, [a, rectRead(1400, 2600)], [pr("rect"), pr("rect")], [1400, 2600, 500]);
  assert.deepStrictEqual(r.shape, { kind: "arch", rise_mm: 500 });
});

test("decideShape: арка по двум проверкам без размеров — стрелка из верхнего ряда", () => {
  const a = normalizeSpec({ width_mm: 1400, height_mm: 2600,
    layout: { split: "rows", sections: [{ size_mm: 500, cells: [{ opening: "fixed" }] }, { size_mm: 2100, cells: [{ opening: "fixed" }] }] } });
  const r = decideShape(a, [a, a], [pr("arch"), pr("arch")], [1400, 2600, 500]);
  assert.deepStrictEqual(r.shape, { kind: "arch", rise_mm: 500 });
});

test("decideShape: прямоугольник остаётся прямоугольником; одна фигура против трёх прямоугольников — не верим", () => {
  const a = rectRead(1500, 1500);
  assert.strictEqual(decideShape(a, [a, a], [pr("rect"), pr("rect")], []).shape, null);
  const tri = normalizeSpec({ width_mm: 2100, height_mm: 2300, shape: { kind: "triangle", apex_mm: 1050 }, layout: { split: "columns", sections: [{ cells: [{ opening: "fixed" }] }] } });
  assert.strictEqual(decideShape(tri, [tri, rectRead(2100, 2300)], [pr("rect"), pr("rect")], []).shape, null);
  // С надписью «за сложность» — верим
  const tri2 = { ...tri, notes: "за сложность" };
  assert.strictEqual(decideShape(tri2, [tri2, rectRead(2100, 2300)], [pr("rect"), pr("rect")], []).shape.kind, "triangle");
});

test("decideShape: большинство решает вид; форма прочтения сохраняется, если вид совпал", () => {
  const tri = normalizeSpec({ width_mm: 2100, height_mm: 2300, shape: { kind: "triangle", apex_mm: 800 }, layout: { split: "columns", sections: [{ cells: [{ opening: "fixed" }] }] } });
  const r = decideShape(tri, [tri, rectRead(2100, 2300)], [pr("triangle", { apex_mm: 1050 }), pr("rect")], []);
  assert.deepStrictEqual(r.shape.points[0], [800, 0]);
  const r2 = decideShape(tri, [tri, rectRead(2100, 2300)], [pr("trapezoid", { top_mm: 900, bottom_mm: 2100 }), pr("trapezoid")], []);
  assert.strictEqual(r2.shape.kind, "trapezoid");
  // Многоугольник без точек → трапеция по выписанному размеру
  const r3 = decideShape(rectRead(2700, 1450), [rectRead(2700, 1450)], [pr("polygon"), pr("polygon")], [2700, 1500, 1450], ["polygon", "polygon"]);
  assert.strictEqual(r3.shape.kind, "trapezoid");
  assert.ok(shapeNumbers(r3.shape).includes(1500));
  assert.deepStrictEqual(withShape({ a: 1, shape: { kind: "arch" } }, null), { a: 1 });
});

test("форма «домик»: многоугольник по высоте боковин; модель сказала «треугольник», но дала боковины — тоже домик", async () => {
  const { normalizeShape, shapeText } = await import("../src/index.js");
  const house = normalizeShape({ kind: "polygon", side_mm: 1600 }, 2000, 2400);
  assert.deepStrictEqual(house, { kind: "polygon", points: [[1000, 0], [2000, 800], [2000, 2400], [0, 2400], [0, 800]] });
  assert.deepStrictEqual(normalizeShape({ kind: "triangle", side_mm: 1600, apex_mm: 900 }, 2000, 2400).points[0], [900, 0]);
  assert.strictEqual(normalizeShape({ kind: "triangle", apex_mm: 900 }, 2000, 2400).kind, "triangle");
  assert.ok(shapeText({ shape: house }).startsWith("house shape"));
  // Проверка контура дала «домик» — голос за многоугольник с точками
  const a = normalizeSpec({ width_mm: 2000, height_mm: 2400, layout: { split: "columns", sections: [{ cells: [{ opening: "fixed" }] }] } });
  const r = decideShape(a, [a], [normalizeProbe({ outline: "polygon", sizes: { side_mm: 1600 } }), normalizeProbe({ outline: "polygon", sizes: { side_mm: 1600 } })], [2000, 2400, 1600]);
  assert.strictEqual(r.shape.points.length, 5);
});

test("форма: голоса разошлись → вопрос-выбор решает; «многоугольник» без точек вид почти не решает", async () => {
  const { shapeConflict, shapeTally } = await import("../src/index.js");
  const sl = normalizeSpec({ width_mm: 1800, height_mm: 2100, shape: { kind: "slope", left_mm: 1500, right_mm: 2100 }, layout: { split: "columns", sections: [{ cells: [{ opening: "fixed" }] }] } });
  const tr = normalizeSpec({ width_mm: 1800, height_mm: 2100, shape: { kind: "trapezoid", top_mm: 1500, bottom_mm: 1800 }, layout: { split: "columns", sections: [{ cells: [{ opening: "fixed" }] }] } });
  const probes = [normalizeProbe({ outline: "polygon" }), normalizeProbe({ outline: "polygon" })];
  const kinds = shapeConflict(tr, [tr, sl], probes);
  assert.deepStrictEqual(kinds.slice(0, 2).sort(), ["slope", "trapezoid"]);
  const r = decideShape(tr, [tr, sl], probes, [1800, 2100, 1500], ["slope", "slope"]);
  assert.strictEqual(r.shape.kind, "slope");
  assert.deepStrictEqual(shapeNumbers(r.shape), [1500, 2100]);
  assert.ok(r.votes.endsWith("choice:slope,choice:slope"));
  // Явное большинство — без вопроса
  const a = rectRead(2700, 1450);
  const three = normalizeSpec({ width_mm: 2700, height_mm: 1450, shape: { kind: "trapezoid", top_mm: 2700, bottom_mm: 1500 }, layout: { split: "columns", sections: [{ cells: [{ opening: "fixed" }] }] } });
  assert.strictEqual(shapeConflict(three, [three, a], [normalizeProbe({ outline: "trapezoid", sizes: { top_mm: 2700, bottom_mm: 1500 } }), normalizeProbe({ outline: "trapezoid" })]), null);
  // Две проверки за фигуру, оба прочтения — прямоугольник: сомнение, спрашиваем вместе с «прямоугольником»
  assert.deepStrictEqual(shapeConflict(a, [a, a], [normalizeProbe({ outline: "trapezoid", sizes: { top_mm: 2700, bottom_mm: 1500 } }), normalizeProbe({ outline: "trapezoid" })]), ["rect", "trapezoid", "slope"]);
  // Прямоугольник — без вопроса
  assert.strictEqual(shapeConflict(a, [a, a], [normalizeProbe({ outline: "rect" }), normalizeProbe({ outline: "rect" })]), null);
  assert.ok(shapeTally([{ kind: "polygon", shape: null, src: "probe" }], false).polygon === 0.5);
});

test("analyze: голоса за вид разошлись → обе модели отвечают на вопрос-выбор", async () => {
  const { default: worker } = await import("../src/index.js");
  const calls = [];
  const base = { numbers: ["2400", "1600", "1200"], width_mm: 2400, height_mm: 1600, product: "window", confidence: 0.8,
    layout: { split: "columns", sections: [{ size_mm: 600, cells: [{ opening: "fixed" }] }, { size_mm: 1200, cells: [{ opening: "turn", hinge: "left" }] }, { size_mm: 600, cells: [{ opening: "fixed" }] }] } };
  const env = { AI: { run: async (model, input) => {
    const text = input.messages[1].content[0].text;
    if (text.startsWith("Look only at the OUTER")) { calls.push("choice"); assert.ok(text.includes("1) ") && text.includes("2) ")); const opts = text.split("\n").filter((l) => /^\d\)/.test(l)); return { response: { answer: opts.findIndex((l) => l.includes("trapezoid")) + 1 } }; }
    if (text.startsWith("Look ONLY")) { calls.push("probe"); return { response: { outline: "rect", vertical_lines: 2, horizontal_lines: 0, panes: 3 } }; }
    calls.push("read");
    const tri = model.includes("gemma") ? { kind: "triangle", apex_mm: 1200 } : { kind: "trapezoid", top_mm: 1200, bottom_mm: 2400 };
    return { response: { ...base, shape: tri } };
  } } };
  const img = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");
  const out = await (await worker.fetch(new Request("https://x/analyze", { method: "POST", body: JSON.stringify({ image: img }) }), env)).json();
  assert.strictEqual(calls.filter((c) => c === "choice").length, 2);
  assert.strictEqual(out.spec.shape.kind, "trapezoid");
  assert.deepStrictEqual(shapeNumbers(out.spec.shape).sort(), [1200, 2400]);
});

test("правдоподобие дверей: низкая «дверь» — окно; пара и высокая створка у пола в дверном изделии — дверные", () => {
  const low = postFix(normalizeSpec({ width_mm: 1400, height_mm: 1500, product: "door", notes: "левая пассив., правая актив.",
    layout: { split: "columns", sections: [{ size_mm: 1400, cells: [{ opening: "turn", door: true, leaves: 2, joint: "shtulp", active: "right" }] }] } }));
  assert.strictEqual(low.product, "window");
  assert.strictEqual(low.layout.sections[0].cells[0].door, false);
  const pairDoor = postFix(normalizeSpec({ width_mm: 1800, height_mm: 2200, product: "door",
    layout: { split: "columns", sections: [{ size_mm: 1800, cells: [{ opening: "turn", door: false, leaves: 2, joint: "impost", active: "right" }] }] } }));
  assert.strictEqual(pairDoor.layout.sections[0].cells[0].door, true);
  // Фрамуга над дверью не становится дверью, створка у пола — становится
  const tr = postFix(normalizeSpec({ width_mm: 1000, height_mm: 2700, product: "door",
    layout: { split: "rows", sections: [{ size_mm: 500, cells: [{ opening: "tilt" }] }, { size_mm: 2200, cells: [{ opening: "turn", hinge: "left" }] }] } }));
  assert.deepStrictEqual([tr.layout.sections[0].cells[0].door, tr.layout.sections[1].cells[0].door], [false, true]);
  // Окно с высокой створкой не превращается в дверь
  const win = postFix(normalizeSpec({ width_mm: 900, height_mm: 2100, product: "window", layout: { split: "columns", sections: [{ size_mm: 900, cells: [{ opening: "turn", hinge: "left" }] }] } }));
  assert.strictEqual(win.layout.sections[0].cells[0].door, false);
});

test("активная створка по подписи внутри (проверка): одна пара, проверки не спорят", async () => {
  const { applyActiveLeaf } = await import("../src/index.js");
  const s = normalizeSpec({ width_mm: 1500, height_mm: 2100, product: "door", layout: { split: "columns", sections: [{ size_mm: 1500, cells: [{ opening: "turn", door: true, leaves: 2, joint: "shtulp", active: "right" }] }] } });
  assert.strictEqual(applyActiveLeaf(s, [normalizeProbe({ outline: "rect", active_leaf: "left" }), normalizeProbe({ outline: "rect" })]).layout.sections[0].cells[0].active, "left");
  assert.strictEqual(applyActiveLeaf(s, [normalizeProbe({ outline: "rect", active_leaf: "left" }), normalizeProbe({ outline: "rect", active_leaf: "right" })]).layout.sections[0].cells[0].active, "right");
  assert.strictEqual(applyActiveLeaf(s, [null, null]), s);
});

test("поворотная ↔ поворотно-откидная по счёту двух проверок; двери не трогаем; неоднозначно — не трогаем", async () => {
  const { applyOpeningCounts } = await import("../src/index.js");
  const mk = (ops, door = false) => normalizeSpec({ width_mm: 700 * ops.length, height_mm: 1500, product: door ? "door" : "window",
    layout: { split: "columns", sections: ops.map((o) => ({ size_mm: 700, cells: [{ opening: o, hinge: o === "fixed" ? "none" : "left", door }] })) } });
  const pr2 = (tt, turn) => [normalizeProbe({ outline: "rect", tilt_turn_panes: tt, turn_panes: turn }), normalizeProbe({ outline: "rect", tilt_turn_panes: tt, turn_panes: turn })];
  const ops = (s) => s.layout.sections.map((x) => x.cells[0].opening);
  assert.deepStrictEqual(ops(applyOpeningCounts(mk(["turn", "fixed", "turn"]), pr2(2, 0))), ["tilt_turn", "fixed", "tilt_turn"]);
  assert.deepStrictEqual(ops(applyOpeningCounts(mk(["tilt_turn", "tilt_turn"]), pr2(0, 2))), ["turn", "turn"]);
  // Счёт не сходится однозначно — без изменений
  assert.deepStrictEqual(ops(applyOpeningCounts(mk(["turn", "turn", "turn"]), pr2(2, 1))), ["turn", "turn", "turn"]);
  // Проверки спорят — без изменений
  assert.deepStrictEqual(ops(applyOpeningCounts(mk(["turn"]), [normalizeProbe({ tilt_turn_panes: 1 }), normalizeProbe({ tilt_turn_panes: 0 })])), ["turn"]);
  // Двери не трогаем
  assert.deepStrictEqual(ops(applyOpeningCounts(mk(["turn"], true), pr2(1, 0))), ["turn"]);
});

test("скос из вопроса-выбора: «выше слева/справа», низкая сторона — выписанный размер", async () => {
  const { choiceTokens, SHAPE_CHOICE_PROMPT } = await import("../src/index.js");
  assert.deepStrictEqual(choiceTokens(["rect", "trapezoid", "slope"]), ["rect", "trapezoid", "slope_l", "slope_r"]);
  assert.ok(SHAPE_CHOICE_PROMPT(["rect", "slope"]).includes("3) sloped top, higher on the RIGHT"));
  // Как на эскизе «скос, левая выше»: прочтения — трапеция и прямоугольник, ответы — «выше слева»
  const tr = normalizeSpec({ width_mm: 2000, height_mm: 1800, shape: { kind: "trapezoid", top_mm: 1400, bottom_mm: 2000 }, layout: { split: "columns", sections: [{ size_mm: 1000, cells: [{ opening: "tilt_turn" }] }, { size_mm: 1000, cells: [{ opening: "fixed" }] }] } });
  const r = decideShape(tr, [tr, rectRead(2000, 1800)], [pr("trapezoid"), pr("rect")], [2000, 1800, 1200, 1000], ["slope_l", "slope_l"]);
  assert.strictEqual(r.shape.kind, "slope");
  assert.deepStrictEqual(shapeNumbers(r.shape), [1800, 1200]);
});

test("трапеция или скос: вопросы «верх горизонтальный?» и «бока вертикальные?»", async () => {
  const { featureKind, needsFeatureCheck } = await import("../src/index.js");
  assert.strictEqual(featureKind({ top_horizontal: false, sides_vertical: true }), "slope");
  assert.strictEqual(featureKind({ top_horizontal: "true", sides_vertical: "false" }), "trapezoid");
  assert.strictEqual(featureKind({ top_horizontal: true, sides_vertical: true }), null);
  assert.strictEqual(featureKind(null), null);
  const tr = normalizeSpec({ width_mm: 2700, height_mm: 2400, shape: { kind: "trapezoid", top_mm: 1800, bottom_mm: 2700 }, layout: { split: "columns", sections: [{ cells: [{ opening: "fixed" }] }] } });
  const sl = normalizeSpec({ width_mm: 2700, height_mm: 2400, shape: { kind: "slope", left_mm: 1800, right_mm: 2400 }, layout: { split: "columns", sections: [{ cells: [{ opening: "fixed" }] }] } });
  assert.strictEqual(needsFeatureCheck(tr, [tr, sl], [pr("polygon"), pr("rect")], ["trapezoid", "slope_r"]), true);
  // Два ответа «скос» решают в его пользу
  const r = decideShape(tr, [tr, sl], [pr("polygon"), pr("rect")], [2700, 2400, 1800], ["trapezoid", "slope_r", "slope", "slope"]);
  assert.strictEqual(r.shape.kind, "slope");
  assert.strictEqual(needsFeatureCheck(tr, [tr, tr], [pr("trapezoid"), pr("rect")], []), false);
});
