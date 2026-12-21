// Cloudflare Worker: ИИ-бэкенд приложения «Проём».
// POST /analyze  {image: base64 jpeg}  -> {spec}
// POST /render   {spec, scheme?, drawing?, style?} -> {image: base64 jpeg|png}
//   drawing — фото чертежа (JPEG до 512 px): главный образец — форма, створки, двери как нарисовано;
//   scheme — PNG чистой схемы (до 512 px): точная геометрия сетки и створок
// Без токена: защита — лимит запросов с IP и ограничение размера изображения.
// Отладочные поля (debug_models, debug_model) работают только с заголовком X-Debug-Key = секрет DEBUG_KEY (wrangler secret put DEBUG_KEY).

// Первые две работают параллельно: Gemma 4 лучше читает надписи и символы, Mistral — сетку и размеры.
export const VISION_MODELS = [
  "@cf/google/gemma-4-26b-a4b-it",
  "@cf/mistralai/mistral-small-3.1-24b-instruct",
  "@cf/meta/llama-4-scout-17b-16e-instruct",
  "@cf/google/gemma-3-12b-it",
];
const LEGACY_VISION_MODEL = "@cf/meta/llama-3.2-11b-vision-instruct";
const IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";
// Модели с картинкой-образцом. klein 4B ≈ 110 нейронов за фото, klein 9B ≈ 1 400 (в 13 раз дороже),
// flux-2-dev ≈ 3 000+ — на бесплатном лимите 10 000 нейронов/день не используется.
export const REFERENCE_MODELS = [
  "@cf/black-forest-labs/flux-2-klein-4b",
  "@cf/black-forest-labs/flux-2-klein-9b",
];

// Бесплатный дневной лимит Workers AI (ошибка 4006). Сбрасывается в 00:00 UTC = 05:00 по Алматы.
export const QUOTA_MESSAGE =
  "Дневной лимит ИИ исчерпан (бесплатный тариф Cloudflare: 10 000 нейронов в сутки). " +
  "Лимит обновится в 05:00 по Алматы. Пока можно ввести размеры вручную.";
export const isQuotaError = (e) => /\b4006\b|daily free allocation|neurons/i.test(String((e && e.message) || e || ""));

class AIError extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export const PRODUCTS = ["window", "door", "balcony_block", "facade", "partition"];
export const OPENINGS = ["fixed", "turn", "tilt", "tilt_turn", "top_hung", "slide"];
export const HINGES = ["left", "right", "top", "bottom", "none"];
export const SHAPES = ["rect", "arch", "triangle", "trapezoid", "slope", "polygon"];
export const JOINTS = ["shtulp", "impost"];

const CORS = {};
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...CORS } });

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    if (env.LIMITER) {
      const ip = request.headers.get("CF-Connecting-IP") || "anon";
      const { success } = await env.LIMITER.limit({ key: ip });
      if (!success) return json({ error: "rate_limited", message: "Слишком много запросов, подождите минуту" }, 429);
    }
    const path = new URL(request.url).pathname;
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "bad_json" }, 400);
    }
    try {
      // Отладка (несколько моделей подряд, дорогая модель фото) — только с ключом: иначе это способ быстро сжечь дневной лимит ИИ
      const debug = !!env.DEBUG_KEY && request.headers.get("X-Debug-Key") === env.DEBUG_KEY;
      if (path === "/analyze" && debug && Array.isArray(body.debug_models)) return json(await analyzeDebug(env, body.image, body.debug_models, body.debug_schema !== false, body.debug_extra));
      if (path === "/analyze") return json({ spec: await analyze(env, body.image) });
      if (path === "/render") return json(await render(env, body.spec, body.scheme, body.style, debug ? body.debug_model : null, body.drawing));
      return json({ error: "not_found" }, 404);
    } catch (e) {
      if (e instanceof AIError) return json({ error: e.code, message: e.message }, e.status);
      if (isQuotaError(e)) return json({ error: "ai_quota", message: QUOTA_MESSAGE }, 429);
      // Подробности — только в лог сервера; пользователю — понятный текст без внутренних деталей
      const msg = String(e && e.message ? e.message : e);
      console.log("request failed:", path, msg);
      if (/required|too large/.test(msg)) return json({ error: "bad_request", message: "Фото слишком большое или не передано. Попробуйте снять ещё раз." }, 400);
      return json({ error: "ai_failed", message: "ИИ-сервер не ответил. Попробуйте ещё раз через минуту или введите размеры вручную." }, 502);
    }
  },
};

// ---------- /analyze ----------

export const ANALYZE_PROMPT = `You are an estimator at an aluminium window and door factory. The photo shows a hand-drawn sketch of ONE product (window, door, balcony block, facade / stained-glass, partition) with dimensions in millimetres (sometimes centimetres or metres, e.g. "1,80" = 1.80 m), and often extra notes next to the drawing: profile system ("BKT 77", "BKF 50"), filling / glass unit thickness ("Заполнение 32"), colour ("RAL 7024"), opening scheme, quantity, checklists. The product may be NOT rectangular (arch, triangle, trapezoid, sloped top, other polygon) and may contain many divisions, double doors and double windows — read it slowly and completely.

Return ONLY a JSON object, no markdown:
{
 "observations": string — FIRST describe in words what you see: the outline (rectangle or arch / triangle / trapezoid / sloped / other), every line that crosses the whole frame, every shorter line and which part it divides, every dimension and which edge it belongs to, every opening symbol (where its lines meet), every pair of leaves ("актив."/"пассив."), and every note next to the drawing,
 "numbers": [string]  — then copy every number written on the sheet exactly as written, digit by digit,
 "width_mm": number   — overall width (of the bounding box),
 "height_mm": number  — overall height (of the bounding box, to the top of the arch / apex),
 "product": one of ${JSON.stringify(PRODUCTS)},
 "shape": {
   "kind": one of ${JSON.stringify(SHAPES)} — "rect" for an ordinary rectangle,
   "rise_mm": arch only — height of the curved top part (from where the straight sides end to the top of the curve),
   "apex_mm": triangle only — distance of the top apex from the left edge,
   "top_mm", "bottom_mm": trapezoid only — width of the top edge and of the bottom edge (both horizontal),
   "left_mm", "right_mm": slope only — height of the left side and of the right side (the top edge is slanted),
   "side_mm": "house" polygon only (vertical sides, then two slanted edges up to a pointed top) — height of the vertical sides; give it with "apex_mm" instead of points,
   "points": other polygons — corners [[x, y], …] clockwise from the top-left, in mm from the top-left corner of the bounding box (x to the right, y down)
 },
 "layout": {
   "split": "columns" if the frame is first divided by vertical lines running the FULL height into sections left→right; "rows" if first divided by horizontal lines running the FULL width into sections top→bottom,
   "sections": [ {
      "size_mm": section width (columns) or height (rows),
      "cells": [ {
         "size_mm": cell height (columns: cells top→bottom) or width (rows: cells left→right),
         "opening": one of ${JSON.stringify(OPENINGS)},
         "hinge": one of ${JSON.stringify(HINGES)},
         "door": true if this cell is a door leaf,
         "inward": false if this cell opens outward ("наружу", dashed opening lines), else true,
         "leaves": 2 if TWO leaves (sashes) open side by side in this one cell — double door / French window; else 1,
         "joint": two leaves only — "shtulp" if they meet without a fixed bar (a narrow double line between them), "impost" if a fixed bar separates them,
         "active": two leaves only — "left" or "right": the leaf with the handle ("актив."); the other one is passive ("пассив."); these labels are often written INSIDE the leaves,
         "parts": [ cells ] — ONLY if this cell itself is divided by a short line that runs ACROSS it (perpendicular to the cells), e.g. in "rows" the right part of a row split into an upper sash and a lower fixed panel; parts sizes run along the other direction and add up to the cell's extent; otherwise omit
      } ]
   } ]
 },
 "system": profile system exactly as written (e.g. "BKT 77"), "" if not written,
 "fill_mm": filling / glass unit thickness in mm as a number, or null,
 "glass": glass formula if written (e.g. "4-10-4-10-4"), else "",
 "color": outside colour as written (e.g. "RAL 7024"), else "",
 "color_inside": inside colour if a different one is written, else "",
 "inward": false only if it says the sashes open outward ("наружу"), else true,
 "quantity": number of identical products (default 1),
 "info": [ {"label": string, "value": string} ] — EVERY piece of additional information written next to the drawing, in Russian, e.g. {"label":"Система","value":"BKT 77"}, {"label":"Заполнение","value":"32 мм"}, {"label":"Цвет","value":"RAL 7024"}, {"label":"Схема открывания","value":"поворотно-откидная, петли слева"},
 "notes": ALL text written on the sheet, copied verbatim in the original language,
 "confidence": number 0..1
}

How to read the layout:
- The sheet may also show parts of OTHER sketches cut off at the edges of the photo. Read only the main, complete product (with its own dimensions); ignore cut-off fragments and their numbers.
- A dimension written next to a LEFT or RIGHT edge is a HEIGHT; a dimension written above or below a horizontal edge is a WIDTH. If a vertical dimension spans only part of the height (e.g. "700" next to a transom), it is a ROW height — never a column width. The dimension along the whole edge is the overall size: do not add part sizes to it.
- Two parallel lines drawn close together along an edge show the profile thickness or a dimension line — they are not a separate section.
- Lines that cross the whole frame define the sections. A line that divides only ONE section (e.g. a short horizontal line inside the left column that does not continue into the right column) splits that section into cells. Example: 1200 wide, 2700 high, left column 800 split into 1700 (top) + 1000 (bottom), right column 400 not split → split "columns", sections [ {800, cells [1700, 1000]}, {400, cells [2700]} ].
- Example: door 1000×2000 with a 700 transom on top → split "rows", sections [ {700, cells [1000]}, {1300, cells [1000 door]} ].
- Example (cell divided across = parts): arched window 1200 wide, 2400 high, arch rise 400; a straight transom at the bottom of the arch; below it a vertical line splits the width 600 + 600; the right part has a tilt-and-turn sash 1300 high over a fixed panel 700 → shape {"kind":"arch","rise_mm":400}, split "rows", sections [ {400, cells [ {1200 fixed} ]}, {2000, cells [ {600 fixed}, {600, parts [ {1300 tilt_turn}, {700 fixed} ]} ]} ].
- Example (double door): door 1500×2100, two leaves, left "пассив.", right "актив.", narrow double line between them → split "columns", sections [ {1500, cells [ {2100, opening "turn", door true, leaves 2, joint "shtulp", active "right"} ]} ]. Do NOT make two columns for the two leaves of one double door or French window.
- Example (triangle): triangle 1800 wide, 2000 high, horizontal line 1400 above the bottom, a narrow sash in the middle below it with no size written → shape {"kind":"triangle","apex_mm":900}, split "rows", sections [ {600, cells [1800 fixed]}, {1400, cells [700 fixed, 400 tilt_turn, 700 fixed]} ]. Sizes that are not written are estimated from the proportions of the drawing. Parts of the grid outside the outline are simply cut off.
- Example (facade grid): 4 vertical lines run the full height, crossing a horizontal band line near the top → split "columns" with 5 sections; in every column the cells top→bottom are the band and the pane below it; a column with an opening sash under the band has cells [band, sash, fixed panel below the sash].
- Dimension chains are written along the edges; section sizes must add up to the width (columns) or height (rows), cell sizes must add up to the other dimension, part sizes must add up to their cell. Use EVERY written dimension: each one is a section, a cell, a part, an arch rise or an overall size.
- Diagonal lines inside a pane are NEVER divisions — they are always opening symbols, even when drawn roughly or overlapping.
- An opening symbol belongs to the pane whose two CORNERS the lines start from. Its apex lies on the opposite edge of that same pane — when that edge is a mullion, the apex touches the mullion, but the symbol still belongs to the pane with the corners, not to the neighbouring pane.
- Opening symbols: two lines from the corners of a pane meeting at a point (apex). The apex points to the HANDLE side, the hinges are on the opposite side. Apex at the left or right edge → "turn", hinge on the other side. Apex at the top edge → "tilt", hinge "bottom". Apex at the bottom edge → "top_hung", hinge "top". A side apex AND a top apex in one pane → "tilt_turn", hinge = the side hinge: count the lines in every pane — 2 lines meeting at one point → turn / tilt / top_hung, 4 lines (two meeting at a side, two from the bottom corners meeting at the top) → tilt_turn. No lines → "fixed", hinge "none". Arrows → "slide". Small rectangles on the frame are hinges and handles.
- A cell that reaches the floor in a door product and opens is a door leaf ("door": true).
- Notes like "услуга гиба", "за сложность", product codes (F0004, V0007…) — put them into "info".
- Checklists like "1. Высота ✓ 2. Ширина ✓ 3. Система BKT 77 ..." — put every item with its value into "info".
- Handwritten digits: 1 vs 7, 3 vs 8, 5 vs 6, 0 vs 6 — check carefully. If a value is not visible, make the most reasonable guess and lower "confidence". Output JSON only.`;

