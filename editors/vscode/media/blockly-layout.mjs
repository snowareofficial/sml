// blockly 纯布局与列派生：零依赖、Node 可直接测。
// 列宽 180*0.8^c，列间距 10；列内高度严格均分填满，零间隙、无 clamp。
// FullScreen 的基础布局高度取 panelHeight/k，再整体 scale(k)，避免纵向溢出。

export const BASE_WIDTH = 180;
export const WIDTH_FACTOR = 0.8;
export const COLUMN_GAP = 10;
export const MAX_COLUMNS = 128; // 与 smlite 的 MAX_VALUE_DEPTH 对齐

export function columnWidth(c) {
  return BASE_WIDTH * Math.pow(WIDTH_FACTOR, c);
}

export function columnX(c) {
  let x = 0;
  for (let i = 0; i < c; i++) x += columnWidth(i);
  return x + c * COLUMN_GAP;
}

function countOf(n) {
  return Number.isFinite(n) && n > 0 ? Math.max(1, Math.floor(n)) : 0;
}

export function contentWidth(counts) {
  if (!Array.isArray(counts) || counts.length === 0) return 0;
  let w = 0;
  for (let c = 0; c < counts.length; c++) w += columnWidth(c);
  return w + (counts.length - 1) * COLUMN_GAP;
}

/// 几何布局：输入每列节点数、panel 尺寸、模式；输出列/方块矩形、变换 k、内容总宽。
/// Geometry only: counts + panel size + mode → column rects, scale k and total width.
export function computeLayout(counts, panelWidth, panelHeight, mode) {
  const cols = (Array.isArray(counts) ? counts : []).map(countOf);
  const totalWidth = contentWidth(cols);
  const pw = Number.isFinite(panelWidth) ? Math.max(0, panelWidth) : 0;
  const ph = Number.isFinite(panelHeight) ? Math.max(0, panelHeight) : 0;
  let k = 1;
  if (mode === "FullScreen" && totalWidth > 0 && pw > 0) k = pw / totalWidth;
  const baseHeight = mode === "FullScreen" ? ph / k : ph;

  const columns = cols.map((count, c) => {
    const x = columnX(c);
    const width = columnWidth(c);
    const h = count > 0 ? baseHeight / count : 0;
    const blocks = [];
    for (let i = 0; i < count; i++) blocks.push({ x, y: i * h, width, height: h });
    return { index: c, x, width, count, blocks };
  });
  return { k, baseHeight, totalWidth, columns };
}

/// 容器值是否有直接子项（空对象 / 空数组视为无）。｜ Whether a value has direct children.
export function hasChildren(value) {
  if (!value || typeof value !== "object") return false;
  if (value.$t === "obj") {
    return value.$v instanceof Map ? value.$v.size > 0 : Object.keys(value.$v || {}).length > 0;
  }
  if (value.$t === "arr") return Array.isArray(value.$v) && value.$v.length > 0;
  return false;
}

/// 直接子项，按文档顺序；对象用键、数组用下标。｜ Direct children in document order.
export function childrenOf(value, path) {
  if (!value || typeof value !== "object") return [];
  if (value.$t === "obj") {
    if (!(value.$v instanceof Map)) return [];
    return [...value.$v.entries()].map(([key, child]) => ({
      path: path.concat(key), label: String(key), kind: "key", value: child,
      hasChildren: hasChildren(child),
    }));
  }
  if (value.$t === "arr") {
    return (Array.isArray(value.$v) ? value.$v : []).map((child, i) => ({
      path: path.concat(i), label: String(i), kind: "index", value: child,
      hasChildren: hasChildren(child),
    }));
  }
  return [];
}

/// 按路径取值；取不到返回 null。｜ Resolve a path in a tagged value, or null.
export function resolveAt(value, path) {
  let cur = value;
  for (const seg of Array.isArray(path) ? path : []) {
    if (!cur || typeof cur !== "object") return null;
    if (cur.$t === "obj") cur = cur.$v instanceof Map ? cur.$v.get(String(seg)) : undefined;
    else if (cur.$t === "arr") cur = Array.isArray(cur.$v) && Number.isInteger(seg) ? cur.$v[seg] : undefined;
    else return null;
  }
  return cur === undefined ? null : cur;
}

