// blockly 视图状态机：纯函数、不可变、零依赖，Node 可直接测。
// 不变量：selectedPerColumn 恒由 path 派生 —— 第 c 列选中项 = path.slice(0, c+1)，长度 = path.length。
// 理由：path / fork / 持久化若各存一份列选择极易漂移；派生可保证永不失配。
// Invariant: selectedPerColumn is always derived from path (column c = path.slice(0, c+1)).

const MODES = new Set(["FullScreen", "LrScroll"]);
const DEFAULT_MODE = "LrScroll";

function isValidPath(p) {
  if (!Array.isArray(p)) return false;
  for (let i = 0; i < p.length; i++) {
    const el = p[i];
    if (typeof el === "string") continue;
    if (typeof el === "number" && Number.isInteger(el) && el >= 0) continue;
    return false;
  }
  return true;
}

function deriveColumns(path) {
  return path.map((_, i) => path.slice(0, i + 1));
}

function pathEq(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function copyView(v) {
  const path = isValidPath(v && v.path) ? v.path.slice() : [];
  const mode = MODES.has(v && v.mode) ? v.mode : DEFAULT_MODE;
  const scrollX = Number.isFinite(v && v.scrollX) ? Math.max(0, v.scrollX) : 0;
  return { id: v.id, path, mode, scrollX, selectedPerColumn: deriveColumns(path) };
}

function copyPanel(p) {
  const s = p && typeof p === "object" ? p : {};
  const views = Array.isArray(s.views) ? s.views : [];
  return {
    version: 1,
    documentUri: typeof s.documentUri === "string" ? s.documentUri : null,
    views: views.filter((v) => v && typeof v === "object" && !Array.isArray(v)).map(copyView),
    activeId: typeof s.activeId === "string" ? s.activeId : null,
  };
}

/// 创建空面板状态。｜ Create an empty panel state.
export function createPanelState() {
  return { version: 1, documentUri: null, views: [], activeId: null };
}

/// 建一个视图；列选择从 path 派生，非法 mode 抛 TypeError。
/// Create a view; column selections are derived from path; invalid mode throws TypeError.
export function createView(opts) {
  const o = opts && typeof opts === "object" ? opts : {};
  const mode = o.mode === undefined ? DEFAULT_MODE : o.mode;
  if (!MODES.has(mode)) throw new TypeError(`invalid blockly mode: ${String(mode)}`);
  const path = isValidPath(o.path) ? o.path.slice() : [];
  const scrollX = Number.isFinite(o.scrollX) ? Math.max(0, o.scrollX) : 0;
  return {
    id: o.id === undefined ? "" : o.id,
    path,
    mode,
    scrollX,
    selectedPerColumn: deriveColumns(path),
  };
}

/// 选中某路径并重算前缀链；越深列自然截断。｜ Select a path and rebuild the prefix chain.
export function select(view, nextPath) {
  if (!isValidPath(nextPath)) {
    throw new TypeError("select: path must be an array of strings or non-negative integers");
  }
  const path = nextPath.slice();
  return { ...view, path, selectedPerColumn: deriveColumns(path) };
}

/// 同列已有别的选中项则为 true。｜ True when another item is selected in the same column.
export function isDimmed(view, nodePath) {
  if (!isValidPath(nodePath) || nodePath.length === 0) return false;
  const col = nodePath.length - 1;
  const sel = view && Array.isArray(view.selectedPerColumn) ? view.selectedPerColumn[col] : null;
  if (!isValidPath(sel) || sel.length === 0) return false;
  return !pathEq(sel, nodePath);
}

/// 切换模式；变化时 scrollX 归零，同模式原样返回。｜ Switch mode; reset scrollX on change.
export function setMode(view, mode) {
  if (!MODES.has(mode)) throw new TypeError(`invalid blockly mode: ${String(mode)}`);
  if (view.mode === mode) return view;
  return { ...view, mode, scrollX: 0 };
}

/// 设置横向位移，负值取 0；非有限数 no-op。｜ Set horizontal scroll; non-finite is a no-op.
export function setScrollX(view, x) {
  if (!Number.isFinite(x)) return view;
  return { ...view, scrollX: Math.max(0, x) };
}

/// 从当前视图复制一个新 tab；原面板不变。｜ Fork the active view into a new tab.
export function fork(panelState, newId) {
  if (typeof newId !== "string" || newId.length === 0) {
    throw new Error("fork: newId must be a non-empty string");
  }
  const out = copyPanel(panelState);
  const active = out.views.find((v) => v.id === out.activeId);
  if (!active) throw new Error("fork: no active view");
  if (out.views.some((v) => v.id === newId)) throw new Error("fork: duplicate id");
  const copy = copyView(active);
  copy.id = newId;
  out.views.push(copy);
  out.activeId = newId;
  return out;
}

/// 激活指定视图；id 不存在则 no-op。｜ Activate a view; unknown id is a no-op.
export function setActive(panelState, id) {
  if (!panelState.views.some((v) => v.id === id)) return panelState;
  const out = copyPanel(panelState);
  out.activeId = id;
  return out;
}

/// 关闭视图；删到 active 时按顺序取下一个，再取上一个。｜ Close a view and pick the neighbouring active tab.
export function closeView(panelState, id) {
  const idx = panelState.views.findIndex((v) => v.id === id);
  if (idx < 0) return panelState;
  const out = copyPanel(panelState);
  out.views.splice(idx, 1);
  if (panelState.activeId === id) {
    out.activeId = out.views[idx]
      ? out.views[idx].id
      : out.views[idx - 1] ? out.views[idx - 1].id : null;
  }
  return out;
}

/// 深拷贝成 JSON 安全的普通对象。｜ Deep-copy into a JSON-safe plain object.
export function serialize(state) {
  return copyPanel(state);
}

/// 容错还原：损坏 / 旧版输入一律回落默认值，永不抛错。
/// Restore tolerantly; malformed or outdated input falls back to defaults and never throws.
export function deserialize(raw) {
  let obj = raw;
  if (typeof obj === "string") {
    try {
      obj = JSON.parse(obj);
    } catch {
      return createPanelState();
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return createPanelState();
  if (obj.version !== undefined && obj.version !== 1) return createPanelState();

  const ids = new Set();
  const views = [];
  for (const item of Array.isArray(obj.views) ? obj.views : []) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    if (typeof item.id !== "string" || item.id.length === 0 || ids.has(item.id)) continue;
    ids.add(item.id);
    views.push(copyView(item));
  }
  const activeId = views.some((v) => v.id === obj.activeId)
    ? obj.activeId
    : views.length ? views[0].id : null;
  return {
    version: 1,
    documentUri: typeof obj.documentUri === "string" ? obj.documentUri : null,
    views,
    activeId,
  };
}