/** Второй проход для сложных изделий: модель видит фото, два независимых прочтения и найденные проблемы и исправляет схему. */
export const REFINE_PROMPT = (draft, other, issues) => `You are checking the layout that was extracted from this hand-drawn window/door sketch.
Reading A: ${layoutWords(draft)}.
${other ? `Reading B (made independently, it may be right where A is wrong): ${layoutWords(other)}.\n` : ""}${issues && issues.length ? "Problems found in reading A:\n" + issues.map((x) => "- " + x).join("\n") + "\n" : ""}
Compare with the photo VERY carefully, element by element, and write what you checked into "observations":
1) the outline (rectangle, arch with its rise, triangle, trapezoid, slope, polygon) and the overall width and height;
2) count the lines that cross the whole frame, then every shorter line and which part it divides (cells, and "parts" when a cell is divided across);
3) every written dimension — each must appear as a section, cell or part size, an arch rise or an overall size; sizes must add up;
4) every opening symbol (the apex points to the handle side, hinges on the opposite side), door leaves, double leaves (leaves 2, joint, active / passive).
Return the COMPLETE corrected JSON in exactly the same format as reading A (all fields), JSON only, no markdown. If reading A is correct, return it unchanged.

Reading A JSON:
${JSON.stringify(draft)}`;

const LEAF_CELL_PROPS = {
  size_mm: { type: ["number", "null"] },
  opening: { type: "string", enum: OPENINGS },
  hinge: { type: "string", enum: HINGES },
  door: { type: "boolean" },
  inward: { type: "boolean" },
  leaves: { type: "integer" },
  joint: { type: "string", enum: JOINTS },
  active: { type: "string", enum: ["left", "right"] },
};

const CELL_SCHEMA = {
  type: "object",
  properties: {
    ...LEAF_CELL_PROPS,
    parts: { type: "array", items: { type: "object", properties: LEAF_CELL_PROPS, required: ["opening"] } },
  },
  required: ["opening"],
};

const SHAPE_SCHEMA = {
  type: "object",
  properties: {
    kind: { type: "string", enum: SHAPES },
    rise_mm: { type: ["number", "null"] },
    apex_mm: { type: ["number", "null"] },
    top_mm: { type: ["number", "null"] },
    bottom_mm: { type: ["number", "null"] },
    left_mm: { type: ["number", "null"] },
    right_mm: { type: ["number", "null"] },
    side_mm: { type: ["number", "null"] },
    points: { type: "array", items: { type: "array", items: { type: "number" } } },
  },
  required: ["kind"],
};

export const SPEC_SCHEMA = {
  type: "object",
  properties: {
    observations: { type: "string" },
    numbers: { type: "array", items: { type: "string" } },
    width_mm: { type: "number" },
    height_mm: { type: "number" },
    product: { type: "string", enum: PRODUCTS },
    shape: SHAPE_SCHEMA,
    layout: {
      type: "object",
      properties: {
        split: { type: "string", enum: ["columns", "rows"] },
        sections: {
          type: "array",
          items: {
            type: "object",
            properties: { size_mm: { type: ["number", "null"] }, cells: { type: "array", items: CELL_SCHEMA } },
            required: ["cells"],
          },
        },
      },
      required: ["split", "sections"],
    },
    system: { type: "string" },
    fill_mm: { type: ["number", "null"] },
    glass: { type: "string" },
    color: { type: "string" },
    color_inside: { type: "string" },
    inward: { type: "boolean" },
    quantity: { type: "number" },
    info: {
      type: "array",
      items: { type: "object", properties: { label: { type: "string" }, value: { type: "string" } }, required: ["label", "value"] },
    },
    notes: { type: "string" },
    confidence: { type: "number" },
  },
  required: ["observations", "numbers", "width_mm", "height_mm", "product", "layout"],
};

/** Короткий вопрос только про контур и линии — дешёвый (≈20–50 нейронов), идёт параллельно с основным чтением. */
export const PROBE_PROMPT = `Look ONLY at the outer outline and the straight lines of the main drawing on this sheet. Ignore all text, numbers, dimension lines and arrows, opening symbols (diagonal lines inside panes) and cut-off parts of other sketches at the edges of the photo. The outline is the OUTER FRAME line: a rectangular frame with a triangle of diagonal lines drawn inside a pane is still "rect"; a photo taken at a slight angle does not make a rectangle a trapezoid.
Return JSON only:
{"outline": one of ${JSON.stringify(SHAPES)} — "rect" only if the outline is a plain rectangle with four right angles,
 "vertical_lines": how many vertical lines INSIDE the frame run all the way from the top edge to the bottom edge (do not count the outer frame, do not count shorter lines),
 "horizontal_lines": how many horizontal lines INSIDE the frame run all the way from the left edge to the right edge (do not count the outer frame, do not count shorter lines),
 "panes": how many separate glass areas (closed areas between lines) there are in total,
 "tilt_turn_panes": how many panes have a tilt-and-turn symbol (4 lines: two meeting at a side AND two from the bottom corners meeting at the top),
 "turn_panes": how many panes have only a side-hung symbol (2 lines meeting at the left or right edge),
 "active_leaf": "left" or "right" — ONLY if two leaves next to each other are labelled "актив." and "пассив." (or "акт." / "пас.", "активная" / "пассивная"): the side of the leaf labelled "актив."; otherwise null,
 "sizes": the outline sizes in mm taken from the dimensions written on the drawing (null if not written or not applicable):
   "rise_mm" — arch: height of the curved top part (from the line where the curve starts up to its highest point),
   "apex_mm" — triangle: distance from the left end of the bottom edge to the point right under the apex,
   "top_mm", "bottom_mm" — trapezoid: length of the top edge and of the bottom edge,
   "left_mm", "right_mm" — sloped top: height of the left side and of the right side,
   "side_mm" — "house" shape only (it has VERTICAL side walls under the pointed top): height of those walls; a triangle has no walls, so null}
Outline kinds: "arch" = rounded (curved) top; "triangle" = exactly three corners, NO vertical sides; "trapezoid" = top and bottom edges are horizontal but of different length, the sides are slanted; "slope" = vertical sides of different height and a slanted straight top; "polygon" = any other shape with straight edges: a "house" (rectangle with a pointed gable top — five corners), cut corners, more corners.`;
const PROBE_SCHEMA = {
  type: "object",
  properties: {
    outline: { type: "string", enum: SHAPES },
    vertical_lines: { type: "integer" },
    horizontal_lines: { type: "integer" },
    panes: { type: "integer" },
    active_leaf: { type: ["string", "null"], enum: ["left", "right", null] },
    tilt_turn_panes: { type: "integer" },
    turn_panes: { type: "integer" },
    sizes: {
      type: "object",
      properties: Object.fromEntries(["rise_mm", "apex_mm", "top_mm", "bottom_mm", "left_mm", "right_mm", "side_mm"].map((k) => [k, { type: ["number", "null"] }])),
    },
  },
  required: ["outline", "vertical_lines", "horizontal_lines", "panes"],
};

const responseText = (res) =>
  typeof res === "string"
    ? res
    : (res && (res.response ?? res.result?.response ?? res.description ?? res.choices?.[0]?.message?.content)) || "";

// Настройки моделей: Gemma 4 по умолчанию долго рассуждает — ограничиваем.
const MODEL_EXTRA = {
  "@cf/google/gemma-4-26b-a4b-it": { reasoning_effort: "low", chat_template_kwargs: { enable_thinking: false } },
};

async function tryModel(env, model, dataUri, withSchema, extra, prompt) {
  const input = {
    messages: [
      { role: "system", content: "You read window/door shop drawings and reply with JSON only." },
      {
        role: "user",
        content: [
          { type: "text", text: prompt || ANALYZE_PROMPT },
          { type: "image_url", image_url: { url: dataUri } },
        ],
      },
    ],
    max_tokens: 4000,
    temperature: 0.1,
  };
  if (withSchema) input.response_format = { type: "json_schema", json_schema: SPEC_SCHEMA };
  Object.assign(input, MODEL_EXTRA[model] || {}, extra || {});
  const res = await env.AI.run(model, input);
  const out = res && typeof res.response === "object" && res.response !== null ? res.response : responseText(res);
  return extractJson(out);
}

async function runProbe(env, model, dataUri) {
  const ask = async (withSchema) => {
    const input = {
      messages: [
        { role: "system", content: "You look at window/door sketches and reply with JSON only." },
        { role: "user", content: [{ type: "text", text: PROBE_PROMPT }, { type: "image_url", image_url: { url: dataUri } }] },
      ],
      max_tokens: 400,
      temperature: 0.1,
    };
    if (withSchema) input.response_format = { type: "json_schema", json_schema: PROBE_SCHEMA };
    Object.assign(input, MODEL_EXTRA[model] || {});
    const res = await env.AI.run(model, input);
    return extractJson(res && typeof res.response === "object" && res.response !== null ? res.response : responseText(res));
  };
  try {
    return normalizeProbe(await ask(true));
  } catch (e) {
    if (isQuotaError(e)) throw e;
    return normalizeProbe(await ask(false));
  }
}

export function normalizeProbe(p) {
  if (!p || typeof p !== "object") return null;
  const int = (v) => {
    const n = Math.round(Number(v));
    return v !== null && v !== "" && Number.isFinite(n) && n >= 0 && n <= 20 ? n : null;
  };
  const o = String(p.outline || "").toLowerCase();
  const sizes = {};
  const raw = p.sizes && typeof p.sizes === "object" ? p.sizes : p;
  for (const k of ["rise_mm", "apex_mm", "top_mm", "bottom_mm", "left_mm", "right_mm", "side_mm"]) {
    const n = parseNum(raw[k]);
    if (n !== null && Number.isFinite(n) && n > 0) sizes[k] = n;
  }
  const act = String(p.active_leaf || "").toLowerCase();
  return { outline: SHAPES.includes(o) ? o : null, v: int(p.vertical_lines), h: int(p.horizontal_lines), panes: int(p.panes), sizes, active: act === "left" || act === "right" ? act : null, tt: int(p.tilt_turn_panes), turn: int(p.turn_panes) };
}

const SHAPE_ORDER = ["arch", "triangle", "trapezoid", "slope", "polygon"];

const KIND_TEXT = {
  rect: "rectangle — four right angles",
  arch: "arch — a rounded (curved) top",
  triangle: "triangle — exactly three corners: two slanted sides go from the top point all the way down to the two bottom corners; NO vertical side walls, NO flat top",
  trapezoid: "trapezoid — the TOP edge is HORIZONTAL (flat) and longer or shorter than the bottom; the left and right sides are slanted",
  slope_l: "sloped top, higher on the LEFT — the left and right sides are VERTICAL, the left side is taller; the top is ONE straight line going down from the left to the right (not horizontal)",
  slope_r: "sloped top, higher on the RIGHT — the left and right sides are VERTICAL, the right side is taller; the top is ONE straight line going up from the left to the right (not horizontal)",
  polygon: "house — two vertical walls of the SAME height and a roof of TWO slanted lines meeting at a peak (five corners); or another polygon with cut corners",
};
// Варианты, которые модели путают между собой: спрашиваем вместе
const CONFUSED = { trapezoid: ["slope"], slope: ["trapezoid", "polygon"], polygon: ["slope", "triangle"], triangle: ["polygon"] };
const choiceKind = (t) => (t && t.startsWith("slope") ? "slope" : t);

/** Короткий вопрос-выбор, когда голоса за вид фигуры разошлись: сравнивать модели умеют лучше, чем описывать. */
/** «Скос» в вопросе — двумя вариантами: выше слева / выше справа (так модель заодно скажет, где высокая сторона). */
export const choiceTokens = (kinds) => kinds.flatMap((k) => (k === "slope" ? ["slope_l", "slope_r"] : [k]));

export const SHAPE_CHOICE_PROMPT = (kinds) => `Look only at the OUTER OUTLINE of the main window/door drawing on this sheet (ignore dimension lines, text and the lines inside the frame). Which description fits the outline best?
${choiceTokens(kinds).map((k, i) => `${i + 1}) ${KIND_TEXT[k]}`).join("\n")}
Answer with JSON only: {"answer": <number of the description>}`;

async function runShapeChoice(env, model, dataUri, kinds) {
  const input = {
    messages: [
      { role: "system", content: "You look at window/door sketches and reply with JSON only." },
      { role: "user", content: [{ type: "text", text: SHAPE_CHOICE_PROMPT(kinds) }, { type: "image_url", image_url: { url: dataUri } }] },
    ],
    max_tokens: 60,
    temperature: 0,
  };
  Object.assign(input, MODEL_EXTRA[model] || {});
  const res = await env.AI.run(model, input);
  const raw = res && typeof res.response === "object" && res.response !== null ? res.response : responseText(res);
  let n = null;
  try { n = parseNum(extractJson(raw).answer); } catch { const m = String(raw).match(/\d/); n = m ? Number(m[0]) : null; }
  const tokens = choiceTokens(kinds);
  return n >= 1 && n <= tokens.length ? tokens[n - 1] : null;
}