/// 方块显示文本。｜ Display label of a value.
export function labelOf(value) {
  if (value === null) return "null";
  if (typeof value !== "object") return String(value);
  switch (value.$t) {
    case "str": return value.$v;
    case "bool": case "int": case "float": return String(value.$v);
    case "obj": return "{ }";
    case "arr": return "[ ]";
    default: return "";
  }
}

/// 从值与当前视图派生所有可见列：第 0 列是根子项，后续列是上一列选中项的子项。
/// Derive visible columns: column 0 = root children; column n = children of column n-1 selection.
export function buildColumns(value, view) {
  const sel = view && Array.isArray(view.selectedPerColumn) ? view.selectedPerColumn : [];
  const decorate = (items, c) => {
    const selectedPath = Array.isArray(sel[c]) && sel[c].length === c + 1 ? sel[c] : null;
    return { index: c, selectedPath, items: items.map((item) => ({ ...item, depth: c })) };
  };

  if (!value || typeof value !== "object" || (value.$t !== "obj" && value.$t !== "arr")) {
    // 根标量：单个根方块，path=[]，无子列；depth 取列号 0。
    return [decorate([{ path: [], label: labelOf(value), kind: "scalar", value, hasChildren: false }], 0)];
  }
  const first = childrenOf(value, []);
  if (first.length === 0) return []; // 空对象 / 空数组：不画方块

  const columns = [decorate(first, 0)];
  for (let c = 1; c < MAX_COLUMNS; c++) {
    const parentPath = sel[c - 1];
    if (!Array.isArray(parentPath) || parentPath.length !== c) break;
    const children = childrenOf(resolveAt(value, parentPath), parentPath);
    if (children.length === 0) break; // 无子项不产生新列
    columns.push(decorate(children, c));
  }
  return columns;
}

// —— SVG 导出：纯几何，不依赖 DOM ——
export const EXPORT_SCALE = 2;
export const MAX_EXPORT_DIM = 8192;

/// 内容包围盒：LrScroll 含横向溢出全部列；FullScreen 用当前 transform 后的结果。
/// Content bbox: full columns in LrScroll; post-transform result in FullScreen.
export function contentBBox(layout, mode) {
  if (!layout || !Array.isArray(layout.columns)) return null;
  const k = mode === "FullScreen" && Number.isFinite(layout.k) ? layout.k : 1;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const col of layout.columns) {
    for (const b of col.blocks || []) {
      const x = b.x * k, y = b.y * k, w = b.width * k, h = b.height * k;
      if (w <= 0 || h <= 0) continue;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x + w);
      maxY = Math.max(maxY, y + h);
    }
  }
  if (!Number.isFinite(minX) || maxX <= minX || maxY <= minY) return null;
  // 收敛列宽等比缩放带来的浮点尾数，避免导出 viewBox 出现 459.20000000000005。
  const tidy = (v) => Math.round(v * 1e6) / 1e6;
  return { x: tidy(minX), y: tidy(minY), width: tidy(maxX - minX), height: tidy(maxY - minY) };
}

/// bbox → viewBox / 像素尺寸 / 倍率；空内容返回 null。
/// bbox → viewBox, pixel size and scale; null for empty content.
export function exportGeometry(bbox, scale = EXPORT_SCALE) {
  if (!bbox || !Number.isFinite(bbox.width) || !Number.isFinite(bbox.height) ||
      bbox.width <= 0 || bbox.height <= 0) return null;
  const s = Number.isFinite(scale) && scale > 0 ? scale : EXPORT_SCALE;
  return {
    viewBox: `${bbox.x} ${bbox.y} ${bbox.width} ${bbox.height}`,
    width: Math.max(1, Math.ceil(bbox.width * s)),
    height: Math.max(1, Math.ceil(bbox.height * s)),
    scale: s,
  };
}

/// 把 defs + 树 g 包成独立 SVG：补 xmlns、字体回退，重写宽高与 viewBox。
/// Wrap defs + tree into a standalone SVG with xmlns, font fallback and rewritten viewport.
export function wrapExportSvg(inner, geometry) {
  if (!geometry || typeof inner !== "string" || inner.length === 0) return "";
  return '<svg xmlns="http://www.w3.org/2000/svg" ' +
    `width="${geometry.width}" height="${geometry.height}" viewBox="${geometry.viewBox}" ` +
    'font-family="sans-serif, system-ui, Segoe UI, sans-serif">' + inner + '</svg>';
}
