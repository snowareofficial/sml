// blockly 数据层 + 状态机 + 布局：纯 Node 断言，不加载扩展宿主。
// 值侧与 parseSmlite / 41 例共享夹具同源。
//
// 用法：node scripts/_verify_blockly.mjs   （失败即退出码 1）
import * as smlite from "../src/smlite-parse.mjs";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const { parseSmlite, parseSmliteDocument, valueShape, byteOffsetToPosition, SmliteParseError } = smlite;

const encoder = new TextEncoder();
const bytesOf = (s) => encoder.encode(s);
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const at = (doc, path) => doc.locations.get(JSON.stringify(path));

let failed = 0;
const check = (ok, label, extra = "") => {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${label}${extra ? "  " + extra : ""}`);
};

const isGap = (c) => c === undefined || c === 0x09 || c === 0x0a || c === 0x0c ||
  c === 0x0d || c === 0x20 || c === 0x23; // 空白或 `#` 注释起始

console.log("=== blockly 数据层：parseSmliteDocument 路径位置 ===");

check(typeof parseSmliteDocument === "function", "parseSmliteDocument 可导出");
check(!("parseSmliteDocumentSafe" in smlite), "本轮不做 safe 版（与 parseSmlite 一样直接抛）");

// —— 值与原入口逐形状一致（含空文档、纯注释、重复键、嵌套数组、emoji）——
for (const text of [
  "",
  "# 只有注释\n",
  "a: 1 b: [x y] c { d: \"hi\" }",
  '"键名": "😀"',
  "a: 1 b: 2 a: 3",
  "[1 [2 3] {k: v}]",
  "true",
  "😀: ok",
]) {
  const doc = parseSmliteDocument(text);
  check(eq(valueShape(doc.value), valueShape(parseSmlite(text))),
    `值与 parseSmlite 一致：${JSON.stringify(text)}`);
  check(doc.locations instanceof Map && doc.locations.has("[]"),
    `根记录存在：${JSON.stringify(text)}`);
}

// —— 精确偏移：位置取 token 首字节，不落在空白 / 注释上 ——
{
  const text = 'a: 1 b: [x y] c { d: "hi" }';
  const doc = parseSmliteDocument(text);
  const b = bytesOf(text);
  check(eq(at(doc, []), { keyPos: null, valuePos: 0 }), "根 path=[]", JSON.stringify(at(doc, [])));
  check(eq(at(doc, ["a"]), { keyPos: 0, valuePos: 3 }), "a 键 / 值偏移", JSON.stringify(at(doc, ["a"])));
  check(eq(at(doc, ["b"]), { keyPos: 5, valuePos: 8 }), "b 键 / 值偏移", JSON.stringify(at(doc, ["b"])));
  check(eq(at(doc, ["b", 0]), { keyPos: null, valuePos: 9 }), "数组下标 0：keyPos=null", JSON.stringify(at(doc, ["b", 0])));
  check(eq(at(doc, ["b", 1]), { keyPos: null, valuePos: 11 }), "数组下标 1", JSON.stringify(at(doc, ["b", 1])));
  check(eq(at(doc, ["c"]), { keyPos: 14, valuePos: 16 }), "具名块 valuePos 落在 `{`", JSON.stringify(at(doc, ["c"])));
  check(eq(at(doc, ["c", "d"]), { keyPos: 18, valuePos: 21 }), "块内键 / 引号串值", JSON.stringify(at(doc, ["c", "d"])));
  check(b[at(doc, ["c"]).valuePos] === 0x7b, "c 的 valuePos 确实是 `{`");
  check(b[at(doc, ["b", 0]).valuePos] === 0x78, "b[0] 的 valuePos 确实是 `x`");
  check(b[at(doc, ["c", "d"]).keyPos] === 0x64, "d 的 keyPos 确实是 `d`");
  let clean = true;
  for (const [key, pos] of doc.locations) {
    if (isGap(b[pos.valuePos]) || (pos.keyPos !== null && isGap(b[pos.keyPos]))) clean = false;
  }
  check(clean, "全部记录的位置都不落在空白 / 注释上");
}

// —— 中文 / emoji：字节偏移与 UTF-16 列各自同口径 ——
{
  const text = "# 注释\n中文: 值";
  const doc = parseSmliteDocument(text);
  check(eq(at(doc, []), { keyPos: null, valuePos: 9 }), "根 valuePos 跳过前导注释", JSON.stringify(at(doc, [])));
  check(eq(at(doc, ["中文"]), { keyPos: 9, valuePos: 17 }), "中文键 / 值字节偏移", JSON.stringify(at(doc, ["中文"])));
  check(eq(byteOffsetToPosition(text, 9), { line: 1, col: 0 }), "中文键行列", JSON.stringify(byteOffsetToPosition(text, 9)));
  check(eq(byteOffsetToPosition(text, 17), { line: 1, col: 4 }), "中文值列按 UTF-16 计", JSON.stringify(byteOffsetToPosition(text, 17)));
}
{
  const text = '名称: "😀"';
  const doc = parseSmliteDocument(text);
  check(eq(at(doc, ["名称"]), { keyPos: 0, valuePos: 8 }), "引号串 valuePos 落在起始引号", JSON.stringify(at(doc, ["名称"])));
  check(bytesOf(text)[at(doc, ["名称"]).valuePos] === 0x22, "该字节是 `\"`");
}
{
  const text = "😀: ok";
  const doc = parseSmliteDocument(text);
  check(eq(at(doc, ["😀"]), { keyPos: 0, valuePos: 6 }), "emoji 裸键：字节偏移", JSON.stringify(at(doc, ["😀"])));
  check(eq(byteOffsetToPosition(text, 6), { line: 0, col: 4 }), "emoji 后列按 UTF-16 计（≠ 字节）", JSON.stringify(byteOffsetToPosition(text, 6)));
}

// —— 引号键：keyPos 含起始引号 ——
{
  const doc = parseSmliteDocument('"键名": 1');
  check(eq(at(doc, ["键名"]), { keyPos: 0, valuePos: 10 }), "引号键 keyPos 指起始引号", JSON.stringify(at(doc, ["键名"])));
  check(bytesOf('"键名": 1')[at(doc, ["键名"]).keyPos] === 0x22, "该字节是 `\"`");
}

// —— 重复键：locations 整体覆盖为最终那次；值侧顺序保留首次位置 ——
{
  const text = "a: 1 b: 2 a: 3";
  const doc = parseSmliteDocument(text);
  check(eq(at(doc, ["a"]), { keyPos: 10, valuePos: 13 }), "重复键记最终生效偏移", JSON.stringify(at(doc, ["a"])));
  check(eq(at(doc, ["b"]), { keyPos: 5, valuePos: 8 }), "未重复的键不受影响", JSON.stringify(at(doc, ["b"])));
  check(doc.value.$t === "obj" && eq([...doc.value.$v.keys()], ["a", "b"]), "值侧键顺序仍保留首次位置");
  check(doc.value.$v.get("a").$v === "3", "值取最后一次");
}

// —— 根边界：空文档 / 纯注释 / 前导空白 ——
check(eq(at(parseSmliteDocument(""), []), { keyPos: null, valuePos: 0 }), "空文档根 valuePos=0");
{
  const text = "# 只有注释";
  check(eq(at(parseSmliteDocument(text), []), { keyPos: null, valuePos: bytesOf(text).length }),
    "纯注释文档根 valuePos=EOF");
}
check(eq(at(parseSmliteDocument("\n\n# hi\na: 1"), []), { keyPos: null, valuePos: 7 }),
  "前导空白 + 注释后根 valuePos");

// —— 嵌套数组 / 对象路径 ——
{
  const doc = parseSmliteDocument("a: [{b: 1}, [2]]");
  check(eq(at(doc, ["a", 0]), { keyPos: null, valuePos: 4 }), "a[0] 对象起始 `{`", JSON.stringify(at(doc, ["a", 0])));
  check(eq(at(doc, ["a", 0, "b"]), { keyPos: 5, valuePos: 8 }), "a[0].b", JSON.stringify(at(doc, ["a", 0, "b"])));
  check(eq(at(doc, ["a", 1]), { keyPos: null, valuePos: 12 }), "a[1] 数组起始 `[`", JSON.stringify(at(doc, ["a", 1])));
  check(eq(at(doc, ["a", 1, 0]), { keyPos: null, valuePos: 13 }), "a[1][0]", JSON.stringify(at(doc, ["a", 1, 0])));
}

// —— 失败同口径抛错，safe 版保持原行为 ——
{
  const bad = 'a: "\\q"';
  const errOf = (fn) => { try { fn(); return null; } catch (e) { return e; } };
  const e1 = errOf(() => parseSmlite(bad));
  const e2 = errOf(() => parseSmliteDocument(bad));
  check(e1 instanceof SmliteParseError && e2 instanceof SmliteParseError,
    "两入口都抛 SmliteParseError", `${e1 && e1.kind} / ${e2 && e2.kind}`);
  check(eq([e1.kind, e1.pos], [e2.kind, e2.pos]), "kind / pos 完全一致",
    JSON.stringify([e2 && e2.kind, e2 && e2.pos]));
  check(smlite.parseSmliteSafe(bad).ok === false, "parseSmliteSafe 保持原行为");
}

console.log(failed === 0 ? "\nBLOCKLY DATA ALL PASS" : `\n${failed} 项失败`);

// ==================== 第 2 步：blockly-core 状态机 ====================
const core = await import("../src/blockly-core.mjs");
const snap = (x) => JSON.stringify(x);
const throws = (fn, Type) => {
  try { fn(); return false; } catch (e) { return e instanceof Type; }
};
const prefixOk = (v) =>
  v.selectedPerColumn.length === v.path.length &&
  eq(v.selectedPerColumn, v.path.map((_, i) => v.path.slice(0, i + 1)));
const panelWith = (views, activeId) => ({ version: 1, documentUri: null, views, activeId });

console.log("\n=== blockly 状态机：blockly-core ===");
for (const name of ["createPanelState", "createView", "select", "isDimmed", "setMode",
  "setScrollX", "fork", "setActive", "closeView", "serialize", "deserialize"]) {
  check(typeof core[name] === "function", `导出 ${name}`);
}

check(eq(core.createPanelState(), { version: 1, documentUri: null, views: [], activeId: null }),
  "createPanelState 初始形状");

// —— createView：默认模式 / 前缀链重算 / 非法 mode ——
{
  const v = core.createView({ id: "v1", path: ["a", 0, "b"], scrollX: 12, selectedPerColumn: [["wrong"]] });
  check(eq(v, {
    id: "v1", path: ["a", 0, "b"], mode: "LrScroll", scrollX: 12,
    selectedPerColumn: [["a"], ["a", 0], ["a", 0, "b"]],
  }), "createView 默认 LrScroll 且忽略传入列选择、从 path 重算", snap(v));
  check(core.createView({}).mode === "LrScroll", "createView 省略参数用默认模式");
  check(throws(() => core.createView({ id: "x", mode: "Full" }), TypeError),
    "createView 非法 mode 抛 TypeError");
}

// —— select：前缀链 / 截断 / 清空 / 不可变 / 非法参数 ——
{
  const v0 = core.createView({ id: "a", path: [] });
  const before = snap(v0);
  const s1 = core.select(v0, ["x", "y"]);
  check(eq(s1.path, ["x", "y"]) && eq(s1.selectedPerColumn, [["x"], ["x", "y"]]),
    "select 建立前缀链", snap(s1));
  const s2 = core.select(s1, ["z"]);
  check(eq(s2.selectedPerColumn, [["z"]]), "select 更浅路径截断更深列", snap(s2));
  const s3 = core.select(s2, []);
  check(eq(s3.path, []) && eq(s3.selectedPerColumn, []), "select [] 清空选择");
  check(eq(core.select(v0, [0]).path, [0]), "非负整数段合法");
  check(snap(v0) === before && v0 !== s1, "select 不改入参、返回新对象");
  check([v0, s1, s2, s3].every(prefixOk), "select 各步前缀链不变量成立");
  for (const bad of ["x", null, ["x", -1], ["x", 1.5], [null], [{}]]) {
    check(throws(() => core.select(v0, bad), TypeError), `select 非法路径抛 TypeError：${snap(bad)}`);
  }
}

// —— isDimmed：只看同列选中项 ——
{
  const d = core.createView({ id: "d", path: ["a", "b"] });
  check(core.isDimmed(d, ["a", "x"]) === true, "同列已有别的选中 ⇒ 变暗");
  check(core.isDimmed(d, ["a", "b"]) === false, "同列选中自己 ⇒ 不变暗");
  check(core.isDimmed(d, ["a", "b", "c"]) === false, "更深列无选中 ⇒ 不变暗");
  check(core.isDimmed(d, []) === false, "空路径 ⇒ false");
  check(core.isDimmed(d, null) === false, "非法路径 ⇒ false");
}

// —— setMode / setScrollX ——
{
  const m0 = core.createView({ id: "m", path: ["a"], scrollX: 40 });
  const m1 = core.setMode(m0, "FullScreen");
  check(m1.mode === "FullScreen" && m1.scrollX === 0, "切换模式 scrollX 归零");
  check(core.setMode(m1, "FullScreen") === m1, "同模式原样返回（不重置）");
  check(throws(() => core.setMode(m0, "bad"), TypeError), "setMode 非法模式抛 TypeError");
  check(core.setScrollX(m0, -5).scrollX === 0, "负 scrollX 取 0");
  check(core.setScrollX(m0, 9).scrollX === 9, "正 scrollX 生效");
  check(core.setScrollX(m0, Infinity) === m0 && core.setScrollX(m0, NaN) === m0 &&
    core.setScrollX(m0, "3") === m0, "非有限 / 非数字 no-op");
  check(m0.scrollX === 40 && prefixOk(m0) && prefixOk(m1), "模式与滚动操作不改入参且不变量成立");
}

// —— fork / setActive / closeView ——
{
  const base = core.createPanelState();
  const va = core.createView({ id: "a", path: ["x"] });
  const panel = { ...base, views: [va], activeId: "a" };
  const before = snap(panel);
  const forked = core.fork(panel, "b");
  check(forked.views.length === 2 && forked.activeId === "b" && forked.views[1].id === "b",
    "fork 追加新视图并激活", snap(forked));
  check(snap(panel) === before, "fork 不改原 panel");
  check(forked.views.every(prefixOk), "fork 结果各视图满足前缀链");
  forked.views[1].path.push("mutated");
  check(snap(panel) === before, "fork 深拷贝：改新视图不影响原视图");
  check(throws(() => core.fork(panel, ""), Error), "fork 空 id 抛 Error");
  check(throws(() => core.fork(panel, "a"), Error), "fork 重复 id 抛 Error");
  check(throws(() => core.fork(base, "z"), Error), "无 active 视图抛 Error");

  check(core.setActive(panel, "missing") === panel, "setActive 未知 id no-op");
  check(core.setActive(panel, "a") !== panel, "setActive 已知 id 返回新对象");

  const three = panelWith([
    core.createView({ id: "a" }), core.createView({ id: "b" }), core.createView({ id: "c" }),
  ], "b");
  const threeBefore = snap(three);
  const closed = core.closeView(three, "b");
  check(eq(closed.views.map((v) => v.id), ["a", "c"]) && closed.activeId === "c",
    "删 active 取原顺序下一个", snap(closed));
  check(core.closeView(closed, "c").activeId === "a", "删末尾 active 取上一个");
  check(core.closeView(three, "a").activeId === "b", "删非 active 保持 active");
  check(eq(core.closeView(three, "c").views.map((v) => v.id), ["a", "b"]), "删末尾非 active");
  check(core.closeView(three, "zz") === three, "closeView 未知 id no-op");
  check(snap(three) === threeBefore, "setActive / closeView 不改入参");
}

// —— serialize / deserialize ——
{
  const src = panelWith([
    core.createView({ id: "a", path: [0, "键"] }),
    core.createView({ id: "b", path: ["y"], mode: "FullScreen", scrollX: 7 }),
  ], "b");
  const plain = core.serialize(src);
  check(typeof plain === "object" && !Array.isArray(plain), "serialize 返回普通对象（不是字符串）");
  const plainBefore = snap(plain);
  plain.views[0].path.push("hacked");
  check(eq(src.views[0].path, [0, "键"]), "serialize 深拷贝：调用方改结果不影响 state");
  check(eq(core.deserialize(src), JSON.parse(plainBefore)), "serialize → deserialize 往返相等");
  check(eq(core.deserialize(plainBefore), JSON.parse(plainBefore)), "JSON 字符串往返相等");

  check(eq(core.deserialize(undefined), core.createPanelState()), "deserialize undefined → 初始");
  check(eq(core.deserialize(null), core.createPanelState()), "deserialize null → 初始");
  check(eq(core.deserialize("{bad"), core.createPanelState()), "坏 JSON 字符串 → 初始");
  check(eq(core.deserialize(42), core.createPanelState()), "非对象 → 初始");
  check(eq(core.deserialize({ version: 2 }), core.createPanelState()), "版本不符 → 初始");
  check(eq(core.deserialize({ version: 1, views: "x" }).views, []), "views 非数组 → []");
  check(eq(core.deserialize({ views: [{ id: "" }, { id: "a" }, { id: "a" }] }).views.map((v) => v.id), ["a"]),
    "跳过空 id 与重复 id");

  const d = core.deserialize({
    views: [
      { id: "a", path: ["x", -1], mode: "Bad", scrollX: -3, selectedPerColumn: [[1, 2, 3]] },
      { id: "b", path: [2], scrollX: NaN },
    ],
    activeId: "gone", documentUri: 123,
  });
  check(eq(d.views[0].path, []) && eq(d.views[0].selectedPerColumn, []),
    "非法 path → []，列选择从 path 重算（忽略旧字段）", snap(d.views[0]));
  check(d.views[0].mode === "LrScroll", "非法 mode → 默认模式");
  check(d.views[0].scrollX === 0 && d.views[1].scrollX === 0, "负 / 非有限 scrollX → 0");
  check(eq(d.views[1].selectedPerColumn, [[2]]), "合法 path 重算前缀链");
  check(d.activeId === "a", "activeId 不在保留视图 → 第一个");
  check(d.documentUri === null, "documentUri 非字符串 → null");
  check(d.version === 1 && d.views.every(prefixOk), "version 恒为 1 且所有视图不变量成立");

  let noThrow = true;
  for (const raw of [undefined, null, 0, "", "x", [], {}, { version: 1, views: [null, 3, {}] }]) {
    try { core.deserialize(raw); } catch { noThrow = false; }
  }
  check(noThrow, "deserialize 各类损坏输入永不抛错");
}

// ==================== 第 3 步：Webview 布局 / 列派生 ====================
const layout = await import("../media/blockly-layout.mjs");
const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;
const EXT = dirname(dirname(fileURLToPath(import.meta.url)));

console.log("\n=== blockly 布局：media/blockly-layout.mjs ===");
check(layout.BASE_WIDTH === 180 && layout.WIDTH_FACTOR === 0.8 && layout.COLUMN_GAP === 10,
  "布局常量 180 / 0.8 / 10");
for (const [c, w] of [[0, 180], [1, 144], [2, 115.2], [3, 92.16]]) {
  check(near(layout.columnWidth(c), w), `列宽 w(${c})=${w}`, String(layout.columnWidth(c)));
}
for (const [c, x] of [[0, 0], [1, 190], [2, 344], [3, 469.2]]) {
  check(near(layout.columnX(c), x), `列 x(${c})=${x}`, String(layout.columnX(c)));
}
check(near(layout.contentWidth([1, 1, 1]), 459.2) && near(layout.contentWidth([1, 1]), 334) &&
  layout.contentWidth([]) === 0, "内容总宽 = Σ列宽 + 10*(列数-1)，空列为 0");

// —— 列内严格均分、零间隙、无 clamp ——
{
  const l = layout.computeLayout([3], 800, 300, "LrScroll");
  check(l.k === 1 && near(l.baseHeight, 300), "LrScroll k=1，基础高度=panelHeight");
  check(l.blocks === undefined && l.columns[0].blocks.length === 3, "布局返回每列方块矩形");
  const bs = l.columns[0].blocks;
  check(bs.every((b) => near(b.height, 100)), "每块高 = 列高 / 项数");
  check(near(bs[0].y, 0) && near(bs[1].y, 100) && near(bs[2].y, 200), "逐块 y 无间隙");
  check(bs.every((b, i) => i === 0 || near(bs[i - 1].y + bs[i - 1].height, b.y)), "零间隙严格填满");
  check(near(bs[0].width, 180), "方块宽 = 列宽");
  const deep = layout.computeLayout([1000], 800, 300, "LrScroll").columns[0].blocks;
  check(near(deep[0].height, 0.3) && deep[0].height > 0, "无 clamp：1000 项仍均分 0.3px");
}

// —— FullScreen 的 k 与基础高度补偿 ——
{
  const l = layout.computeLayout([1, 1], 900, 600, "FullScreen");
  check(near(l.k, 900 / 334), "k = panelWidth / 内容总宽", String(l.k));
  check(near(l.baseHeight * l.k, 600), "基础高度 * k 恰为 panelHeight（不纵向溢出）");
  const wide = layout.computeLayout([1], 1000, 400, "FullScreen");
  check(wide.k > 1 && near(wide.baseHeight * wide.k, 400) && wide.baseHeight < 400,
    "k>1 时基础高度先缩小再放大", `${wide.k} / ${wide.baseHeight}`);
  const narrow = layout.computeLayout([1, 1, 1], 200, 300, "FullScreen");
  check(narrow.k < 1 && near(narrow.baseHeight * narrow.k, 300), "k<1 时同样补偿");
  const empty = layout.computeLayout([], 900, 600, "FullScreen");
  check(empty.k === 1 && empty.columns.length === 0 && empty.totalWidth === 0,
    "内容总宽为 0 时 k=1、无列");
}
check(near(layout.computeLayout([1, 1, 1], 200, 300, "LrScroll").totalWidth, 459.2) &&
  layout.computeLayout([1, 1, 1], 200, 300, "LrScroll").k === 1,
  "LrScroll 固定尺寸、总宽不裁剪");

// —— 列派生：根对象 / 数组、逐层下钻、空、标量 ——
{
  const doc = parseSmliteDocument("a: 1 b: [x y] c { d: 2 }");
  const v0 = core.createView({ id: "v" });
  const c0 = layout.buildColumns(doc.value, v0);
  check(c0.length === 1 && eq(c0[0].items.map((i) => JSON.stringify(i.path)),
    ['["a"]', '["b"]', '["c"]']), "第 0 列 = 根的直接子项", JSON.stringify(c0[0].items.map((i) => i.path)));
  check(c0[0].items.every((i) => doc.locations.has(JSON.stringify(i.path))),
    "data-path 与 locations 的 pathKey 完全一致");
  check(c0[0].items.every((i) => i.depth === 0), "第 0 列 depth=0");

  const c1 = layout.buildColumns(doc.value, core.select(v0, ["b"]));
  check(c1.length === 2 && eq(c1[1].items.map((i) => JSON.stringify(i.path)),
    ['["b",0]', '["b",1]']), "下钻 b：第 1 列只显示 b 的直接子项");
  check(c1[1].items.every((i) => i.depth === 1) && c1[1].items.every((i) => doc.locations.has(JSON.stringify(i.path))),
    "第 1 列 depth=1 且路径可查位置");

  check(layout.buildColumns(doc.value, core.select(v0, ["a"])).length === 1,
    "选无子节点的 a：不产生新列");
  const cc = layout.buildColumns(doc.value, core.select(v0, ["c"]));
  check(cc.length === 2 && eq(cc[1].items.map((i) => JSON.stringify(i.path)), ['["c","d"]']),
    "具名块 c 下钻到 d");
}
check(layout.buildColumns(parseSmliteDocument("{}").value, core.createView({ id: "v" })).length === 0 &&
  layout.buildColumns(parseSmliteDocument("[]").value, core.createView({ id: "v" })).length === 0,
  "空对象 / 空数组不画方块");
{
  const c = layout.buildColumns(parseSmliteDocument("42").value, core.createView({ id: "v" }));
  check(c.length === 1 && c[0].items.length === 1 && eq(c[0].items[0].path, []) &&
    c[0].items[0].depth === 0 && c[0].items[0].label === "42",
    "根标量：单个方块 path=[]、无子列", JSON.stringify(c[0].items));
}
{
  const doc = parseSmliteDocument('"键😀": 1');
  const item = layout.buildColumns(doc.value, core.createView({ id: "v" }))[0].items[0];
  check(doc.locations.has(JSON.stringify(item.path)) && JSON.stringify(item.path) === '["键😀"]',
    "中文 / emoji 键的 data-path 序列化与 pathKey 逐字符相同");
}

// —— Webview 产物静态闸门（ESM 语法按 module 解析）——
{
  const js = readFileSync(join(EXT, "media", "blockly.js"), "utf-8");
  const html = readFileSync(join(EXT, "media", "blockly.html"), "utf-8");
  const r = spawnSync(process.execPath, ["--check", "--input-type=module"], { input: js, encoding: "utf-8" });
  check(r.status === 0, "media/blockly.js 按 ESM 语法检查通过", r.status === 0 ? "" : (r.stderr || "").split("\n")[0]);
  check(js.includes('from "../src/blockly-core.mjs"') && js.includes('from "./blockly-layout.mjs"'),
    "Webview 直接 import 同一份 core 与布局模块");
  check(js.includes('"data-path"') && js.includes('"data-depth"'), "每个方块输出 data-path / data-depth");
  check(js.includes('post("jump"') && js.includes("core.select(") && js.includes("core.isDimmed("),
    "单击 select / 双击 jump / 同列变暗均走既定链路");
  check(html.includes("script-src {{CSP_SOURCE}} 'nonce-{{NONCE}}'") &&
    html.includes('<script type="module" nonce="{{NONCE}}" src="{{SCRIPT_URI}}"></script>'),
    "CSP nonce + cspSource，module script 带 nonce");
  check(html.indexOf('id="toolbar"') >= 0 && html.indexOf('id="toolbar"') < html.indexOf('<svg id="tree"'),
    "工具栏 / tab 在 SVG 之外");
}

// ==================== 第 5 步：SVG / PNG 导出纯函数 ====================
console.log("\n=== blockly 导出：纯几何 ===");
check(layout.EXPORT_SCALE === 2 && layout.MAX_EXPORT_DIM === 8192,
  "EXPORT_SCALE=2 / 画布上限常量");

{
  const l = layout.computeLayout([1, 1, 1], 200, 300, "LrScroll");
  const b = layout.contentBBox(l, "LrScroll");
  check(b && near(b.x, 0) && near(b.y, 0) && near(b.width, 459.2) && near(b.height, 300),
    "LrScroll 包围盒含横向溢出的全部列", JSON.stringify(b));
  const g = layout.exportGeometry(b);
  check(g.width === 919 && g.height === 600 && g.scale === 2 && g.viewBox === "0 0 459.2 300",
    "2 倍放大：ceil(bbox*2)，viewBox 保持 bbox", JSON.stringify(g));
  const wrapped = layout.wrapExportSvg('<defs></defs><g data-path="[\"a\"]" data-depth="0"></g>', g);
  check(wrapped.startsWith('<svg xmlns="http://www.w3.org/2000/svg"') &&
    wrapped.includes('width="919"') && wrapped.includes('height="600"') &&
    wrapped.includes('viewBox="0 0 459.2 300"') && wrapped.includes('data-path') &&
    wrapped.includes('font-family='), "独立 SVG：xmlns / 宽高 / viewBox / 字体回退 / data-path");
  check(!wrapped.includes("toolbar") && !wrapped.includes("btn-export"), "导出内容不含工具栏");
}
{
  const l = layout.computeLayout([1, 1], 900, 600, "FullScreen");
  const b = layout.contentBBox(l, "FullScreen");
  check(b && near(b.width, 334 * l.k) && near(b.height, 600),
    "FullScreen 包围盒沿用 transform 后结果", JSON.stringify(b));
}
check(layout.exportGeometry({ x: 1, y: 2, width: 0.1, height: 0.1 }).width === 1 &&
  layout.exportGeometry({ x: 1, y: 2, width: 0.1, height: 0.1 }).height === 1,
  "输出像素最小 1px");
check(layout.exportGeometry(null) === null &&
  layout.exportGeometry({ width: 0, height: 5 }) === null &&
  layout.exportGeometry({ width: 1, height: NaN }) === null &&
  layout.wrapExportSvg("<g></g>", null) === "", "空内容守卫");
{
  const js = readFileSync(join(EXT, "media", "blockly.js"), "utf-8");
  const html = readFileSync(join(EXT, "media", "blockly.html"), "utf-8");
  check(html.includes("img-src {{CSP_SOURCE}} data: blob:"), "CSP img-src 含 data: 与 blob:");
  check(html.includes('id="btn-export-svg"') && html.includes('id="btn-export-png"'),
    "两个导出按钮");
  check(js.includes('post("exportSvg"') && js.includes('post("exportPng"') &&
    js.includes('canvas.toDataURL("image/png")') && js.includes('URL.revokeObjectURL'),
    "SVG / PNG 消息与 canvas 链路（含 URL 回收）");
  const r = spawnSync(process.execPath, ["--check", "--input-type=module"], { input: js, encoding: "utf-8" });
  check(r.status === 0, "导出后的 media/blockly.js 仍按 ESM 语法通过", r.status === 0 ? "" : (r.stderr || "").split("\n")[0]);
}

console.log(failed === 0 ? "\nBLOCKLY ALL PASS" : `\n${failed} 项失败`);
process.exit(failed ? 1 : 0);