/** Трапеция или скос: два вопроса «да/нет» про верх и бока — проще, чем выбор из описаний. */
export const SHAPE_FEATURE_PROMPT = `Look only at the OUTER OUTLINE of the main window/door drawing on this sheet (ignore dimension lines, text and the lines inside the frame). Answer two questions about the outline:
"top_horizontal": is the TOP edge horizontal — flat and parallel to the bottom edge? (true / false)
"sides_vertical": are BOTH the left edge and the right edge vertical? (true / false)
Answer with JSON only: {"top_horizontal": true or false, "sides_vertical": true or false}`;

/** Ответ на вопрос про верх и бока → вид фигуры (или null, если ответ ни на что не похож). */
export function featureKind(a) {
  if (!a || typeof a !== "object") return null;
  const yes = (v) => v === true || /^(true|yes|да)$/i.test(String(v));
  const no = (v) => v === false || /^(false|no|нет)$/i.test(String(v));
  if (no(a.top_horizontal) && yes(a.sides_vertical)) return "slope";
  if (yes(a.top_horizontal) && no(a.sides_vertical)) return "trapezoid";
  return null;
}

async function runShapeFeatures(env, model, dataUri) {
  const input = {
    messages: [
      { role: "system", content: "You look at window/door sketches and reply with JSON only." },
      { role: "user", content: [{ type: "text", text: SHAPE_FEATURE_PROMPT }, { type: "image_url", image_url: { url: dataUri } }] },
    ],
    max_tokens: 60,
    temperature: 0,
  };
  Object.assign(input, MODEL_EXTRA[model] || {});
  const res = await env.AI.run(model, input);
  return featureKind(extractJson(res && typeof res.response === "object" && res.response !== null ? res.response : responseText(res)));
}

/** Нужен ли вопрос «трапеция или скос»: оба вида в голосах и разница невелика. */
export function needsFeatureCheck(best, specs, probes, choices) {
  const { shaped, archCue } = shapeVotes(best, specs, probes, choices);
  const t = shapeTally(shaped, archCue);
  return (t.trapezoid || 0) > 0 && (t.slope || 0) > 0 && Math.abs(t.trapezoid - t.slope) < 2.5;
}

/** Голоса за вид фигуры: многоугольник без точек — лишь «какая-то фигура», вид он почти не решает. */
export function shapeTally(shaped, archCue) {
  const tally = {};
  for (const v of shaped) {
    // Полное прочтение внимательнее короткой проверки; ответ на вопрос-выбор — сильнее всего
    const w = v.src === "choice" ? 1.5 : v.kind === "polygon" && !(v.shape && v.shape.kind === "polygon") ? 0.5 : v.src === "read" ? 1.25 : 1;
    tally[v.kind] = (tally[v.kind] || 0) + w;
  }
  if (archCue) tally.arch = (tally.arch || 0) + 2;
  return tally;
}

/** Виды фигуры, между которыми надо выбрать (голоса разошлись), или null. */
export function shapeConflict(best, specs, probes) {
  const { shaped, archCue, score } = shapeVotes(best, specs, probes);
  if (score < 1) return null;
  const tally = shapeTally(shaped, archCue);
  const kinds = Object.keys(tally).filter((k) => k !== "rect").sort((a, b) => tally[b] - tally[a] || SHAPE_ORDER.indexOf(a) - SHAPE_ORDER.indexOf(b));
  if (!kinds.length) return null;
  // Сомнение «фигура или прямоугольник» — спрашиваем с прямоугольником (но не при надписи «гиб» — это арка)
  const withConfused = (ks) => [...new Set(ks.flatMap((k) => [k, ...(CONFUSED[k] || [])]))].slice(0, 4);
  if (score < 2.5 && !archCue) return ["rect", ...withConfused(kinds.slice(0, 2))];
  if (kinds.length < 2 || tally[kinds[0]] - tally[kinds[1]] >= 1) return null;
  return withConfused(kinds.slice(0, 2));
}

/** Форму с одного прочтения переносим на общие размеры итоговой схемы. */
export function scaleShape(sh, w0, h0, W, H) {
  if (!sh) return null;
  if (sh.kind === "arch") return { kind: "arch", rise_mm: Math.min(sh.rise_mm, Math.floor(W / 2), H) };
  if (!w0 || !h0 || (w0 === W && h0 === H)) return sh;
  return { ...sh, points: sh.points.map(([x, y]) => [Math.round((x * W) / w0), Math.round((y * H) / h0)]) };
}

/** Размеры формы, которые обычно выписаны на чертеже: стрелка арки, верх/низ трапеции, высоты скоса. */
export function shapeNumbers(sh) {
  if (!sh) return [];
  if (sh.kind === "arch") return [sh.rise_mm];
  const pts = sh.points || [];
  const ys = pts.map((q) => q[1]);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  const span = (y) => { const xs = pts.filter((q) => q[1] === y).map((q) => q[0]); return xs.length >= 2 ? Math.max(...xs) - Math.min(...xs) : null; };
  if (sh.kind === "trapezoid") return [span(minY), span(maxY)].filter((n) => n);
  if (sh.kind === "slope") return [maxY - pts[0][1], maxY - pts[1][1]];
  if (sh.kind === "triangle") return [pts[0][0]];
  return [];
}

/**
 * Форма изделия — отдельным голосованием: два прочтения чертежа, две короткие проверки контура и надписи
 * («услуга гиба», «за сложность», углы в градусах). Модели чаще не замечают фигуру, чем выдумывают её,
 * поэтому фигура ставится уже при двух голосах из четырёх (или одном голосе + надписи).
 */
function shapeVotes(best, specs, probes, choices) {
  const W = best.width_mm, H = best.height_mm;
  const text = [best, ...specs].flatMap(clauses).join(" ");
  const archCue = /гиб|(^|[^а-яё])арк|арочн|\barch/.test(text);
  const shapeCue = archCue || /сложност|\d\s*°|градус/.test(text);
  const votes = [];
  for (const sp of specs) votes.push({ kind: sp.shape ? sp.shape.kind : "rect", shape: scaleShape(sp.shape, sp.width_mm, sp.height_mm, W, H), src: "read" });
  for (const pr of probes || []) {
    if (!pr || !pr.outline) continue;
    const sh = pr.outline === "rect" ? null : normalizeShape({ kind: pr.outline, ...pr.sizes }, W, H);
    votes.push({ kind: sh ? sh.kind : pr.outline, shape: sh, src: "probe" });
  }
  for (const k of choices || []) if (k) votes.push({ kind: choiceKind(k), side: k === "slope_l" ? "left" : k === "slope_r" ? "right" : null, shape: null, src: "choice" });
  // Вес голоса «фигура»: конкретный вид (с размерами) — 1, «какой-то многоугольник» без точек — 0,4
  // (модели путают значок открывания — треугольник внутри стекла — и перспективу фото с контуром)
  const weight = (v) => (v.kind === "polygon" && !(v.shape && v.shape.kind === "polygon") ? 0.4 : 1);
  const score = votes.filter((v) => v.kind !== "rect" && v.src !== "choice").reduce((n, v) => n + weight(v), 0) + (shapeCue && !archCue ? 1 : 0);
  const asked = votes.filter((v) => v.src === "choice");
  const askedRect = asked.filter((v) => v.kind === "rect").length;
  const askedShape = asked.length - askedRect;
  // Уверенно (≥2,5) — фигура; сомнительно (1…2,5) — решает вопрос-выбор (с вариантом «прямоугольник»); без вопроса — порог 2
  const isShaped = archCue || score >= 2.5 || (asked.length ? askedShape > askedRect && score + askedShape >= 2 : score >= 2);
  return { votes, shaped: votes.filter((v) => v.kind !== "rect"), rectVotes: votes.filter((v) => v.kind === "rect" && v.src !== "choice").length, isShaped, archCue, score };
}

export function decideShape(best, specs, probes, numbers, choices) {
  const W = best.width_mm, H = best.height_mm;
  const { votes, shaped, rectVotes, isShaped, archCue } = shapeVotes(best, specs, probes, choices);
  const summary = votes.map((v) => `${v.src}:${v.kind}`).join(",");
  if (!isShaped) {
    // Одно прочтение увидело фигуру, а остальные (не меньше трёх) — прямоугольник: скорее всего показалось
    return { shape: best.shape && rectVotes < 3 ? best.shape : null, votes: summary };
  }
  const tally = shapeTally(shaped, archCue);
  const kinds = Object.keys(tally).filter((k) => k !== "rect").sort((a, b) => tally[b] - tally[a] || SHAPE_ORDER.indexOf(a) - SHAPE_ORDER.indexOf(b));
  const fit = (sh) => shapeNumbers(sh).filter((n) => (numbers || []).includes(n)).length;
  for (const kind of kinds) {
    if (best.shape && best.shape.kind === kind) return { shape: best.shape, votes: summary };
    const cands = shaped.filter((v) => v.kind === kind && v.shape && v.shape.kind === kind);
    cands.sort((a, b) => fit(b.shape) - fit(a.shape) || (a.src === "read" ? -1 : 1) - (b.src === "read" ? -1 : 1));
    let shape = cands.length ? cands[0].shape : normalizeShape({ kind }, W, H);
    if ((kind === "trapezoid" || kind === "polygon") && !shape) {
      // Многоугольник без точек и трапеция без размеров верха и низа — трапеция: короткая сторона —
      // выписанный размер меньше ширины (иначе 60 %)
      const n = (numbers || []).find((x) => x < W * 0.95 && x > W * 0.2 && x !== H);
      shape = normalizeShape({ kind: "trapezoid", top_mm: n || Math.round(W * 0.6), bottom_mm: W }, W, H);
    }
    if (kind === "slope" && (!shape || !cands.length)) {
      // Скос по вопросу-выбору: высокая сторона — по ответам, низкая — выписанный размер меньше высоты (не размер колонки/ряда)
      const sides = votes.filter((v) => v.src === "choice" && v.side).map((v) => v.side);
      const left = sides.filter((x) => x === "left").length, right = sides.length - left;
      const used = new Set(best.layout.sections.map((x) => x.size_mm));
      const low = (numbers || []).find((x) => x < H * 0.95 && x > H * 0.2 && x !== W && !used.has(x)) || Math.round(H * 0.7);
      shape = normalizeShape(left > right ? { kind, left_mm: H, right_mm: low } : { kind, left_mm: low, right_mm: H }, W, H);
    }
    if (kind === "arch") {
      // Стрелка арки — верхний ряд, если линия начала дуги нарисована
      const lay = best.layout;
      const top = lay.split === "rows" && lay.sections.length >= 2 ? lay.sections[0].size_mm : null;
      if (top && top <= W / 2 + 1 && !(cands.length && fit(cands[0].shape))) shape = { kind: "arch", rise_mm: top };
    }
    if (shape) return { shape, votes: summary };
  }
  return { shape: best.shape || null, votes: summary };
}

/** Верим только тому, в чём две разные модели совпали. */
export function agreeProbes(a, b) {
  if (!a || !b) return null;
  const same = (x, y) => (x !== null && x === y ? x : null);
  let outline = null;
  if (a.outline && b.outline && (a.outline === "rect") === (b.outline === "rect")) outline = a.outline === b.outline ? a.outline : "nonrect";
  // Линии «через всё изделие» и число стёкол однозначны только у прямоугольника: у арки и треугольника модели считают по-разному
  const rect = outline === "rect";
  const out = { outline, v: rect ? same(a.v, b.v) : null, h: rect ? same(a.h, b.h) : null, panes: rect ? same(a.panes, b.panes) : null };
  return Object.values(out).some((x) => x !== null) ? out : null;
}

/** По схеме: сколько линий проходит через всё изделие по вертикали и горизонтали и сколько стёкол (пара створок — два). */
export function layoutLines(s) {
  const rects = cellRects(s).flatMap((r) => (r.c.leaves === 2 ? [{ ...r, w: r.w / 2 }, { ...r, x: r.x + r.w / 2, w: r.w / 2 }] : [r]));
  const W = s.width_mm, H = s.height_mm;
  const tol = Math.max(15, 0.01 * Math.max(W, H));
  // Вертикальная линия на x идёт сверху донизу, если ячейки, начинающиеся на x, покрывают всю высоту
  const lines = (pos, len, total, span) => {
    const cuts = [];
    for (const r of rects) if (pos(r) > tol && total - pos(r) > tol) cuts.push(pos(r));
    const uniq = [];
    for (const c of cuts.sort((a, b) => a - b)) if (!uniq.length || c - uniq[uniq.length - 1] > tol) uniq.push(c);
    return uniq.filter((c) => rects.filter((r) => Math.abs(pos(r) - c) <= tol).reduce((n, r) => n + len(r), 0) >= span * 0.98 - tol).length;
  };
  return {
    v: lines((r) => r.x, (r) => r.h, W, H),
    h: lines((r) => r.y, (r) => r.w, H, W),
    panes: rects.length,
  };
}

/** Выписанные (обеими моделями) размеры, которых нет в схеме. */
export function unusedNumbers(s, numbers) {
  const sizes = new Set(s.layout.sections.flatMap((x) => [x.size_mm, ...x.cells.flatMap((c) => [c.size_mm, ...(c.parts || []).map((q) => q.size_mm)])]));
  if (s.shape) for (const k of ["rise_mm", "apex_mm", "top_mm", "bottom_mm", "left_mm", "right_mm"]) if (s.shape[k]) sizes.add(s.shape[k]);
  const used = (n) => sizes.has(n) || sizes.has(n * 10) || sizes.has(Math.round(n * 1000));
  return (numbers || []).filter((n) => n !== s.width_mm && n !== s.height_mm && !used(n));
}

/** Сколько признаков проверки (контур, линии, стёкла) совпало со схемой и сколько не совпало. */
export function probeMatch(s, probe) {
  if (!probe) return { ok: 0, bad: [] };
  const L = layoutLines(s);
  const bad = [];
  let ok = 0;
  const nonrect = !!s.shape;
  if (probe.outline) (probe.outline === "rect") === !nonrect ? ok++ : bad.push("outline");
  if (probe.v !== null) L.v === probe.v ? ok++ : bad.push("v");
  if (probe.h !== null) L.h === probe.h ? ok++ : bad.push("h");
  if (probe.panes !== null) L.panes === probe.panes ? ok++ : bad.push("panes");
  return { ok, bad, lines: L };
}

/** Качество прочтения для выбора между вариантами: совпадения с проверкой минус неиспользованные размеры. */
export function readingQuality(s, probe, numbers) {
  return probeMatch(s, probe).ok - unusedNumbers(s, numbers).length;
}

async function tryLegacy(env, bytes) {
  const run = () =>
    env.AI.run(LEGACY_VISION_MODEL, { image: [...bytes], prompt: ANALYZE_PROMPT, max_tokens: 1200, temperature: 0.1 });
  let res;
  try {
    res = await run();
  } catch (e) {
    if (!/agree/i.test(String(e && e.message))) throw e;
    await env.AI.run(LEGACY_VISION_MODEL, { prompt: "agree" });
    res = await run();
  }
  return extractJson(responseText(res));
}

async function runModel(env, model, dataUri, prompt) {
  try {
    return await tryModel(env, model, dataUri, true, null, prompt);
  } catch (e) {
    if (isQuotaError(e)) throw e;
    return await tryModel(env, model, dataUri, false, null, prompt);
  }
}

const withTimeout = (p, ms) => {
  let t;
  const timer = new Promise((_, rej) => { t = setTimeout(() => rej(new Error("timeout")), ms); });
  return Promise.race([p, timer]).finally(() => clearTimeout(t));
};

async function analyze(env, imageB64) {
  if (!imageB64) throw new Error("image is required");
  const bytes = b64ToBytes(imageB64);
  if (bytes.length > 5 * 1024 * 1024) throw new Error("image too large");
  const dataUri = "data:image/jpeg;base64," + String(imageB64).replace(/^data:[^,]+,/, "");
  const started = Date.now();

  // Две модели параллельно: сверяем цифры и сетку. Вторую ждём не дольше 20 с после первой.
  const errors = [];
  const keep = (e) => { errors.push(e); throw e; };
  const [m1, m2] = VISION_MODELS;
  const p1 = withTimeout(runModel(env, m1, dataUri), 40000).then((r) => ({ r, m: m1 }), keep);
  const p2 = withTimeout(runModel(env, m2, dataUri), 40000).then((r) => ({ r, m: m2 }), keep);
  // Короткая проверка контура и линий двумя моделями — параллельно, времени не добавляет
  const probes = Promise.all([m1, m2].map((m) => withTimeout(runProbe(env, m, dataUri), 40000).catch(() => null)));
  const results = [];
  const first = await Promise.any([p1, p2]).catch(() => null);
  if (first) {
    results.push(first);
    const other = first.m === m1 ? p2 : p1;
    const second = await withTimeout(other, 20000).catch(() => null);
    if (second) results.push(second);
  }
  // Лимит исчерпан — другие модели тоже не ответят, не тратим время
  if (results.length === 0 && errors.some(isQuotaError)) throw new AIError("ai_quota", QUOTA_MESSAGE, 429);
  if (results.length === 0) {
    for (const m of VISION_MODELS.slice(2)) {
      try {
        results.push({ r: await withTimeout(runModel(env, m, dataUri), 40000), m });
        break;
      } catch (e) {
        errors.push(e);
      }
    }
  }
  if (results.length === 0) {
    try {
      results.push({ r: await tryLegacy(env, bytes), m: LEGACY_VISION_MODEL });
    } catch (e) {
      errors.push(e);
    }
  }
  // Никогда не подсовываем «размеры по умолчанию» вместо чертежа — только честная ошибка
  if (results.length === 0) {
    if (errors.some(isQuotaError)) throw new AIError("ai_quota", QUOTA_MESSAGE, 429);
    console.log("analyze failed:", errors.map((e) => String(e && e.message)).join(" | "));
    throw new AIError("ai_failed", "ИИ не смог прочитать чертёж. Попробуйте ещё раз (лучше ровно и при хорошем свете) или введите размеры вручную.", 502);
  }
  const specs = results.map(({ r, m }) => postFix({ ...normalizeSpec(r), model: m }));
  const numbers = [...new Set(specs.flatMap((x) => x.numbers || []))];
  const agreed = agreedNumbers(specs);
  const [pa, pb] = await withTimeout(probes, 15000).catch(() => [null, null]);
  const probe = agreeProbes(pa, pb);
  let best = reconcile(specs, probe, agreed);
  // Форма — отдельным голосованием (прочтения + проверки контура + надписи на чертеже).
  // Голоса за вид разошлись — короткий вопрос-выбор обеим моделям (≈5–10 с).
  let choices = [];
  const conflict = shapeConflict(best, specs, [pa, pb]);
  if (conflict) choices = await withTimeout(Promise.all([m1, m2].map((m) => runShapeChoice(env, m, dataUri, conflict).catch(() => null))), 20000).catch(() => []);
  // Трапеция или скос — модели путают их чаще всего: два вопроса «да/нет» обеим моделям
  if (needsFeatureCheck(best, specs, [pa, pb], choices)) {
    const extra = await withTimeout(Promise.all([m1, m2].map((m) => runShapeFeatures(env, m, dataUri).catch(() => null))), 20000).catch(() => []);
    choices = [...choices, ...extra];
  }
  const voted = decideShape(best, specs, [pa, pb], agreed, choices);
  best = applyOpeningCounts(applyActiveLeaf(postFix(withShape(best, voted.shape)), [pa, pb]), [pa, pb]);
  // Сложное изделие (много частей, фигура, пары створок, сомнения) или расхождение с проверкой контура и линий —
  // второй проход: модель видит фото, оба прочтения и конкретные проблемы и исправляет схему.
  // Исправление берём, только если оно объективно лучше (больше совпадений с проверкой, больше выписанных размеров на месте).
  let refine = "skipped";
  const issues = refineIssues(best, specs.find((x) => !sameReading(x, best)), agreed, probe);
  if ((isComplex(best) || issues.length) && Date.now() - started < 70000) {
    try {
      const model = VISION_MODELS.includes(best.model) ? best.model : VISION_MODELS[0];
      const other = specs.find((x) => !sameReading(x, best));
      const raw = await withTimeout(runModel(env, model, dataUri, REFINE_PROMPT(draftForRefine(best), other, issues)), 45000);
      const next = chooseRefined(best, postFix({ ...normalizeSpec(raw), model }), agreed, probe);
      refine = next.refined ? "applied" : "kept";
      best = next;
    } catch (e) {
      refine = isQuotaError(e) ? "quota" : "failed";
    }
  }
  // Второй проход мог поменять общие размеры — пересчитываем форму на них, но голоса те же
  best = applyOpeningCounts(applyActiveLeaf(postFix(withShape(best, decideShape(best, specs, [pa, pb], agreed, choices).shape)), [pa, pb]), [pa, pb]);
  return { ...best, refine, ...(probe ? { probe } : {}), shape_votes: voted.votes, probes: [pa, pb].map((x) => (x ? "ok" : "no")).join(","), ms: Date.now() - started };
}

/** Подпись «актив.» внутри створки (по проверке): если пара одна и проверки не спорят — ставим активную сторону. */
export function applyActiveLeaf(spec, probes) {
  const said = (probes || []).map((p) => p && p.active).filter(Boolean);
  if (!said.length || new Set(said).size > 1) return spec;
  const out = JSON.parse(JSON.stringify(spec));
  const pairs = cellRects(out).filter((r) => r.c.leaves === 2);
  if (pairs.length !== 1) return spec;
  pairs[0].c.active = said[0];
  return out;
}

/**
 * Поворотная или поворотно-откидная: модели часто не замечают «крышу» из двух линий снизу вверх.
 * Если обе проверки насчитали одинаково и разница однозначна (все оконные поворотные → поворотно-откидные
 * или наоборот) — исправляем. Двери не трогаем.
 */
export function applyOpeningCounts(spec, probes) {
  const [a, b] = probes || [];
  if (!a || !b || a.tt === null || a.tt !== b.tt) return spec;
  const T = a.tt;
  const out = JSON.parse(JSON.stringify(spec));
  const win = cellRects(out).map((r) => r.c).filter((c) => !c.door);
  const leaves = (c) => (c.leaves === 2 ? 2 : 1);
  const tt = win.filter((c) => c.opening === "tilt_turn");
  const turn = win.filter((c) => c.opening === "turn");
  const t = tt.reduce((n, c) => n + leaves(c), 0);
  const u = turn.reduce((n, c) => n + leaves(c), 0);
  if (t < T && u === T - t && (a.turn === null || a.turn === b.turn)) turn.forEach((c) => { c.opening = "tilt_turn"; });
  else if (t > T && T === 0 && a.turn !== null && a.turn === b.turn && a.turn >= t) tt.forEach((c) => { c.opening = "turn"; });
  else return spec;
  if (out.sashes) out.sashes = legacySashes(out.layout);
  return out;
}

/** Схема с другой формой (null — прямоугольник). */
export function withShape(s, shape) {
  const out = { ...s };
  if (shape) out.shape = shape;
  else delete out.shape;
  return out;
}

const sameReading = (a, b) => layoutKey(a.layout) === layoutKey(b.layout) && a.width_mm === b.width_mm && a.height_mm === b.height_mm && !a.shape === !b.shape;

/** Размеры, которые выписали обе модели (у одной — все её): по ним подсказки второму проходу без выдуманных цифр. */
export function agreedNumbers(specs) {
  const sets = specs.map((x) => new Set((x.numbers || []).map(parseNum).filter((n) => n && n >= 100)));
  if (!sets.length) return [];
  return [...sets[0]].filter((n) => sets.every((st) => st.has(n)));
}

/** Конкретные проблемы прочтения для второго прохода. */
export function refineIssues(best, other, numbers, probe) {
  const issues = [];
  const unused = unusedNumbers(best, numbers);
  if (unused.length) issues.push(`these dimensions are written on the drawing but not used: ${unused.join(", ")} — find the section, cell, part or arch rise each one belongs to`);
  if (other && layoutKey(other.layout) !== layoutKey(best.layout)) issues.push("readings A and B disagree about the divisions — count again the lines that cross the whole frame and the short lines inside each part");
  if (other && (other.width_mm !== best.width_mm || other.height_mm !== best.height_mm)) issues.push(`readings disagree about the overall size (${best.width_mm}×${best.height_mm} or ${other.width_mm}×${other.height_mm}) — use the dimensions written along the whole edges`);
  const text = clauses(best).join(" ");
  if (!best.shape && /\d\s*°|градус|гиб|(^|[^а-яё])арк|арочн|\barch/.test(text)) issues.push("an angle or a bending (arch) note is written — check whether the outline is a rectangle at all (arch, triangle, trapezoid, sloped top, polygon)");
  else if (!best.shape && /сложност/.test(text)) issues.push("the note \"за сложность\" (surcharge for a complex shape) is written — check whether the outline is a rectangle at all");
  if (activeSide(best).mentioned && !cellRects(best).some((r) => r.c.leaves === 2)) issues.push("\"актив.\" / \"пассив.\" leaves are written — the two leaves of a double door or French window are ONE cell with leaves 2");
  // Расхождения с отдельной проверкой контура и линий (две модели совпали)
  const m = probeMatch(best, probe);
  const L = m.lines;
  for (const b of m.bad) {
    if (b === "outline") issues.push(probe.outline === "rect" ? "the outline looks like a plain rectangle, not a shaped one — check again" : `the outline is NOT a rectangle${probe.outline !== "nonrect" ? ` (it looks like a ${probe.outline})` : ""} — set "shape" with its sizes`);
    if (b === "v") issues.push(`${probe.v} vertical line(s) run the full height from the top edge to the bottom edge (reading A has ${L.v}) — they make ${probe.v + 1} columns (split "columns"); a horizontal line crossed by them is a cell boundary in every column`);
    if (b === "h") issues.push(`${probe.h} horizontal line(s) run the full width from the left edge to the right edge (reading A has ${L.h})`);
    if (b === "panes") issues.push(`there are ${probe.panes} separate glass areas in total (reading A has ${L.panes}) — look for panes that were merged or split by mistake`);
  }
  return issues;
}

/** Схема словами для второго прохода. */
export function layoutWords(s) {
  const cell = (c) => {
    if (c.parts && c.parts.length) return `${c.size_mm} divided across into (${c.parts.map(cell).join(" + ")})`;
    let t = `${c.size_mm} ${c.opening}`;
    if (c.opening === "turn" || c.opening === "tilt_turn") t += ` hinges ${c.hinge}`;
    if (c.door) t += " door";
    if (c.leaves === 2) t += ` two leaves (${c.joint}, active ${c.active})`;
    if (c.inward === false) t += " outward";
    return t;
  };
  const lay = s.layout;
  const shape = s.shape ? `${s.shape.kind}${s.shape.rise_mm ? ` with rise ${s.shape.rise_mm}` : ""}` : "rectangle";
  const name = lay.split === "columns" ? "column" : "row";
  const secs = lay.sections.map((x, i) => `${name} ${i + 1} (${x.size_mm}): ${x.cells.map(cell).join(", ")}`);
  return `${s.width_mm}×${s.height_mm} ${s.product}, ${shape}, ${lay.split === "columns" ? "columns left→right" : "rows top→bottom"} — ${secs.join("; ")}`;
}

/** Надписи чертежа по фразам: доп. информация и заметки (заметки делим по запятым — «актив.» с точкой не рвём). */
function clauses(s) {
  const out = (s.info || []).map((x) => `${x.label} ${x.value}`);
  for (const part of String(s.notes || "").split(/[,;\n]+/)) if (part.trim()) out.push(part);
  return out.map((t) => t.toLowerCase());
}

/** Активная створка по надписям «актив./пассив.» (голоса по фразам). */
export function activeSide(s) {
  let left = 0, right = 0, mentioned = false;
  for (const t of clauses(s)) {
    const pas = /пасс?ив|passive|неактив|inactive/.test(t);
    const act = !pas && /актив|active/.test(t);
    if (!act && !pas) continue;
    mentioned = true;
    const L = /лев|\bleft\b/.test(t), R = /прав|\bright\b/.test(t);
    if (L === R) continue;
    if ((act && R) || (pas && L)) right++;
    else left++;
  }
  return { mentioned, side: left > right ? "left" : right > left ? "right" : null };
}

/**
 * Правила после ИИ — явные надписи на чертеже важнее догадок модели:
 * «актив./пассив.» у двух соседних створок → одна двухстворчатая ячейка (штульп);
 * система BKF (фасадная) → изделие «фасад»; сегмент арки высотой со стрелку не бывает поворотным — глухой.
 */
export function postFix(spec) {
  const s = JSON.parse(JSON.stringify(spec));
  const lay = s.layout;
  const words = clauses(s);
  const { mentioned, side } = activeSide(s);
  if (mentioned || words.some((t) => /штульп|shtulp/.test(t))) {
    const canPair = (c) => c && !(c.parts && c.parts.length) && c.leaves !== 2 && (c.opening === "turn" || c.opening === "tilt_turn");
    const pair = (a, b) => {
      const door = a.door || b.door;
      const act = side || (Math.abs(a.size_mm - b.size_mm) > 0.1 * Math.max(a.size_mm, b.size_mm) ? (a.size_mm > b.size_mm ? "left" : "right") : "right");
      const lead = act === "left" ? a : b;
      return { opening: door ? "turn" : lead.opening, hinge: lead.hinge, inward: lead.inward, door, leaves: 2, joint: "shtulp", active: act };
    };
    const similar = (a, b) => a.door === b.door && Math.max(a.size_mm, b.size_mm) <= 2 * Math.min(a.size_mm, b.size_mm);
    const found = [];
    if (lay.split === "columns") {
      for (let i = 0; i + 1 < lay.sections.length; i++) {
        const A = lay.sections[i], B = lay.sections[i + 1];
        if (A.cells.length === 1 && B.cells.length === 1 && canPair(A.cells[0]) && canPair(B.cells[0])) {
          const a = { ...A.cells[0], size_mm: A.size_mm }, b = { ...B.cells[0], size_mm: B.size_mm };
          if (similar(a, b)) found.push(() => lay.sections.splice(i, 2, { size_mm: A.size_mm + B.size_mm, cells: [{ size_mm: A.cells[0].size_mm, ...pair(a, b) }] }));
        }
      }
    } else {
      lay.sections.forEach((sec) => {
        for (let j = 0; j + 1 < sec.cells.length; j++) {
          const a = sec.cells[j], b = sec.cells[j + 1];
          if (canPair(a) && canPair(b) && similar(a, b)) found.push(() => sec.cells.splice(j, 2, { size_mm: a.size_mm + b.size_mm, ...pair(a, b) }));
        }
      });
    }
    // Только если пара одна — иначе непонятно, к каким створкам относится надпись
    if (found.length === 1) found[0]();
  }
  // Дверь — только высокая створка: ниже 1600 мм это окно; пара и высокая поворотная створка у пола в дверном изделии — дверные
  const H0 = s.height_mm;
  for (const r of cellRects(s)) {
    const c = r.c;
    if (c.door && r.h < 1600) c.door = false;
    if (s.product === "door" && !c.door && c.opening === "turn" && r.h >= 1700 && Math.abs(r.y + r.h - H0) <= 20) c.door = true;
  }
  if (s.product === "door" && !cellRects(s).some((r) => r.c.door) && H0 < 1700) s.product = "window";
  // Фасадная система
  if ((s.product === "window" || s.product === "balcony_block") && /\bbkf\b|\bbkf\s*\d/.test(`${s.system} ${words.join(" ")}`.toLowerCase())) s.product = "facade";
  // Арка: верхний ряд высотой со стрелку — глухой (кроме откидной фрамуги)
  if (s.shape && s.shape.kind === "arch" && lay.split === "rows" && lay.sections.length >= 2 && s.shape.rise_mm > 0 && lay.sections[0].size_mm <= s.shape.rise_mm * 1.15) {
    const walk = (cells) => cells.forEach((c) => {
      if (c.parts && c.parts.length) walk(c.parts);
      else if (c.opening !== "fixed" && c.opening !== "tilt") {
        c.opening = "fixed"; c.hinge = "none"; c.door = false;
        delete c.leaves; delete c.joint; delete c.active;
      }
    });
    walk(lay.sections[0].cells);
  }
  if (s.sashes) s.sashes = legacySashes(lay);
  if (s.type) s.type = legacyType(lay, s.product);
  return s;
}

/** Сложное изделие: много ячеек, несколько створок, деление поперёк, фигура, двухстворчатые, неуверенность. */
export function isComplex(s) {
  const leaves = cellRects(s);
  return leaves.length >= 3 || leaves.filter((r) => r.c.opening !== "fixed").length >= 2 || leaves.some((r) => r.c.leaves === 2)
    || s.layout.sections.some((x) => x.cells.some((c) => c.parts)) || (s.shape && s.shape.kind !== "rect") || s.confidence < 0.8;
}

/** Черновик для проверки: без служебных полей старого формата. */
function draftForRefine(s) {
  const { type, sashes, model, ms, alternatives, refined, ...rest } = s;
  return rest;
}

/** Берём исправленную схему, если она не хуже: объясняет не меньше выписанных размеров и сходится. */
export function chooseRefined(best, ref, agreed, probe) {
  if (!ref || !ref.layout) return best;
  // Исправленная сетка должна сходиться без подгонки
  if (ref._layout_ok === false) return best;
  const nums = agreed || [];
  const has = (v) => nums.includes(v);
  // Общие размеры не меняем, если прежние выписаны на чертеже
  if ((ref.width_mm !== best.width_mm && has(best.width_mm)) || (ref.height_mm !== best.height_mm && has(best.height_mm))) return best;
  // Форму не теряем (если проверка не говорит, что это прямоугольник)
  if (best.shape && !ref.shape && !(probe && probe.outline === "rect")) return best;
  // Берём только объективно лучшее: больше совпадений с проверкой и выписанных размеров на месте
  if (readingQuality(ref, probe, nums) <= readingQuality(best, probe, nums)) return best;
  const out = { ...ref, product: best.product };
  delete out.numbers;
  delete out._layout_ok;
  // Доп. информация и текст первого прохода не теряются
  const labels = new Set((out.info || []).map((x) => normLabel(x.label)));
  out.info = [...(out.info || []), ...(best.info || []).filter((x) => !labels.has(normLabel(x.label)))].slice(0, 24);
  if ((best.notes || "").length > (out.notes || "").length) out.notes = best.notes;
  for (const f of ["system", "glass", "color", "color_inside"]) if (!out[f] && best[f]) out[f] = best[f];
  if (out.fill_mm == null && best.fill_mm != null) out.fill_mm = best.fill_mm;
  out.confidence = Math.max(best.confidence || 0, Math.min(out.confidence || 0.85, 0.9));
  if (best.alternatives) out.alternatives = best.alternatives;
  out.sashes = legacySashes(out.layout);
  out.refined = true;
  return out;
}

/** Для отладки: прогнать выбранные модели по очереди и вернуть нормализованный ответ каждой. */
async function analyzeDebug(env, imageB64, models, withSchema, extra) {
  const dataUri = "data:image/jpeg;base64," + String(imageB64).replace(/^data:[^,]+,/, "");
  const out = [];
  for (const m of models.filter((x) => VISION_MODELS.includes(x)).slice(0, 3)) {
    const t = Date.now();
    try {
      const raw = await withTimeout(tryModel(env, m, dataUri, withSchema, extra && typeof extra === "object" ? extra : null), 110000);
      out.push({ model: m, ms: Date.now() - t, observations: String(raw.observations || "").slice(0, 1500), spec: normalizeSpec(raw) });
    } catch (e) {
      let rawText = "";
      try {
        const res = await withTimeout(env.AI.run(m, {
          messages: [{ role: "user", content: [{ type: "text", text: ANALYZE_PROMPT }, { type: "image_url", image_url: { url: dataUri } }] }],
          max_tokens: 2500, temperature: 0.1,
        }), 110000);
        rawText = JSON.stringify(res).slice(0, 4000);
      } catch (e2) { rawText = "raw failed: " + String(e2 && e2.message); }
      out.push({ model: m, ms: Date.now() - t, error: String(e && e.message), raw: rawText });
    }
  }
  return { results: out };
}

export function extractJson(text) {
  if (text && typeof text === "object") return text;
  const s = String(text || "");
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start === -1 || end <= start) throw new Error("model returned no JSON");
  const raw = s.slice(start, end + 1).replace(/,\s*([}\]])/g, "$1");
  return JSON.parse(raw);
}

// ---------- нормализация ----------

/** Число из числа или строки ("1,80", "1 800", "2700мм"). */
export function parseNum(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  const m = v.replace(/\s/g, "").replace(",", ".").match(/-?\d+(\.\d+)?/);
  return m ? Number(m[0]) : null;
}

/** Подгоняет размеры частей под общий размер: единицы, пропуски, сумма. Возвращает {sizes, ok}. */
export function fitSizes(values, total) {
  let nums = values.map((v) => {
    const n = parseNum(v);
    return n && n > 0 ? n : null;
  });
  const known = nums.filter((n) => n !== null);
  let ok = known.length === nums.length;
  if (known.length) {
    const sum = known.reduce((a, b) => a + b, 0);
    let k = 1;
    // Размеры в метрах или сантиметрах при общем размере в мм.
    if (Math.max(...known) < 10 && total >= 200) k = 1000;
    else if (sum * 10 <= total * 1.05 && Math.max(...known) < 400 && total >= 400) k = 10;
    nums = nums.map((n) => (n === null ? null : n * k));
  }
  const knownSum = nums.reduce((a, b) => a + (b || 0), 0);
  const missing = nums.filter((n) => n === null).length;
  if (missing > 0) {
    const rem = total - knownSum;
    if (rem > 50 * missing) nums = nums.map((n) => (n === null ? rem / missing : n));
    else nums = nums.map(() => total / nums.length);
  } else if (Math.abs(knownSum - total) / total > 0.02) {
    ok = false;
    nums = nums.map((n) => (n * total) / knownSum);
  }
  const ints = nums.map((n) => Math.max(1, Math.round(n)));
  ints[ints.length - 1] += total - ints.reduce((a, b) => a + b, 0);
  return { sizes: ints, ok };
}

const OPENING_ALIASES = {
  tilt_and_turn: "tilt_turn", "tilt-turn": "tilt_turn", tiltturn: "tilt_turn", side_hung: "turn", casement: "turn",
  bottom_hung: "tilt", hopper: "tilt", awning: "top_hung", top: "top_hung", sliding: "slide", none: "fixed",
};
const normOpening = (v) => {
  const s = String(v || "fixed").toLowerCase().trim();
  const o = OPENING_ALIASES[s] || s;
  return OPENINGS.includes(o) ? o : "fixed";
};
const defaultHinge = (opening) =>
  ({ turn: "left", tilt_turn: "left", tilt: "bottom", top_hung: "top", slide: "none", fixed: "none" })[opening];
function normHinge(v, opening) {
  if (opening === "fixed" || opening === "slide") return "none";
  if (opening === "tilt") return "bottom";
  if (opening === "top_hung") return "top";
  const h = String(v || "").toLowerCase();
  return h === "left" || h === "right" ? h : defaultHinge(opening);
}

/** Ячейка от ИИ → ячейка приложения: открывание, петли, дверь, пара створок (leaves/joint/active), части поперёк. */
function normCell(c, size, ctx, depth) {
  const opening = normOpening(c.opening);
  const door = opening !== "fixed" && (c.door === true || (ctx.product === "door" && ctx.touchesFloor && ctx.height >= 1000));
  const out = { size_mm: size, opening, hinge: normHinge(c.hinge, opening), inward: c.inward === false ? false : c.inward === true ? true : ctx.inward, door };
  const pair = (c.leaves === 2 || c.leaves === "2" || c.leaves === 2.0) && (opening === "turn" || opening === "tilt_turn");
  if (pair) {
    out.leaves = 2;
    out.joint = c.joint === "impost" ? "impost" : "shtulp";
    out.active = c.active === "left" ? "left" : "right";
  }
  // Деление ячейки поперёк (только один уровень): части вдоль другой оси, сумма = протяжённость ячейки
  const parts = depth < 3 && Array.isArray(c.parts) ? c.parts.filter((x) => x && typeof x === "object").slice(0, 6) : [];
  if (parts.length >= 2 && ctx.partsTotal > 0) {
    const fit = fitSizes(parts.map((x) => x.size_mm), ctx.partsTotal);
    ctx.ok = ctx.ok && fit.ok;
    out.opening = "fixed";
    out.hinge = "none";
    out.door = false;
    delete out.leaves; delete out.joint; delete out.active;
    out.parts = parts.map((x, j) => {
      // Колонки: части слева направо (пол — если ячейка нижняя); ряды: части сверху вниз (пол — последняя часть нижнего ряда)
      const floor = ctx.split === "columns" ? ctx.touchesFloor : ctx.touchesFloor && j === parts.length - 1;
      const height = ctx.split === "columns" ? size : fit.sizes[j];
      return normCell(x, fit.sizes[j], { ...ctx, touchesFloor: floor, height, partsTotal: 0 }, depth + 1);
    });
  }
  return out;
}

export function normalizeLayout(raw, W, H, legacySashes, product, inward) {
  const split = raw && raw.split === "rows" ? "rows" : "columns";
  let secs = raw && Array.isArray(raw.sections) ? raw.sections.filter((x) => x && typeof x === "object").slice(0, 10) : [];
  if (secs.length === 0 && Array.isArray(legacySashes) && legacySashes.length) {
    secs = legacySashes.slice(0, 8).map((s) => ({ size_mm: s && s.width_mm, cells: [{ opening: s && s.opening }] }));
    return normalizeLayout({ split: "columns", sections: secs }, W, H, null, product, inward);
  }
  if (secs.length === 0) secs = [{ size_mm: split === "columns" ? W : H, cells: [{ opening: "fixed" }] }];
  const main = split === "columns" ? W : H;
  const cross = split === "columns" ? H : W;
  const top = fitSizes(secs.map((s) => s.size_mm), main);
  const state = { ok: top.ok };
  const sections = secs.map((s, i) => {
    let cells = Array.isArray(s.cells) ? s.cells.filter((c) => c && typeof c === "object").slice(0, 8) : [];
    if (cells.length === 0) cells = [{ opening: "fixed" }];
    const fit = fitSizes(cells.map((c) => c.size_mm), cross);
    state.ok = state.ok && fit.ok;
    return {
      size_mm: top.sizes[i],
      cells: cells.map((c, j) => {
        const touchesFloor = split === "columns" ? j === cells.length - 1 : i === secs.length - 1;
        const height = split === "columns" ? fit.sizes[j] : top.sizes[i];
        const ctx = { product, inward, split, touchesFloor, height, partsTotal: top.sizes[i], ok: true };
        const cell = normCell(c, fit.sizes[j], ctx, 2);
        state.ok = state.ok && ctx.ok;
        return cell;
      }),
    };
  });
  return { layout: { split, sections }, ok: state.ok };
}

/** Форма изделия: {kind, rise_mm} для арки, {kind, points} для остальных фигур, null — прямоугольник. */
export function normalizeShape(raw, W, H) {
  const s = raw && typeof raw === "object" ? raw : {};
  const kind = SHAPES.includes(String(s.kind || "").toLowerCase()) ? String(s.kind).toLowerCase() : "rect";
  if (kind === "rect") return null;
  const mm = (v, total) => {
    let n = parseNum(v);
    if (n === null || !Number.isFinite(n)) return null;
    if (n > 0 && n < 10 && total >= 200) n *= 1000;          // метры
    return Math.round(n);
  };
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  if (kind === "arch") {
    let rise = mm(s.rise_mm, H);
    if (!(rise > 0)) rise = Math.round(Math.min(W / 2, H / 3));
    return { kind, rise_mm: clamp(rise, 50, Math.min(Math.floor(W / 2), H)) };
  }
  const side = mm(s.side_mm, H);
  const gable = side > 0 && side < H * 0.95 && (kind === "triangle" || kind === "polygon");
  if (kind === "triangle" || gable) {
    let apex = mm(s.apex_mm, W);
    if (apex === null || apex < 0 || apex > W) apex = Math.round(W / 2);
    // «Домик»: вертикальные боковины высотой side и треугольный верх
    if (gable && !(Array.isArray(s.points) && s.points.length >= 3 && kind === "polygon")) return { kind: "polygon", points: [[apex, 0], [W, H - side], [W, H], [0, H], [0, H - side]] };
    return { kind: "triangle", points: [[apex, 0], [W, H], [0, H]] };
  }
  if (kind === "trapezoid") {
    let t = mm(s.top_mm, W), b = mm(s.bottom_mm, W);
    if (!(t > 0)) t = W;
    if (!(b > 0)) b = W;
    t = clamp(t, 0, W); b = clamp(b, 0, W);
    if (t < W && b < W) { if (t >= b) t = W; else b = W; }
    if (t === W && b === W) return null;
    return { kind, points: [[Math.round((W - t) / 2), 0], [Math.round((W + t) / 2), 0], [Math.round((W + b) / 2), H], [Math.round((W - b) / 2), H]] };
  }
  if (kind === "slope") {
    let l = mm(s.left_mm, H), r = mm(s.right_mm, H);
    if (!(l > 0)) l = H;
    if (!(r > 0)) r = H;
    l = clamp(l, 0, H); r = clamp(r, 0, H);
    if (l < H && r < H) { if (l >= r) l = H; else r = H; }
    if (l === H && r === H) return null;
    return { kind, points: [[0, H - l], [W, H - r], [W, H], [0, H]] };
  }
  const pts = (Array.isArray(s.points) ? s.points : [])
    .map((q) => (Array.isArray(q) && q.length >= 2 ? [mm(q[0], W), mm(q[1], H)] : null))
    .filter((q) => q && q[0] !== null && q[1] !== null)
    .map(([x, y]) => [clamp(x, 0, W), clamp(y, 0, H)])
    .slice(0, 12);
  return pts.length >= 3 ? { kind: "polygon", points: pts } : null;
}

/** Тип старого формата — для установленных ранее версий приложения. */
export function legacyType(layout, product) {
  const n = layout.split === "columns" ? layout.sections.length : Math.max(...layout.sections.map((s) => s.cells.length));
  if (product === "door") return "entrance_door";
  if (product === "balcony_block") return "balcony_block";
  if (n >= 3) return "triple_sash";
  if (n === 2) return "double_sash";
  return legacySashes(layout).every((x) => x.opening === "fixed") ? "fixed" : "single_sash";
}

/** Поля старого формата (створки слева направо) — для установленных ранее версий приложения. */
export function legacySashes(layout) {
  return cellRects({ layout }).map((r) => ({ width_mm: Math.round(r.w), opening: r.c.opening === "top_hung" ? "tilt" : r.c.opening }));
}

/** Сумма известных размеров с переводом единиц к мм (относительно общего размера). */
function chainSum(values, total) {
  const nums = (values || []).map((v) => parseNum(v));
  if (nums.length < 2 || nums.some((n) => !(n > 0))) return null;
  let sum = nums.reduce((a, b) => a + b, 0);
  if (Math.max(...nums) < 10) sum *= 1000;
  else if (Math.max(...nums) < 400 && sum * 10 <= total * 1.5) sum *= 10;
  return Math.round(sum);
}

export function chainFix(raw, W, H) {
  const lay = raw && raw.layout;
  if (!lay || !Array.isArray(lay.sections)) return { W, H };
  const nums = (Array.isArray(raw.numbers) ? raw.numbers : []).map(parseNum).filter((x) => x !== null);
  const written = (v) => nums.some((n) => Math.abs(n - v) < 1 || Math.abs(n * 10 - v) < 1 || Math.abs(n * 1000 - v) < 1);
  // Цепочке верим, если все её части выписаны на чертеже, или выписана её сумма, или общий размер не найден среди цифр.
  const fix = (parts, sum, cur, lo, hi) => {
    if (!sum || sum < lo || sum > hi) return cur;
    if (Math.abs(sum - cur) / cur <= 0.03) return cur;
    const partsWritten = parts.every((p) => written(parseNum(p)));
    return partsWritten || written(sum) || !written(cur) ? sum : cur;
  };
  const cols = lay.split !== "rows";
  const mainParts = lay.sections.map((x) => x && x.size_mm);
  const mainSum = chainSum(mainParts, cols ? W : H);
  if (cols) W = fix(mainParts, mainSum, W, 200, 12000);
  else H = fix(mainParts, mainSum, H, 200, 6000);
  // Поперечный размер: по самой подробной секции (больше всего ячеек).
  const richest = [...lay.sections].filter((x) => x && Array.isArray(x.cells)).sort((a, b) => b.cells.length - a.cells.length)[0];
  if (richest && richest.cells.length > 1) {
    const crossParts = richest.cells.map((c) => c && c.size_mm);
    const crossSum = chainSum(crossParts, cols ? H : W);
    if (cols) H = fix(crossParts, crossSum, H, 200, 6000);
    else W = fix(crossParts, crossSum, W, 200, 12000);
  }
  return { W, H };
}

/** Количество > 1 — только если на чертеже прямо написано «N шт» / «кол-во N». */
export function explicitQuantity(raw) {
  const q = Math.round(parseNum(raw.quantity) || 1);
  if (q <= 1) return 1;
  const text = [raw.notes, ...(Array.isArray(raw.info) ? raw.info.map((x) => `${x && x.label} ${x && x.value}`) : [])].join(" ").toLowerCase();
  const re = new RegExp(`(\\b${q}\\s*(шт|штук|pcs|изд))|((кол-?во|количество|qty)[^\\d]{0,12}${q}\\b)`);
  return re.test(text) && q <= 999 ? q : 1;
}

const LEGACY_PRODUCT = { balcony_door: "door", entrance_door: "door", interior_door: "door", balcony_block: "balcony_block" };

export function normalizeSpec(raw) {
  raw = raw || {};
  let w = parseNum(raw.width_mm);
  let h = parseNum(raw.height_mm);
  let k = 1;
  if (w > 0 && h > 0) {
    if (w < 10 && h < 10) k = 1000;
    else if (w < 400 && h < 400) k = 10;
  }
  const clamp = (v, min, max, fb) => (Number.isFinite(v) && v > 0 ? Math.min(max, Math.max(min, Math.round(v))) : fb);
  let W = clamp(w * k, 200, 12000, 1300);
  let H = clamp(h * k, 200, 6000, 1400);

  // Общий размер сверяем с суммой цепочки: если сумма секций выписана на чертеже, а общий размер — нет, верим цепочке.
  ({ W, H } = chainFix(raw, W, H));

  let product = String(raw.product || "").toLowerCase();
  if (!PRODUCTS.includes(product)) product = LEGACY_PRODUCT[raw.type] || "window";
  const inward = raw.inward === false ? false : true;
  const { layout, ok } = normalizeLayout(raw.layout, W, H, raw.sashes, product, inward);
  const shape = normalizeShape(raw.shape, W, H);

  let fill = parseNum(raw.fill_mm);
  if (!(fill >= 2 && fill <= 80)) fill = null;
  const info = (Array.isArray(raw.info) ? raw.info : [])
    .filter((x) => x && (x.label || x.value))
    .slice(0, 24)
    .map((x) => {
      const label = String(x.label || "").replace(/[✓✔√]/g, "").trim().slice(0, 60);
      const v = String(x.value ?? "").replace(/\s*[✓✔√]\s*$/, "").trim();
      return { label, value: (v || (String(x.value || "").match(/[✓✔√]/) ? "✓" : "")).slice(0, 160) };
    });
  const quantity = explicitQuantity(raw);

  // Поля старого формата — для установленных ранее версий приложения.
  const opened = legacySashes(layout);

  return {
    numbers: (Array.isArray(raw.numbers) ? raw.numbers : []).map(String).slice(0, 40),
    width_mm: W,
    height_mm: H,
    product,
    quantity,
    layout,
    ...(shape ? { shape } : {}),
    system: String(raw.system || "").slice(0, 60),
    fill_mm: fill,
    glass: String(raw.glass || "").slice(0, 60),
    color: String(raw.color || "").slice(0, 60),
    color_inside: String(raw.color_inside || "").slice(0, 60),
    inward,
    info,
    notes: String(raw.notes || "").slice(0, 800),
    extras: (Array.isArray(raw.extras) ? raw.extras : []).map(String).slice(0, 10),
    confidence: Math.min(1, Math.max(0, Number(raw.confidence) || 0.5)),
    type: legacyType(layout, product),
    sashes: opened,
    _layout_ok: ok,
  };
}

/** Согласованность ответа (0..4): размеры есть среди выписанных цифр, сетка сходится без подгонки. */
export function selfScore(s) {
  const nums = (s.numbers || []).map((x) => parseNum(x)).filter((x) => x !== null);
  const has = (v) => nums.some((n) => n === v || n * 10 === v || n * 1000 === v);
  let score = 0;
  if (has(s.width_mm)) score += 1;
  if (has(s.height_mm)) score += 1;
  if (s._layout_ok) score += 1;
  // Несколько стёкол (пара створок в одной ячейке — тоже две)
  if (s.layout.sections.length > 1 || cellRects(s).reduce((n, r) => n + (r.c.leaves === 2 ? 2 : 1), 0) > 1) score += 1;
  return score;
}

/** Прямоугольники конечных ячеек в мм (x, y от левого верхнего угла), с частями ячеек. */
export function cellRects(spec) {
  const lay = spec.layout;
  const out = [];
  const walk = (cells, axisX, x, y, w, h) => {
    let pos = axisX ? x : y;
    for (const c of cells) {
      const r = axisX ? { x: pos, y, w: c.size_mm, h } : { x, y: pos, w, h: c.size_mm };
      if (Array.isArray(c.parts) && c.parts.length) walk(c.parts, !axisX, r.x, r.y, r.w, r.h);
      else out.push({ ...r, c });
      pos += c.size_mm;
    }
  };
  let a = 0;
  const W = spec.width_mm || lay.sections.reduce((n, s) => n + (lay.split === "columns" ? s.size_mm : 0), 0);
  const H = spec.height_mm || lay.sections.reduce((n, s) => n + (lay.split === "rows" ? s.size_mm : 0), 0);
  for (const sec of lay.sections) {
    if (lay.split === "columns") walk(sec.cells, false, a, 0, sec.size_mm, H || sec.cells.reduce((n, c) => n + c.size_mm, 0));
    else walk(sec.cells, true, 0, a, W || sec.cells.reduce((n, c) => n + c.size_mm, 0), sec.size_mm);
    a += sec.size_mm;
  }
  return out;
}

/** Переносит открывание из другой сетки по перекрытию (ячейка пустая — берём створку, которую увидела другая модель). */
export function mergeOpenings(target, source) {
  const kx = target.width_mm / source.width_mm;
  const ky = target.height_mm / source.height_mm;
  const src = cellRects(source).map((r) => ({ ...r, x: r.x * kx, y: r.y * ky, w: r.w * kx, h: r.h * ky }));
  for (const t of cellRects(target)) {
    if (t.c.opening !== "fixed") continue;
    let best = null;
    let bestArea = 0;
    for (const r of src) {
      if (r.c.opening === "fixed") continue;
      const ix = Math.max(0, Math.min(t.x + t.w, r.x + r.w) - Math.max(t.x, r.x));
      const iy = Math.max(0, Math.min(t.y + t.h, r.y + r.h) - Math.max(t.y, r.y));
      const area = ix * iy;
      if (area > bestArea) { bestArea = area; best = r; }
    }
    if (best && bestArea >= 0.4 * Math.min(t.w * t.h, best.w * best.h)) {
      t.c.opening = best.c.opening;
      t.c.hinge = best.c.hinge;
      t.c.door = best.c.door;
      if (best.c.leaves === 2) { t.c.leaves = 2; t.c.joint = best.c.joint; t.c.active = best.c.active; }
    }
  }
  return target;
}

const cellCount = (s) => cellRects(s).length;

/** Доля выписанных на чертеже размеров (кроме общих), которые объясняет сетка. */
export function coverage(s) {
  const nums = [...new Set((s.numbers || []).map(parseNum).filter((n) => n && n >= 100))]
    .filter((n) => n !== s.width_mm && n !== s.height_mm);
  if (!nums.length) return 0;
  const sizes = new Set(s.layout.sections.flatMap((x) => [x.size_mm, ...x.cells.flatMap((c) => [c.size_mm, ...(c.parts || []).map((q) => q.size_mm)])]));
  if (s.shape && s.shape.rise_mm) sizes.add(s.shape.rise_mm);
  return nums.filter((n) => sizes.has(n) || sizes.has(n * 10) || sizes.has(Math.round(n * 1000))).length / nums.length;
}

const normLabel = (l) => String(l || "").toLowerCase().replace(/^\s*\d+[.)]\s*/, "").replace(/[✓✔√]/g, "").trim();
const close = (a, b) => Math.abs(a - b) / Math.max(a, b) < 0.03;
const layoutKey = (l) => l.split + ":" + l.sections.map((s) => s.cells.length + s.cells.map((c) => (c.parts ? "[" + c.parts.length + "]" : "") + (c.leaves === 2 ? "d" : "")).join("")).join(",");

const written = (s, v) => (s.numbers || []).map(parseNum).some((n) => n === v || n * 10 === v || n * 1000 === v);

/**
 * Модель сложила части в общий размер, которого на чертеже нет (фрамуга 700 + «2000» = 2700),
 * а другая модель взяла написанный общий размер 2000. Пересобираем первую сетку под 2000:
 * часть, равная общему размеру, — это и есть весь размер, остальные написанные части сохраняем (700 + 1300).
 */
export function refitTotal(spec, axis, total) {
  const s = JSON.parse(JSON.stringify(spec));
  const fit = (sizes) => {
    const fixed = sizes.map((v) => v < total && written(s, v));
    const fixedSum = sizes.reduce((a, v, i) => a + (fixed[i] ? v : 0), 0);
    const free = sizes.map((_, i) => i).filter((i) => !fixed[i]);
    const rem = total - fixedSum;
    if (!free.length || rem < 100 * free.length) return null;
    const freeSum = free.reduce((a, i) => a + sizes[i], 0) || 1;
    const out = sizes.map((v, i) => (fixed[i] ? v : Math.round((rem * v) / freeSum)));
    out[free[free.length - 1]] += total - out.reduce((a, b) => a + b, 0);
    return out;
  };
  const lay = s.layout;
  const alongSections = (axis === "height") === (lay.split === "rows");
  if (alongSections) {
    const sizes = fit(lay.sections.map((x) => x.size_mm));
    if (!sizes) return null;
    lay.sections.forEach((x, i) => { x.size_mm = sizes[i]; });
  } else {
    for (const x of lay.sections) {
      const sizes = fit(x.cells.map((c) => c.size_mm));
      if (!sizes) return null;
      x.cells.forEach((c, i) => { c.size_mm = sizes[i]; });
    }
  }
  // Части ячеек следуют за новым размером секции
  for (const sec of lay.sections) for (const c of sec.cells) {
    if (Array.isArray(c.parts) && c.parts.length) {
      const f = fitSizes(c.parts.map((q) => q.size_mm), sec.size_mm);
      c.parts.forEach((q, i) => { q.size_mm = f.sizes[i]; });
    }
  }
  s[axis + "_mm"] = total;
  s._layout_ok = true;
  return s;
}

/** Сверка ответов моделей: согласие повышает уверенность, расхождение даёт варианты на выбор, доп. информация объединяется. */
export function reconcile(specs, probe, agreed) {
  const order = (s) => (VISION_MODELS.indexOf(s.model) + 1 || 99);
  // Одна модель сложила части в несуществующий общий размер — добавляем её сетку, пересобранную под написанный размер
  if (specs.length === 2) {
    const extra = [];
    for (const [x, y] of [[specs[0], specs[1]], [specs[1], specs[0]]]) {
      for (const [axis, other] of [["width", "height_mm"], ["height", "width_mm"]]) {
        const k = axis + "_mm";
        if (x._layout_ok && close(x[other], y[other]) && !close(x[k], y[k]) && !written(x, x[k]) && written(y, y[k]) && written(x, y[k])) {
          const r = refitTotal(x, axis, y[k]);
          if (r) extra.push(r);
        }
      }
    }
    specs = [...specs, ...extra];
  }
  const pq = (s) => (probe ? readingQuality(s, probe, agreed || []) : 0);
  let ranked = [...specs].sort((a, b) => selfScore(b) - selfScore(a) || pq(b) - pq(a) || order(a) - order(b));
  // Обе сетки сходятся, но разные: берём ту, что объясняет больше выписанных размеров; при равенстве — более простую.
  if (ranked.length > 1 && ranked[0]._layout_ok && ranked[1]._layout_ok && layoutKey(ranked[0].layout) !== layoutKey(ranked[1].layout)
      && close(ranked[0].width_mm, ranked[1].width_mm) && close(ranked[0].height_mm, ranked[1].height_mm)) {
    const c0 = coverage(ranked[0]);
    const c1 = coverage(ranked[1]);
    const q0 = pq(ranked[0]), q1 = pq(ranked[1]);
    if (q1 > q0 || (q1 === q0 && (c1 > c0 + 0.01 || (Math.abs(c1 - c0) <= 0.01 && cellCount(ranked[1]) < cellCount(ranked[0]))))) {
      ranked = [ranked[1], ranked[0], ...ranked.slice(2)];
    }
  }
  const best = JSON.parse(JSON.stringify(ranked[0]));
  delete best.numbers;
  delete best._layout_ok;
  if (ranked.length < 2) {
    best.confidence = Math.min(best.confidence, selfScore(ranked[0]) >= 3 ? 0.85 : 0.6);
    return best;
  }
  const other = ranked[1];
  // Доп. информация и текст: объединяем, чтобы ничего не потерять.
  const labels = new Set(best.info.map((x) => normLabel(x.label)));
  best.info = [...best.info, ...other.info.filter((x) => !labels.has(normLabel(x.label)))].slice(0, 24);
  if (best.quantity === 1) best.info = best.info.filter((x) => !/кол-?во|количеств/.test(normLabel(x.label)));
  if ((other.notes || "").length > (best.notes || "").length) best.notes = other.notes;
  for (const f of ["system", "glass", "color", "color_inside"]) if (!best[f] && other[f]) best[f] = other[f];
  if (best.fill_mm == null && other.fill_mm != null) best.fill_mm = other.fill_mm;
  if (best.product === "window" && other.product !== "window") best.product = other.product;
  mergeOpenings(best, other);
  if (!best.shape && other.shape) best.shape = other.shape;
  best.sashes = legacySashes(best.layout);

  const wOk = close(best.width_mm, other.width_mm);
  const hOk = close(best.height_mm, other.height_mm);
  const gridOk = layoutKey(best.layout) === layoutKey(other.layout);
  if (wOk && hOk) {
    best.confidence = gridOk ? Math.max(best.confidence, 0.9) : Math.min(Math.max(best.confidence, 0.7), 0.75);
    return best;
  }
  best.confidence = Math.min(best.confidence, 0.5);
  best.alternatives = { width_mm: wOk ? [] : [other.width_mm], height_mm: hOk ? [] : [other.height_mm] };
  return best;
}

// ---------- /render ----------

const OPENING_TEXT = {
  fixed: "fixed glazing",
  tilt: "tilt-in (bottom-hinged) sash",
  turn: "side-hung opening sash",
  tilt_turn: "tilt-and-turn sash",
  top_hung: "top-hung vent",
  slide: "sliding sash",
};
const RAL_EN = {
  "9016": "traffic white", "9010": "pure white", "9003": "signal white", "9001": "cream", "7035": "light grey",
  "7040": "window grey", "7001": "silver grey", "7012": "basalt grey", "7015": "slate grey", "7024": "graphite grey",
  "7016": "anthracite grey", "7021": "black grey", "9005": "jet black", "9006": "white aluminium", "9007": "grey aluminium",
  "8017": "chocolate brown", "8019": "grey brown", "8014": "sepia brown", "3005": "wine red", "6005": "moss green",
};

function colourText(c) {
  const s = String(c || "");
  const ral = s.match(/(\d{4})/);
  if (/ral/i.test(s) && ral) return `RAL ${ral[1]} ${RAL_EN[ral[1]] || ""} powder-coated`.replace(/\s+/g, " ").trim();
  if (/дуб|oak|дерев|wood|орех|махагон/i.test(s)) return "wood-grain decor";
  if (/анод|anod/i.test(s)) return "anodised silver";
  if (/черн|чёрн|black/i.test(s)) return "matte black";
  if (/антрацит|anthrac/i.test(s)) return "anthracite grey";
  if (/бел|white/i.test(s) || !s) return "white";
  return s;
}

const SHAPE_TEXT = {
  arch: (s) => `with an arched (segmental round) top, arch rise ${((s.shape.rise_mm || 0) / 1000).toFixed(2)} m`,
  triangle: () => "triangular (gable) shape",
  trapezoid: () => "trapezoid shape with slanted sides",
  slope: () => "with a sloped (raked) top edge",
  polygon: (s) => {
    const pts = (s.shape && s.shape.points) || [];
    // «Домик»: пять углов, вершина сверху, боковины одной высоты
    if (pts.length === 5 && pts[0][1] === 0 && pts[1][1] === pts[4][1] && pts[1][1] > 0) return "house shape: vertical sides with a pointed gable top";
    return "polygonal shape with straight edges and cut corners";
  },
};

/** Форма изделия словами (для рисовальщика). */
export function shapeText(spec) {
  const k = spec.shape && spec.shape.kind;
  return SHAPE_TEXT[k] ? SHAPE_TEXT[k](spec) : "";
}

function cellText(c) {
  if (c.leaves === 2) {
    const what = c.door ? "glazed double door" : "double casement";
    const sep = c.joint === "impost" ? "separated by a fixed mullion" : "meeting in the middle without a mullion";
    return `${what} with two leaves ${sep} (${c.active === "left" ? "left" : "right"} leaf active with the handle, the other passive)`;
  }
  return c.door ? "glazed door leaf" : OPENING_TEXT[c.opening] || "fixed glazing";
}

/** Описание сетки словами: «top 0.70 m high row: 1.00 m tilt-in sash; bottom 1.30 m high row: 1.00 m fixed glazing». */
export function describeLayout(spec) {
  const W = spec.width_mm || 1300;
  const H = spec.height_mm || 1400;
  const m = (v) => (v / 1000).toFixed(2) + " m";
  const lay = spec.layout || normalizeLayout(null, W, H, spec.sashes, spec.product, true).layout;
  const parts = lay.sections.map((s, i) => {
    const pos = lay.split === "columns" ? (i === 0 ? "left" : i === lay.sections.length - 1 ? "right" : "middle") : i === 0 ? "top" : i === lay.sections.length - 1 ? "bottom" : "middle";
    const cells = s.cells
      .map((c, j) => {
        const where = s.cells.length === 1 ? "" : lay.split === "columns" ? (j === 0 ? "upper " : j === s.cells.length - 1 ? "lower " : "middle ") : j === 0 ? "left " : "right ";
        if (Array.isArray(c.parts) && c.parts.length) {
          const inner = c.parts.map((q, k) => `${lay.split === "columns" ? (k === 0 ? "left" : "right") : k === 0 ? "upper" : "lower"} ${m(q.size_mm)} ${cellText(q)}`).join(" and ");
          return `${where}${m(c.size_mm)} part divided into ${inner}`;
        }
        return `${where}${m(c.size_mm)} ${cellText(c)}`;
      })
      .join(" and ");
    return `${pos} ${m(s.size_mm)} ${lay.split === "columns" ? "wide column" : "high row"}: ${cells}`;
  });
  const rects = cellRects({ ...spec, width_mm: W, height_mm: H, layout: lay });
  const panes = rects.reduce((n, r) => n + (r.c.leaves === 2 ? 2 : 1), 0);
  const handles = rects.reduce((n, r) => n + (r.c.door || (r.c.opening !== "fixed" && r.c.opening !== "slide") ? 1 : 0), 0);
  return { parts, panes, handles };
}

export function buildRenderPrompt(spec) {
  const W = spec.width_mm || 1300;
  const H = spec.height_mm || 1400;
  const m = (v) => (v / 1000).toFixed(2) + " m";
  const { parts } = describeLayout(spec);
  const kind = { door: "aluminium entrance door with glazed panels", facade: "aluminium curtain-wall facade glazing", balcony_block: "aluminium balcony door and window block", partition: "aluminium glazed partition" }[spec.product] || "aluminium window";
  const frame = colourText(spec.color);
  const shape = shapeText(spec);
  return (
    `Professional architectural product photo of a finished ${kind}${shape ? " " + shape : ""}, ${m(W)} wide by ${m(H)} high, slim thermally broken aluminium profiles, ${frame} frame. ` +
    `Layout: ${parts.join("; ")}. Exact proportions as described, mullions and transoms exactly where described. ` +
    `Front view, centered, straight-on, evenly lit, clean neutral studio background, realistic glass reflections, modern aluminium handles, catalog photography, no text, no people, no watermark.`
  );
}

const STYLE_TEXT = {
  facade: "installed in the facade of a modern residential building, light plaster wall around the opening, daylight, shot straight-on from outside",
  interior: "seen from inside a bright modern living room, light walls and a window sill, soft daylight coming through the glass, shot straight-on",
  studio: "isolated product shot on a clean light-grey studio background, soft even lighting, catalog photography, straight-on front view",
};

export function buildReferencePrompt(spec, style) {
  const kind = { door: "aluminium entrance door", facade: "aluminium curtain-wall glazing", balcony_block: "aluminium balcony door and window block", partition: "aluminium glazed partition" }[spec.product] || "aluminium window";
  const shape = shapeText(spec);
  return (
    `Image 0 is an exact elevation drawing of an ${kind}${shape ? " " + shape : ""}: the dark bars are the frame, mullions, transoms and sash profiles, the light-blue areas are glass, small dark marks are handles. ` +
    `Create a photorealistic photo of exactly this ${kind}. Keep exactly the same outline, the same overall proportions, the same number and positions of mullions, transoms and opening sashes, and the same handle positions as in image 0 — do not add or remove any divisions. ` +
    layoutSentence(spec) +
    `Slim thermally broken aluminium profiles, ${colourText(spec.color)} frame, realistic double-glazed units with subtle reflections. ` +
    `${STYLE_TEXT[style] || STYLE_TEXT.facade}. No text, no dimension lines, no arrows, no labels, no people, no watermark.`
  );
}

/** Фото чертежа — главный образец (image 0), чистая схема — точная геометрия (image 1, если есть). */
export function buildDrawingPrompt(spec, style, withScheme) {
  const kind = { door: "aluminium entrance door", facade: "aluminium curtain-wall glazing", balcony_block: "aluminium balcony door and window block", partition: "aluminium glazed partition" }[spec.product] || "aluminium window";
  const shape = shapeText(spec);
  return (
    `Image 0 is a photo of a hand-drawn sketch of an ${kind}${shape ? " " + shape : ""} on paper. ` +
    (withScheme ? `Image 1 is a clean elevation diagram of the same ${kind}: dark bars are profiles, light-blue areas are glass, small dark marks are handles. ` : "") +
    `Create a photorealistic photo of the finished ${kind} drawn in image 0: the same outline and shape, the same proportions, the same mullions, transoms, sashes, door leaves and handles as drawn` +
    (withScheme ? ", with the exact geometry of image 1" : "") + `. ` +
    `In the sketch, numbers and dimension lines are measurements, the diagonal lines inside panes only show which way a sash opens — they are NOT bars: do not draw them, the panes are clear glass. ` +
    layoutSentence(spec) +
    `Slim thermally broken aluminium profiles, ${colourText(spec.color)} frame, realistic double-glazed units with subtle reflections. ` +
    `${STYLE_TEXT[style] || STYLE_TEXT.facade}. No paper, no pencil lines, no text, no dimension lines, no arrows, no labels, no people, no watermark.`
  );
}

/** Точный состав для модели-рисовальщика: сколько стёкол и ручек, где они — чтобы не дорисовывала импосты и ручки. */
function layoutSentence(spec) {
  const { parts, panes, handles } = describeLayout(spec);
  return (
    `It has exactly ${panes} glass pane${panes === 1 ? "" : "s"}: ${parts.join("; ")}. ` +
    (handles ? `Exactly ${handles} handle${handles === 1 ? "" : "s"}, only on the opening sashes (a double door or double casement has one handle, on the active leaf). ` : "No handles: all glazing is fixed. ") +
    `Every fixed pane is ONE single undivided sheet of glass: no vertical bar, no mullion, no handle, no second sash inside it. ` +
    `Do not turn a fixed pane into a door or a double casement. `
  );
}

/** Размер картинки по пропорциям окна (кратно 64, 512…1024). */
export function renderSize(spec) {
  const r = Math.min(4, Math.max(0.25, (spec.width_mm || 1300) / (spec.height_mm || 1400)));
  const snap = (v) => Math.max(512, Math.min(1024, Math.round(v / 64) * 64));
  return r >= 1 ? { width: 1024, height: snap(1024 / r) } : { width: snap(1024 * r), height: 1024 };
}

async function render(env, spec, scheme, style, debugModel, drawing) {
  if (!spec) throw new Error("spec is required");
  const schemeBytes = scheme ? b64ToBytes(scheme) : null;
  const drawingBytes = drawing ? b64ToBytes(drawing) : null;
  if (schemeBytes && schemeBytes.length > 2_000_000) throw new Error("scheme image too large");
  if (drawingBytes && drawingBytes.length > 2_000_000) throw new Error("drawing image too large");
  if (schemeBytes || drawingBytes) {
    const { width, height } = renderSize(spec);
    // Фото чертежа — главный образец (форма и створки как нарисовано), схема — точная геометрия
    const prompt = drawingBytes ? buildDrawingPrompt(spec, style, !!schemeBytes) : buildReferencePrompt(spec, style);
    let lastErr;
    // debug_model — только для сравнения моделей при отладке (из списка разрешённых)
    const models = REFERENCE_MODELS.includes(debugModel) ? [debugModel] : REFERENCE_MODELS;
    for (const model of models) {
      try {
        const form = new FormData();
        form.append("prompt", prompt);
        if (drawingBytes) {
          form.append("input_image_0", new Blob([drawingBytes], { type: "image/jpeg" }), "drawing.jpg");
          if (schemeBytes) form.append("input_image_1", new Blob([schemeBytes], { type: "image/png" }), "scheme.png");
        } else {
          form.append("input_image_0", new Blob([schemeBytes], { type: "image/png" }), "scheme.png");
        }
        form.append("width", String(width));
        form.append("height", String(height));
        const req = new Request("https://form.local/", { method: "POST", body: form });
        const out = await env.AI.run(model, { multipart: { body: req.body, contentType: req.headers.get("content-type") } });
        const image = out && (out.image || (out.result && out.result.image));
        if (image) return { image, model, reference: true, drawing: !!drawingBytes };
        lastErr = new Error(`${model}: empty`);
      } catch (e) {
        lastErr = e;
        if (isQuotaError(e)) throw new AIError("ai_quota", QUOTA_MESSAGE, 429);
      }
    }
    console.log("reference render failed, fallback to text:", String(lastErr && lastErr.message));
  }
  const out = await env.AI.run(IMAGE_MODEL, { prompt: buildRenderPrompt({ ...spec }) + (STYLE_TEXT[style] ? ` ${STYLE_TEXT[style]}.` : ""), steps: 4 });
  if (!out || !out.image) throw new Error("image model returned nothing");
  return { image: out.image, model: IMAGE_MODEL, reference: false };
}

function b64ToBytes(b64) {
  const clean = String(b64).replace(/^data:[^,]+,/, "");
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
