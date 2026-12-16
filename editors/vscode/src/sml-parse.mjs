// SML 解析桥接层
//
// 直接复用仓库的 JS 实现（js/sml.mjs），保证插件与语言实现**行为一致**：
// 同一份文本，插件报错的地方就是解析器真正报错的地方。
// 该实现零依赖、纯 ESM，可被 VSCode 扩展宿主（Node）直接 import。
//
// 注：JS 实现的契约（`@contract` / `@is` / 默认值填充 / 严格与 loose）**已经支持**
// （早前注释写「契约仅 Rust 支持」，2026-09-18 更正）。因此本桥接层额外提供三件事：
//   - `findDefinition` / `contractHoverMarkdown`：跳转到契约定义、悬浮显示契约展开结果
//   - 语义错误（字段类型/枚举/区间/未声明字段）随解析一起报出，编辑器已能显示
// 唯一已知缺口：**嵌套数组值**（`m: [ [ a ] ]`）此处未验证，见 ../../TODO.md。

// 注：引用的是 `./vendor/sml.mjs`（由 scripts/sync-parser.py 从
// `js/sml.mjs` 复制而来），**不是** `../../../js/sml.mjs`：
// VSIX 只包含扩展目录内的文件，跨目录 import 的模块不会被打进包，
// 装到别的机器上会找不到模块。打包前请运行 sync-parser.py。
import { parseSafe, parseAll, parse, stringify, offsetToPosition, expandIncludePaths } from "./vendor/sml.mjs";

export { parseSafe, parseAll, parse, stringify, offsetToPosition, expandIncludePaths };

/// 从**一行**里取出 `include` / `import` 的目标路径，以及它在**行内的列区间**（0 起）。
///
/// 为什么需要它（而不是 `document.getWordRangeAtPosition`）：那个 API 的字符类不含 `/`、
/// 也不认引号边界 —— `include "conf.d/db.sml"` 只会拿到 `db.sml` 片段，无法定位整条路径，
/// 于是"悬停看目标 / 跳转到被包含文件"都做不准。
///
/// 规则与 JS 解析器内部的 `parseIncludeTargets`（`js/sml.mjs`，**未导出**）保持一致：
///   · 关键字 `include` / `import`，可带 `@` 前缀（`@include`）；
///   · 多目标按**引号外、`{}` 深度 0** 的逗号分隔（挑键 `{ a, b }` 里的逗号不算分隔）；
///   · 路径取引号内（`"a.sml"`）或裸词（`import ui.buttons`、`re:"…"`）；
///   · `import { k } as w in "x.sml"` 的路径在 `in` 之后，同样能取到。
///
/// 返回 `[{ path, col, end, viaImport, regex }]`：
///   · `col` / `end` 是该行内的列区间（指向路径本体，**不含**引号）；
///   · `regex` 为 true 表示 `re:"…"` 形态（正则匹配，不是文件路径，调用方别当文件解析）。
export function parseIncludeTargets(line) {
  const head = /^[\t ]*@?(include|import)[\t ]+([\s\S]*)$/.exec(line);
  if (!head) return [];
  const viaImport = head[1] === "import";
  const rest = head[2];
  const baseCol = line.length - rest.length; // `rest` 在整行里的起始列
  // 按「引号外 && `{}` 深度 0」的逗号切目标
  const parts = [];
  let buf = "", inStr = false, depth = 0, start = 0;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (ch === '"') inStr = !inStr;
    else if (!inStr && ch === "{") depth++;
    else if (!inStr && ch === "}") depth = Math.max(0, depth - 1);
    else if (!inStr && depth === 0 && ch === ",") {
      parts.push([buf, start]);
      buf = "";
      start = i + 1;
      continue;
    }
    buf += ch;
  }
  parts.push([buf, start]);

  const out = [];
  for (const [seg, off] of parts) {
    // `as ns`（命名空间别名）与它的**列区间**：`include "x.sml" as ui.form`、
    // `import { k } as w in "y.sml"`。悬停 / 跳转都要按「光标落在路径上还是别名上」分流，
    // 所以别名也要有自己的区间（此前只报路径，停在 `as ui.base` 上什么都不会出）。
    //
    // ⚠️ 先在**抹掉引号内容**的副本上找 `as`：路径里含 " as " 时（`include "docs/as is.sml"`）
    // 不能把路径内部当成别名。掩码用等长空格，`asM.index` 才能直接当列用。
    const mask = seg.replace(/"[^"]*"/g, (m) => '"' + " ".repeat(Math.max(0, m.length - 2)) + '"');
    const asM = /\bas\s+([A-Za-z0-9_.\-]+)/.exec(mask);
    const ns = asM ? asM[1] : null;
    const nsCol = asM ? baseCol + off + asM.index + (asM[0].length - asM[1].length) : -1;
    const nsEnd = asM ? nsCol + asM[1].length : -1;
    const q = /"([^"]*)"/.exec(seg);
    const before = q ? seg.slice(0, q.index) : seg;
    const isRe = /re:\s*$/.test(before);
    if (q && q[1]) {
      // 引号串：列区间指向引号**内部**
      const col = baseCol + off + q.index + 1;
      out.push({
        path: (isRe ? "re:" : "") + q[1],
        col,
        end: col + q[1].length,
        viaImport,
        regex: isRe,
        ns,
        nsCol,
        nsEnd,
      });
      continue;
    }
    // 裸词（`import ui.buttons` / `re:xxx`）：取到空白/花括号为止
    const w = /([A-Za-z0-9_./\\:\-]+)/.exec(seg);
    if (!w) continue;
    const col = baseCol + off + w.index;
    out.push({
      path: w[1],
      col,
      end: col + w[1].length,
      viaImport,
      regex: /^re:/.test(w[1]),
      ns,
      nsCol,
      nsEnd,
    });
  }
  return out;
}

/// 找出 `ns.rest` 这类**命名空间引用**里的 `ns`（取最长匹配）。
///
/// 判据只有一条硬要求：`ns` 必须是**本文档里 `as ns` 声明过的**命名空间 ——
/// 不做「猜前缀」，否则 `a.b` 这种普通点分键会被误当成跨文件引用。
///
/// 返回 `{ ns, rest }`；不是命名空间引用时返回 `null`。
/// `rest` 可能还有多级（`ui.base.net.region` ⇒ rest = `net.region`），调用方自己决定定位到哪一级。
export function splitNamespacedRef(text, word) {
  if (!word || !String(word).includes(".")) return null;
  const names = new Set();
  for (const line of String(text).split("\n")) {
    for (const t of parseIncludeTargets(line)) if (t.ns) names.add(t.ns);
  }
  if (names.size === 0) return null;
  let best = null;
  for (const ns of names) {
    if (!String(word).startsWith(ns + ".")) continue;
    if (!best || ns.length > best.length) best = ns; // 最长前缀优先
  }
  if (!best) return null;
  return { ns: best, rest: String(word).slice(best.length + 1) };
}

/// 在一份文档里找 `name` 的**定义位置**（片段 / 契约 / 键块 / 键）。
///
/// 用途：光标停在 `ui.base.net` 上时，要知道 `net` 在**被包含的那个文件里**定义在哪。
/// 顺序刻意是「片段 → 契约 → 键块 → 键」：同名时片段/契约更可能是用户想看的那个
/// （它们是「有语义的定义」，键只是数据）。
///
/// 返回 `{ line, col, length, kind }`（行列从 0 起）或 `null`。
export function definitionInText(text, name) {
  if (!name) return null;
  const esc = String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const B = "(?![\\p{L}\\p{N}_.\\-])";
  const u = (p) => new RegExp(p, "u");
  const pats = [
    ["fragment", u("^\\s*@" + esc + B)],
    ["contract", u("^\\s*@contract\\s+" + esc + B)],
    ["block", u("^\\s*" + esc + B + "\\s*\\{")],
    ["key", u("^\\s*" + esc + B + "\\s*:")],
  ];
  const lines = String(text).split("\n");
  for (const [kind, re] of pats) {
    for (let i = 0; i < lines.length; i++) {
      if (!re.test(lines[i])) continue;
      const col = lines[i].indexOf(name);
      return { line: i, col: col < 0 ? 0 : col, length: name.length, kind };
    }
  }
  return null;
}

/// 命名空间别名的悬浮内容：这个 `ns` 下面**实际有哪些键**。
///
/// 为什么要真解析一遍：`as ns` 的价值就是「里面的键都收在 ns 下」，而用户最想知道的
/// 是「到底有几个、叫什么」。抄一遍被包含文件的顶层键是不准的（子文件自己的 include、
/// 部分引用 `{ k }`、以及 ns 里可能本来就有的本地键都会影响结果）。
export function namespaceHoverMarkdown(text, nsPath, files, fallbackKeys) {
  const out = ["**命名空间 `" + nsPath + "`**　（由 `as` 引入）", ""];
  let r = null;
  try {
    r = parseSafe(text, files ? { files } : undefined);
  } catch {
    r = null;
  }
  let cur = r && r.ok ? r.value : undefined;
  for (const p of String(nsPath).split(".").filter(Boolean)) {
    if (cur && typeof cur === "object" && !Array.isArray(cur)) cur = cur[p];
    else { cur = undefined; break; }
  }
  if (cur !== undefined && cur !== null && typeof cur === "object" && !Array.isArray(cur)) {
    const keys = Object.keys(cur);
    out.push(
      keys.length
        ? "**该命名空间下的键**（" + keys.length + "）：" + keys.slice(0, 15).join("、") +
          (keys.length > 15 ? " …" : "")
        : "_该命名空间下没有数据键_（被包含的文件只定义了契约 / 片段）"
    );
  } else if (cur !== undefined && cur !== null) {
    out.push("该路径的值不是对象：" + JSON.stringify(cur).slice(0, 120));
  } else {
    // 解析出不来值（文档本身有错，如某个 include 目标缺失）时**不许只说「取不到」**：
    // 退回「被包含文件里出现的键」这个近似值，并标明它是近似 —— 写文档时这仍然有用。
    out.push("_取不到该命名空间的值_：文档当前没通过校验（或这个 `as` 没生效）—— 先修好上面的错误。");
    if (fallbackKeys && fallbackKeys.length) {
      out.push(
        "",
        "**被包含文件的键**（解析失败时的近似，按行首 `键:` 扫得）：" +
          fallbackKeys.slice(0, 15).join("、") +
          (fallbackKeys.length > 15 ? " …" : "")
      );
    }
  }
  out.push("", "F12 可跳到被包含文件的**定义**；`" + nsPath + ".某键` 上也可 F12。");
  return out.join("\n");
}

/// 解析文本，产出编辑器可用的诊断列表。
/// 返回 [{ line, col, message, severity }]，line/col 从 0 起。
///
/// ⚠️ `opts.files` 是**必需**的（调用方给）：JS 解析器把 `include` 目标查到这张表里
/// （`files[路径]`），查不到就报 `E-INCLUDE-001「include 目标未找到」`。
/// 扩展此前只传文本 ⇒ **凡是用 include 的文档在编辑器里整行标红**（用户实测：
/// `examples/advanced.sml` 的 include/import 行全红，而命令行/Rust 侧一切正常）。
/// 文件表由宿主读盘提供（见 extension.js 的 `buildFilesMap`）。
/// 解析失败且解析器**没给位置**时，按错误消息点名的指令反查行号。
///
/// 退到 `{line:0,col:0}` 是错的：文档首行常是注释，而诊断会把范围拉到行尾 ⇒
/// 用户看到「注释整行标红」，完全不知道真正的错误在哪。优先找错误消息里出现的
/// `@指令` 在正文（跳过注释）里的首次出现；找不到再退到第一条正文非空行。
function fallbackErrorPosition(text, error) {
  const lines = String(text).split("\n");
  const isCode = (l) => l.trim() !== "" && !l.trimStart().startsWith("#");
  for (const m of String(error || "").matchAll(/@[A-Za-z][\w.\-]*/g)) {
    const i = lines.findIndex((l) => isCode(l) && l.includes(m[0]));
    if (i >= 0) return { line: i, col: Math.max(0, lines[i].indexOf(m[0])) };
  }
  const i = lines.findIndex(isCode);
  if (i >= 0) return { line: i, col: Math.max(0, lines[i].search(/\S/)) };
  return { line: 0, col: 0 };
}

export function diagnose(text, opts) {
  const r = parseAll(text, opts);
  if (r.ok) return [];
  return r.errors.map((err) => {
    const pos = err.pos != null ? offsetToPosition(text, err.pos) : fallbackErrorPosition(text, err.message);
    const lineText = (text.split("\n")[pos.line] ?? "");
    return {
      line: pos.line,
      col: pos.col,
      endCol: lineText.length,
      message: err.message,
      severity: "error",
    };
  });
}

// SML 标识符可含中文（如契约名 `受理人`），故收集函数一律用 Unicode 感知正则：
// `[\p{L}_]` 匹配任意语言的字母或下划线，`[\p{L}\p{N}_.\-]` 含字母/数字/点/连字符。
// 仅用 `[A-Za-z_][\w.-]*` 会把中文契约名整个漏掉，导致补全/高亮/跳转全部失效。

/// 收集文档中出现过的契约名（供补全）
export function collectContractNames(text) {
  const names = new Set();
  const re = /@contract\s+([\p{L}_][\p{L}\p{N}_.\-]*)/gu;
  let m;
  while ((m = re.exec(text)) !== null) names.add(m[1]);
  return [...names];
}

/// 官方指令名：写作 `@xxx` 但**不是**片段定义，收集与跳转都要排除。
///
/// 原实现只排了 4 个（contract / is / version / include），于是 `@when $env.X { }`、
/// `@for`、`@feature`、`@type name: X { }` 会被当成片段名收进补全列表 ——
/// 补全里冒出根本不存在的片段。这里列全，并让收集与跳转共用这一份名单。
const RESERVED_DIRECTIVES = new Set([
  "contract",
  "is",
  "type",
  "version",
  "feature",
  "when",
  "for",
  "include",
  "import",
  "requires",
  "weakbind",
  "weakdata",
  "weakdoc",
]);

/// 收集文档中出现过的片段名（供补全）
export function collectFragmentNames(text) {
  const names = new Set();
  const re = /@([\p{L}_][\p{L}\p{N}_.\-]*)\s*\{/gu;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (!RESERVED_DIRECTIVES.has(m[1])) names.add(m[1]);
  }
  return [...names];
}

/// 查找定义位置（供「跳转到定义」）。
///
/// - `kind === "contract"`：找 `@contract Name`（对应 `@is Name` 的跳转）
/// - `kind === "fragment"`：找 `@Name { }`（对应 `&Name` 的跳转）
/// - `kind === "type"`：找 `@type name: Name`（对应契约字段类型位的跳转，
///   如 `编号: 规则编号` 里的 `规则编号`）
///
/// 返回 `{ line, col, length }`（行列从 0 起，`length` 为名字长度）或 `null`。
/// 名字用 `\p{L}` 系列匹配，**中文契约名/片段名/类型名同样可跳**（与收集函数保持一致）。
export function findDefinition(text, name, kind = "contract") {
  if (!name) return null;
  if (kind === "fragment" && RESERVED_DIRECTIVES.has(name)) return null;
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // `@` 只在**词首**才是标记：词中的 `@` 是普通字符（如邮箱 `a@b.c`），
  // 故用后顾断言排除「前面还是词字符」的情况，避免把邮箱当指令。
  const NOT_WORD = "(?<![\\p{L}\\p{N}_.\\-])";
  const TAIL = "(?![\\p{L}\\p{N}_.\\-])";
  // ⚠️ `@type name: X` 只有带 `name:` 的形式才是指令（`@type { }` 是名为 type 的片段，
  // 与 Rust 实现同一边界），故 type 分支把 `name:` 写进正则，不靠 `@` 单独判断。
  const re =
    kind === "fragment"
      ? new RegExp(`${NOT_WORD}@${esc}${TAIL}`, "u")
      : kind === "type"
      ? new RegExp(`@type\\s+name:\\s*(${esc})${TAIL}`, "u")
      : new RegExp(`${NOT_WORD}@contract\\s+(${esc})${TAIL}`, "u");
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i]);
    if (!m) continue;
    const len = kind === "fragment" ? name.length : m[1].length;
    return { line: i, col: m.index + m[0].length - len, length: len };
  }
  return null;
}

/// 在文本里找 `term` 的**字面**出现位置（编辑器「特别高亮」用）。
///
/// 不按正则解释 —— 用户选中 `(`、`*`、`[` 这类字符时也必须按字面找，
/// 否则轻则少命中、重则抛异常。返回 `[{ line, col, length }]`（行列从 0 起）。
///
/// 选项：`caseSensitive`（默认 true）、`wholeWord`（默认 false）、`max`（默认 20000，超出即停）。
/// 放在本模块而非 `extension.js`，是为了**能脱离 VSCode 用 node 直接测**（与悬浮/跳转同一理由）。
export function findOccurrences(text, term, options = {}) {
  const { caseSensitive = true, wholeWord = false, max = 20000 } = options;
  const out = [];
  if (!text || !term) return out;
  const hay = caseSensitive ? text : text.toLowerCase();
  const needle = caseSensitive ? term : term.toLowerCase();

  // 行首表：一次扫完，之后二分定位 —— 比每个命中都重新数换行快得多（大文件下差一个量级）
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  const pos = (idx) => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= idx) lo = mid;
      else hi = mid - 1;
    }
    return { line: lo, col: idx - starts[lo] };
  };
  // 词边界用「SML 标识符字符集」判：字母（含中文）/数字/_/./-/@/&
  const isWordChar = (ch) => ch !== undefined && /[\p{L}\p{N}_.\-@&]/u.test(ch);

  let i = 0;
  while (out.length < max) {
    const k = hay.indexOf(needle, i);
    if (k < 0) break;
    i = k + Math.max(1, needle.length);   // 空串已在上面挡掉，这里保证前进
    if (wholeWord && (isWordChar(text[k - 1]) || isWordChar(text[k + term.length]))) continue;
    const { line, col } = pos(k);
    out.push({ line, col, length: term.length });
  }
  return out;
}

/// 可被「特殊颜色」识别的语法单元种类。
///
/// 为什么需要这个：给一个词上色，如果只按**字面**匹配，那么一个普通的 `active`
/// 会被染到程序里所有 `active` 上（包括注释、字符串、无关的键）。SML 的「单元」是
/// **语法位置**的概念 —— 同一个词出现在不同位置含义不同。所以特殊颜色要么按单元着色
/// （只染语法位置），要么用户明确选择「按普通词着色」（text）。
export const UNIT_KINDS = ["contract", "fragment", "type", "key", "directive", "text"];

/// 判定 `name` 在本文档里是哪种语法单元（按具体度排序，取最具体的那个）。
///
/// 顺序：契约 > 片段 > 类型 > 指令 > 键。都不是则返回 `null`
/// （由调用方决定是否退化为「普通词」）。中文名同样适用。
export function detectUnitKind(text, name) {
  if (!name) return null;
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const B = "(?![\\p{L}\\p{N}_.\\-])";
  const u = (p) => new RegExp(p, "u");
  const lines = text.split("\n");
  const any = (re) => lines.some((l) => re.test(l));
  if (any(u("^\\s*@contract\\s+" + esc + B)) || any(u("^\\s*@is\\s+" + esc + B)) ||
      any(u("^\\s*" + esc + "\\s+[^\\s{}]+\\s*\\{"))) return "contract";
  if (any(u("^\\s*@" + esc + "\\s*\\{")) || any(u("&" + esc + B))) return "fragment";
  if (any(u("^\\s*@type\\s+name:\\s*" + esc + B))) return "type";
  if (any(u("^\\s*@" + esc + B)) || any(u("^\\s*@feature\\s+(?:enable|disable)\\s+" + esc + B))) return "directive";
  if (any(u("^\\s*" + esc + "\\s*:"))) return "key";
  return null;
}

/// 找出 `name` 作为**某种语法单元**出现的位置（供「特殊颜色」按单元着色）。
///
/// 与 `findOccurrences`（字面匹配）的区别：这里只认语法位置，例如
/// `contract` 只染 `@contract X` / `@is X` / `X 块名 {`，不会染注释或字符串里的同名文字。
/// `text` 退化为字面匹配（用户明确选择「按普通词着色」时用）。
///
/// 返回 `[{ line, col, length }]`（行列从 0 起），最多 `max` 条。
export function findUnitOccurrences(text, name, unit = "text", max = 20000) {
  if (!name) return [];
  if (!unit || unit === "text") return findOccurrences(text, name, { wholeWord: true, max });
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const B = "(?![\\p{L}\\p{N}_.\\-])";
  // 可选的**命名空间前缀**（`ui.base.`）—— 上面的单元正则一律行首锚定，
  // 因此 `@is ui.base.Service`、`ui.base.net.region:` 这类引用一个都匹配不上：
  // 用户给 `Service` 配的特殊颜色，在**通过 `as ns` 引用它的地方**就整片不生效
  // （只有被包含文件里的定义处有颜色）。前缀写成非捕获组，光标的着色区间仍由
  // 「与 name 等长的那一组」决定，不受影响。
  const NSP = "(?:[\\p{L}\\p{N}_\\-]+\\.)*";
  const pats = {
    contract: [
      "^\\s*@contract\\s+" + NSP + "(" + esc + ")" + B,     // 定义处（带前缀=引用别名）
      "^\\s*@is\\s+" + NSP + "(" + esc + ")" + B,           // 用法
      "^\\s*" + NSP + "(" + esc + ")\\s+[^\\s{}]+\\s*\\{",  // 块级类型标注 `<契约名> 块名 {`
    ],
    fragment: [
      "^\\s*@(" + esc + ")\\s*\\{",                         // 定义处 `@base {`（定义处不带前缀）
      "&" + NSP + "(" + esc + ")" + B,                      // 引用 `&base` / `&ui.base.base`
    ],
    type: [
      "^\\s*@type\\s+name:\\s*(" + esc + ")" + B,           // 定义处
      "^\\s*[^\\s:{}]+\\s*:\\s*" + NSP + "(" + esc + ")" + B, // 契约字段的类型位
    ],
    key: ["^(\\s*)" + NSP + "(" + esc + ")\\s*:"],          // 数据区键名（`ui.base.net.region:` 也能命中）
    directive: ["^\\s*@(" + esc + ")" + B],
  }[unit];
  if (!pats) return findOccurrences(text, name, { wholeWord: true, max });
  const lines = text.split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const p of pats) {
      const re = new RegExp(p, "gu");
      let m;
      // 一行里同一模式可能多次（如 `&a &a`），逐个取
      while ((m = re.exec(line)) !== null) {
        if (m[0].length === 0) { re.lastIndex++; continue; }
        // 抓取组：优先取含名字那一组（各组都试，取与 name 等长的那个）
        let col = -1;
        for (let g = m.length - 1; g >= 1; g--) {
          if (m[g] === name) { col = m.index + m[0].lastIndexOf(m[g]); break; }
        }
        if (col < 0) col = m.index + (m[0].length - name.length);
        out.push({ line: i, col, length: name.length });
        if (out.length >= max) return out;
      }
    }
  }
  // 去重（同一位置可能被两条模式同时命中）
  const seen = new Set();
  return out.filter((r) => {
    const k = r.line + ":" + r.col;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/// 收集 @type 声明的自定义类型名（供契约字段的类型位补全）
///
/// `@type name: 手机号 { ... }` -> "手机号"
export function collectTypeNames(text) {
  const names = new Set();
  const re = /@type\s+name:\s*([^\s{]+)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const n = m[1];
    // 排除 `name` 关键字本身被误当作类型名（如 `@type name: { }` 的残缺写法）
    if (n && n !== "name") names.add(n);
  }
  return [...names];
}

/// 定位 `@type name: X { ... }` 的**声明体**（纯文本括号配对，与 `contractDeclaration` 同法）。
///
/// 返回 `{ line, col, length, body: string[] }` 或 `null`：
/// `line/col/length` 指向类型名（供 hover 定位），`body` 是花括号内的原始行（已 trim）。
///
/// 只认 `name:` 形式 —— `@type { }` 是名为 type 的片段，与 Rust 实现同一边界。
export function typeDeclaration(text, name) {
  if (!name) return null;
  const lines = text.split("\n");
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const head = new RegExp(`^\\s*@type\\s+name:\\s*(${esc})(?![\\p{L}\\p{N}_.\\-])`, "u");
  for (let i = 0; i < lines.length; i++) {
    const m = head.exec(lines[i]);
    if (!m) continue;
    const col = m[0].length - m[1].length;
    const body = [];
    let depth = 0;
    let started = false;
    for (let j = i; j < lines.length; j++) {
      const line = lines[j];
      for (const ch of line) {
        if (ch === "{") { depth++; started = true; }
        else if (ch === "}") depth--;
      }
      if (j > i || started) {
        // 首行只取 `{` 之后的部分；末行去掉收尾的 `}`
        const t2 = j === i ? line.slice(line.indexOf("{") + 1) : line;
        const piece = depth === 0 ? t2.slice(0, t2.lastIndexOf("}")) : t2;
        if (piece.trim() !== "") body.push(piece.trim());
      }
      if (started && depth <= 0) break;
    }
    return { line: i, col, length: m[1].length, body };
  }
  return null;
}

/// 把 `@type` 的模式体渲染成一行**可读签名**（尽力而为）。
///
/// 例如（见 `examples/deep-security.sml` 的 `规则编号`）：
///   序列: [ { 字面: "DS-" } { 名: 层, 任一: [ NET IDC APP DAT EGR ] } … ]
///   ⇒ `DS- <层: NET|IDC|APP|DAT|EGR> - <序号: 数字×4>`
///
/// 渲染不出来（写法太花 / 有嵌套分组）时**返回 null**，由调用方退回显示原文 ——
/// 宁可不显示签名，也不显示一条错的签名。
function patternSignature(body) {
  if (!body || !body.length) return null;
  // 行尾注释：`#` 前须有空白，避免吃掉 `{ 字面: "#" }` 里的井号
  const src = body.join(" ").replace(/\s+#[^\n]*/g, "").replace(/\s+/g, " ").trim();
  const groups = [...src.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1].trim());
  if (!groups.length) return null;
  // ⚠️ 嵌套括号 ⇒ 结构不是扁平的，**绝不**按扁平渲染。
  // 反例：序列: [ { 组: [ { 类: 数字 } ] } ] —— 扁平提取只会拿到最内层 `{ 类: 数字 }`，
  // 于是签名渲染成 `<数字>`，**把一条嵌套规则说成了一条简单规则**（错得比不显示更糟）。
  // 判据：正文里的 `{` 总数必须等于抽出的扁平组数，不等即说明有嵌套 ⇒ 退回原文。
  if ((src.match(/\{/g) || []).length !== groups.length) return null;

  const unq = (s) => (s == null ? null : String(s).replace(/^"(.*)"$/, "$1"));
  const parts = [];
  for (const grp of groups) {
    const kv = {};
    // 键: 值 —— 值可能是引号串 / 内联数组 / 裸词
    const KV = /([\p{L}\p{N}_.\-]+)\s*:\s*("(?:[^"\\]|\\.)*"|\[[^\]]*\]|[^\s,]+)/gu;
    let m;
    while ((m = KV.exec(grp)) !== null) kv[m[1]] = m[2];
    const pick = (...names) => {
      for (const n of names) if (kv[n] !== undefined) return kv[n];
      return null;
    };
    const nm = unq(pick("名", "name"));
    const times = unq(pick("次", "times", "repeat"));
    const lo = unq(pick("最小", "min"));
    const hi = unq(pick("最大", "max"));
    const head = nm ? nm + ": " : "";
    let suffix = "";
    if (times) suffix = "×" + times;
    else if (lo != null || hi != null) suffix = "×" + (lo != null ? lo : "0") + ".." + (hi != null ? hi : "∞");

    const lit = unq(pick("字面", "lit", "literal"));
    if (lit != null) { parts.push(lit); continue; }
    const use = unq(pick("用", "use"));
    if (use != null) { parts.push(nm ? `<${head}${use}>` : use); continue; }
    const cls = unq(pick("类", "class"));
    if (cls != null) { parts.push(`<${head}${cls}${suffix}>`); continue; }
    const alt = unq(pick("任一", "alt", "any-of"));
    if (alt != null) {
      const alts = alt.replace(/[[\]]/g, " ").trim().split(/\s+/).filter(Boolean).join("|");
      parts.push(`<${head}${alts}>`);
      continue;
    }
    const until = unq(pick("直到", "until"));
    if (until != null) { parts.push(`…直到 ${until}`); continue; }
    const rx = unq(pick("正则", "regex", "re"));
    if (rx != null) { parts.push(nm ? `<${head}/${rx}/>` : `/${rx}/`); continue; }
    if (pick("可选", "optional") != null) { parts.push(nm ? `<${nm}?>` : "?"); continue; }
    return null; // 组 / 序列（嵌套结构）渲染不了：整条退回原文
  }
  return parts.length ? parts.join(" ") : null;
}

/// `@type` 类型的悬浮：签名 + 原文 + 一句「在哪校验」。
export function typeHoverMarkdown(text, name) {
  const decl = typeDeclaration(text, name);
  if (!decl) return null;
  const out = ["**自定义类型 `" + name + "`**　（`@type` 模式，第 " + (decl.line + 1) + " 行）", ""];
  const sig = patternSignature(decl.body);
  if (sig) {
    out.push("**匹配签名**：`" + sig + "`");
    out.push("");
  }
  out.push("```sml");
  out.push("@type name: " + name + " {");
  for (const b of decl.body) out.push("    " + b);
  out.push("}");
  out.push("```");
  out.push("");
  out.push("值在**解析期**按该模式全文匹配：不符即报 `E-CONTRACT-009`（编辑器里会出红字）。F12 可跳到声明处。");
  return out.join("\n");
}

/// 契约字段的类型若是一个 `@type` 声明的类型，返回它的签名；否则 `null`。
function typeSignatureOf(text, typeName) {
  if (!typeName) return null;
  if (!collectTypeNames(text).includes(typeName)) return null;
  const d = typeDeclaration(text, typeName);
  return d ? patternSignature(d.body) : null;
}

/// 定位块级类型标注里**每个契约词**的位置（供语义高亮）。
///
/// grammar 无法知道哪些名字是契约名（那是语义），故由扩展按已定义的契约名
/// 反查并用 decorations 上色。
///
/// 判定与解析器同一条：**从首词起连续命中契约表的词都是契约词**，第一个未命中的
/// 词是块名（`A B C item { }` 的 A / B / C 都是契约，`item` 不是）；featag 项
/// （`!t` / `!t[4],`）穿插在契约词之间时跳过、不中断。
///
/// 「行首只有一个词就接 `{`」（`A { }`）按位置分：
///   · **数组里** —— 无名裸块，契约确实应用了（解析结果带 `__type`）⇒ 要涂；
///   · **键位置** —— 那只是「键 A + 匿名块」，`{` 前没有裸块头，契约**没**应用 ⇒ 不涂。
///   故这里维护一个数组深度（剥掉引号与 `#` 注释后数 `[` / `]`），只看行首那一刻的深度。
///
/// 返回 [{ line, col, length, name }]，line/col 从 0 起。
export function findAnnotatedBlocks(text, contractNames) {
  const set = new Set(contractNames || []);
  if (set.size === 0) return [];
  const out = [];
  const lines = text.split("\n");
  let arrayDepth = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const depthHere = arrayDepth; // 本行**开头**是否已在数组里
    for (const ch of stripQuotesAndComment(line)) {
      if (ch === "[") arrayDepth++;
      else if (ch === "]" && arrayDepth > 0) arrayDepth--;
    }
    // 块头：行首一串词 + `{`；第二、第三个捕获组为空表示「只有一个词」
    const m = /^(\s*)([^\s:{}]+)((?:\s+[^\s{}]+)*)\s*\{/.exec(line);
    if (!m) continue;
    if (m[2].startsWith("@")) continue; // 指令 / 片段定义不是类型标注
    if (!set.has(m[2])) continue;
    if (m[3].trim() === "" && depthHere === 0) continue; // 键位置的 `A {`：只有键，没有契约
    const head = line.slice(0, m[0].lastIndexOf("{"));
    const wordRe = /[^\s]+/g;
    let w;
    while ((w = wordRe.exec(head)) !== null) {
      const raw = w[0];
      if (raw.startsWith("!")) continue; // featag 项，不是契约词
      const word = raw.replace(/,+$/, ""); // `B,` 的逗号是分段符
      if (!word) continue;
      if (!set.has(word)) break; // 第一个未命中契约表的词 = 块名，其后一律不涂
      out.push({ line: i, col: w.index, length: word.length, name: word });
    }
  }
  return out;
}

/// 某个偏移落在哪种**声明体**里：`"contract"` / `"type"` / `"weakbind"`，都不在则 `null`。
///
/// 为什么必须分：声明体里 `字段: X` 的 X 是**类型位** —— 可以是另一个契约
/// （组合，`address: Address`）或 `@type` 声明的类型；数据块里同样的写法是
/// **值位** —— 只能字面量、片段引用或块。补全混在一起时，数据块里会冒出
/// 「契约名」这种写下来只是裸词字符串的候选，而真正需要组合的地方反而没有。
///
/// 判据只看结构：行首指令头之后第一个 `{`，再用引号 / 注释感知的括号配对找闭合。
export function declBodyKind(text, offset) {
  const head = /^[ \t]*@(contract|type|weakbind)\b[^{]*\{/gm;
  let m;
  while ((m = head.exec(text)) !== null) {
    const open = text.indexOf("{", m.index);
    if (open < 0) continue;
    const close = matchBrace(text, open);
    if (offset > open && offset <= close) return m[1];
    if (close > m.index) head.lastIndex = close + 1; // 跳过整块：体里的 `{` 不是新声明头
  }
  return null;
}

/// 从 `open`（`{` 的下标）找配对的 `}`；引号与 `#` 注释里的括号不算，未闭合返回 `text.length`。
function matchBrace(text, open) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === "#") {
      const nl = text.indexOf("\n", i);
      if (nl < 0) return text.length;
      i = nl;
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return text.length;
}

/// 剥掉引号内容与 `#` 行尾注释，只留结构字符（数括号用；与库的 `strip_line_comment` 同口径）。
function stripQuotesAndComment(line) {
  let out = "";
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === "#") break;
    out += c;
  }
  return out;
}

/// 解析契约里**一行字段声明**的规格（类型 + 修饰符 + 行尾说明）。
///
/// 支持的写法（与教科书第 5 章一致）：
///   `host: str`、`port: int default 5432 min 1 max 65535`、`tags: [str] optional`、
///   `status: enum [ active standby ]`、`mode: enum(active, disabled) default active`、
///   `address: Address`（组合：类型是另一个契约名）、`?` 等价 `optional`。
/// 行尾 `# ...` 视为**字段说明**（hover 里直接展示 —— 这是 SML 里"字段文档"的写法）。
///
/// 返回 `{ name, type, enum, default, min, max, optional, required, comment, col, length }` 或 `null`。
export function parseContractField(rawLine) {
  // ⚠️ 必须先去掉行尾 `\r`（CRLF）；否则 `#.*$` 因 `.` 不匹配 `\r` 而失配，
  // 行尾注释剥不掉，后面的 `(.*)$` 也跟着整条失配 —— 表现是「契约字段一个都解析不出来」。
  rawLine = String(rawLine).replace(/\r+$/, "");
  const noComment = rawLine.replace(/(^|[^"\\])#.*$/, "$1");
  const m = /^\s*([^\s:#]+)\s*:\s*(.*)$/.exec(noComment);
  if (!m) return null;
  const name = m[1];
  if (name.startsWith("@")) return null;
  let rest = m[2].trim();
  const hash = rawLine.indexOf("#");
  const comment = hash >= 0 ? rawLine.slice(hash + 1).trim() : null;

  const out = { name, type: null, enum: null, default: null, min: null, max: null, optional: false, required: false, comment, col: rawLine.indexOf(name), length: name.length };
  // enum(...) / enum [...]
  const em = /^enum\s*[([]([^)\]]*)[)\]]/.exec(rest);
  if (em) {
    out.enum = em[1].split(/[,\s]+/).filter(Boolean);
    rest = rest.slice(em[0].length).trim();
  }
  const MOD = "(?:min|max|optional|required|enum)\\b";
  const dm = new RegExp("\\bdefault\\s+(.+?)(?=\\s+" + MOD + "|$)").exec(rest);
  if (dm) {
    out.default = dm[1].trim();
    rest = rest.replace(dm[0], " ");
  }
  const mm = /\bmin\s+(-?[\d.]+)/.exec(rest);
  if (mm) { out.min = mm[1]; rest = rest.replace(mm[0], " "); }
  const xm = /\bmax\s+(-?[\d.]+)/.exec(rest);
  if (xm) { out.max = xm[1]; rest = rest.replace(xm[0], " "); }
  if (/\boptional\b|\?/.test(rest)) out.optional = true;
  if (/\brequired\b/.test(rest)) out.required = true;
  rest = rest.replace(/\b(optional|required)\b/g, " ").replace(/\?/g, " ").trim();
  out.type = rest.split(/\s+/)[0] || null;
  // `default` 自动视为可选（与教科书第 5 章一致）
  if (out.default !== null) out.optional = true;
  return out;
}

/// 取某个契约的**全部字段**（含各自的行号，供「字段悬浮 / 跳到字段定义」用）。
///
/// 返回 `[{ ...parseContractField 的字段, line }]`；契约不存在时返回 `[]`。
export function contractFields(text, contractName) {
  const decl = contractDeclaration(text, contractName);
  if (!decl) return [];
  const lines = text.split("\n");
  const out = [];
  let depth = 0;
  let started = false;
  for (let i = decl.line; i < lines.length; i++) {
    const { open, close } = bracesOf(lines[i]);
    if (!started) {
      started = true;
      depth = open - close;
    } else {
      if (depth + open - close === 0 && close > 0) break;   // 契约结束
      depth += open - close;
    }
    const raw = i === decl.line ? lines[i].slice(lines[i].indexOf("{") + 1) : lines[i];
    if (i === decl.line && !raw.trim()) continue;
    const f = parseContractField(raw);
    if (f) out.push({ ...f, line: i });
  }
  return out;
}

/// 从 `line`（一个块的声明行）起按花括号配对找到收尾行；找不到返回 -1。
function matchingCloseLine(text, line) {
  const lines = text.split("\n");
  let depth = 0;
  for (let i = line; i < lines.length; i++) {
    const { open, close } = bracesOf(lines[i]);
    depth += open - close;
    if (i > line || open > 0) {
      if (depth <= 0) return i;
    }
  }
  return -1;
}

/// 判断 `line` 落在哪个**契约声明体**内；返回 `{ name, startLine, endLine }` 或 `null`。
export function contractAtLine(text, line) {
  for (const name of collectContractNames(text)) {
    const d = contractDeclaration(text, name);
    if (!d || line < d.line) continue;
    const end = matchingCloseLine(text, d.line);
    if (end >= 0 && line <= end) return { name, startLine: d.line, endLine: end };
  }
  return null;
}

/// 找**光标所在（最内层）的块**：返回 `{ line, end }`（`line` 是块声明行，`end` 是收尾行）。
///
/// ⚠️ 别拿光标行直接喂 `blockPath` —— 它要求的是**块声明行**，喂键行会返回 null。
/// （这正是此前的坑：数据区那一支永远取不到契约，于是字段悬浮只在声明处生效。）
export function enclosingBlock(text, line) {
  const lines = text.split("\n");
  let best = null;
  for (let i = 0; i < line && i < lines.length; i++) {
    if (!blockDeclOf(lines[i])) continue;
    const end = matchingCloseLine(text, i);
    if (end >= line && (!best || i > best.line)) best = { line: i, end };
  }
  return best;
}

/// 找某个块**应用的契约名列表**（任务 F：主源改读契约映射，支持多名）。
///
/// 主源：解析时带 `traceContracts`，从 `contractMap` 按块路径查名字（`{ key }` 段）；
/// 兜底：映射取不到（文档解析失败 / 该块无记录）时走**原正则**（逐字保留旧逻辑）——
/// 块声明行 `契约名 块名 {`，或块内首个 `@is X` / `@is type(X)`。
export function contractNamesAtBlock(text, line, contractNames) {
  const info = blockPath(text, line);
  if (info) {
    const r = parseSafe(text, { traceContracts: true });
    if (r.ok && r.value && Array.isArray(r.value.contractMap)) {
      const segs = info.path.map((k) => ({ key: k }));
      for (const e of r.value.contractMap) {
        if (e.path.length === segs.length
            && e.path.every((s, idx) => s.index === undefined && s.key === segs[idx].key)
            && e.names.length) {
          return e.names.slice();
        }
      }
    }
    // 兜底：原正则（旧逻辑逐字保留）
    if (info.contractFromHead && (contractNames || []).includes(info.contractFromHead)) {
      return [info.contractFromHead];
    }
    const lines = text.split("\n");
    const end = info.closeLine >= 0 ? info.closeLine : line + 1;
    for (let i = line + 1; i < end; i++) {
      const m = /^\s*@is\s+(?:type\(\s*)?([^\s{)]+)/.exec(lines[i]);
      if (m) return [m[1]];
    }
  }
  return [];
}

/// 找某个块**应用的契约名**（单个，向后兼容入口）：主源走契约映射，取不到走正则兜底。
/// 多契约（`@is A, B`）时返回列表首个；要列全部请用 `contractNamesAtBlock`。
export function contractOfBlock(text, line, contractNames) {
  const names = contractNamesAtBlock(text, line, contractNames);
  return names.length ? names[0] : null;
}

/// 把字段规格渲染成悬浮文本。`usage` 是「用在哪 / 当前值」这一段的补充说明。
/// `typeSig`：字段类型若是 `@type` 声明的自定义模式，这里给出它的一行签名。
function renderField(f, contractName, usage, typeSig) {
  const out = ["**字段 `" + f.name + "`**" + (contractName ? "　（契约 `" + contractName + "`）" : "")];
  const meta = [];
  if (f.type) meta.push("类型 `" + f.type + "`" + (typeSig ? "（自定义模式）" : ""));
  if (f.enum) meta.push("枚举 " + f.enum.map((v) => "`" + v + "`").join(" / "));
  if (f.default !== null) meta.push("默认 `" + f.default + "`");
  if (f.min !== null || f.max !== null) meta.push("范围 " + (f.min !== null ? f.min : "−∞") + " – " + (f.max !== null ? f.max : "+∞"));
  meta.push(f.required ? "必填" : f.optional ? "可选" : "必填（默认）");
  out.push("");
  out.push(meta.join("　·　"));
  // 类型是 @type 自定义模式时，把它的匹配签名一并给出来 —— 否则用户看到「类型 `规则编号`」
  // 还得自己翻到文件开头去找这条规则长什么样。
  if (typeSig) {
    out.push("");
    out.push("**匹配签名**：`" + typeSig + "`　（`@type " + f.type + "`，F12 可跳到声明）");
  }
  if (f.comment) {
    // 行尾 `# ...` 就是 SML 里的字段文档 —— 直接展示，别让作者的解释只活在源码里
    out.push("");
    out.push("> " + f.comment);
  }
  if (usage) {
    out.push("");
    out.push(usage);
  }
  return out.join("\n");
}

/// 字段级悬浮：契约声明体里看**规格**，数据区里看**规格 + 当前值**。
///
/// 为什么值这个功能：契约声明里那 8 行字段（`port: int default 5432 min 1 max 65535`）
/// 本身就带类型/默认值/区间/枚举与行尾说明，此前悬浮只在**契约名**上有 —— 停在字段上
/// （无论声明处还是数据处）什么都不显示，等于把最有用的一层信息藏起来了。
export function fieldHoverMarkdown(text, word, line) {
  if (!word) return null;
  const at = contractAtLine(text, line);
  if (at) {
    const f = contractFields(text, at.name).find((x) => x.name === word);
    if (!f) return null;
    const lines = text.split("\n");
    let uses = 0;
    for (const l of lines) if (new RegExp("^\\s*" + word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*:").test(l)) uses++;
    uses = Math.max(0, uses - 1); // 减去声明处这一次
    return renderField(f, at.name, uses ? `数据区有 ${uses} 处同名键（契约会给缺失的字段填默认值）` : "数据区暂无同名键", typeSignatureOf(text, f.type));
  }
  // 数据区：光标可能在块内任意一行（键行），先定位到**最内层包含它的块**
  const blk = enclosingBlock(text, line);
  if (!blk) return null;
  const side = contractOfBlock(text, blk.line, collectContractNames(text));
  if (!side) return null;
  const f = contractFields(text, side).find((x) => x.name === word);
  if (!f) return null;
  const info = blockPath(text, blk.line);
  let usage = null;
  if (info && info.value && typeof info.value === "object" && Object.prototype.hasOwnProperty.call(info.value, word)) {
    const v = info.value[word];
    const vs = typeof v === "string" ? v : stringify(v).replace(/\n\s*/g, " ").trim();
    const bare = String(vs).replace(/^"|"$/g, "");
    const fromDefault = f.default !== null && bare === String(f.default);
    usage = "当前值：`" + vs + "`" + (fromDefault ? "（**未显式写**，来自契约默认值）" : "（块里显式写的）");
  } else if (info) {
    usage =
      "这个块里**没有**写这个字段" +
      (f.default !== null ? "（契约会填默认值 `" + f.default + "`）" : f.optional ? "（可选，没有默认值）" : "（**必填**，缺了会报错）");
  }
  return renderField(f, side, usage, typeSignatureOf(text, f.type));
}

/// 字段级跳转：数据区的键 → 契约里的字段声明；契约里的字段 → 数据区第一处同名键。
///
/// 返回 `{ line, col, length }` 或 `null`（找不到就交给 VSCode 显示「未找到定义」）。
export function findFieldDefinition(text, word, line) {
  if (!word) return null;
  const at = contractAtLine(text, line);
  const esc = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const lines = text.split("\n");
  if (at) {
    // 字段声明处 → 数据区第一处同名键（跳过声明体自身）
    for (let i = 0; i < lines.length; i++) {
      if (i >= at.startLine && i <= at.endLine) continue;
      const m = new RegExp("^\\s*(" + esc + ")\\s*:").exec(lines[i]);
      if (m) return { line: i, col: m.index + m[1].length - word.length + (m[1].length - word.length), length: word.length };
    }
    return null;
  }
  const blk = enclosingBlock(text, line);
  if (!blk) return null;
  const side = contractOfBlock(text, blk.line, collectContractNames(text));
  if (!side) return null;
  const f = contractFields(text, side).find((x) => x.name === word);
  return f ? { line: f.line, col: f.col, length: f.length } : null;
}

/// 提取 `@contract Name { ... }` 的**声明体**（纯文本括号配对，不做语义解析）。
///
/// 返回 `{ line, col, length, body: string[] }` 或 `null`：
/// `line/col/length` 指向契约名（供 hover 定位），`body` 是花括号内的原始行（已 trim）。
export function contractDeclaration(text, name) {
  if (!name) return null;
  const lines = text.split("\n");
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const head = new RegExp(`^\\s*@contract\\s+(${esc})(?![\\p{L}\\p{N}_.\\-])`, "u");
  for (let i = 0; i < lines.length; i++) {
    const m = head.exec(lines[i]);
    if (!m) continue;
    // 从该行起做花括号配对，收集体内的原始行
    const col = m[0].length - m[1].length;
    const body = [];
    let depth = 0;
    let started = false;
    for (let j = i; j < lines.length; j++) {
      const line = lines[j];
      for (const ch of line) {
        if (ch === "{") {
          depth++;
          started = true;
        } else if (ch === "}") depth--;
      }
      if (j > i || started) {
        // 首行只取 `{` 之后的部分；其余行整行（去掉行尾注释不算，保持原始可读性）
        const text2 = j === i ? line.slice(line.indexOf("{") + 1) : line;
        const isLast = depth === 0;
        const piece = isLast ? text2.slice(0, text2.lastIndexOf("}")) : text2;
        if (piece.trim() !== "") body.push(piece.trim());
      }
      if (started && depth <= 0) break;
    }
    return { line: i, col, length: m[1].length, body };
  }
  return null;
}

/// 把一行里「结构性的花括号」数出来（先剥掉字符串与注释，避免 `{` 被误算）。
///
/// SML 里字符串可含 `{}`、注释也可含 `{}`，直接数字符会把层级算错 ⇒ 路径也就错了。
function bracesOf(rawLine) {
  // ⚠️ 先去掉行尾 `\r`：Windows 上本仓库的文件是 CRLF，而 JS 正则里的 `.` **不匹配 `\r`**
  // ⇒ `#.*$` 在 CRLF 行上匹配不到行尾、剥不掉注释，注释里的 `{}` 就会被算进层级。
  // 这个坑先在 `parseContractField` 上踩实了（字段整条解析不出来），这里一并按同一规矩处理。
  const l = String(rawLine).replace(/\r+$/, "")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')   // 字符串整体抹平（含转义）
    .replace(/#.*$/, "")                   // `#` 行尾注释
    .replace(/\/\/.*$/, "");               // `//` 行尾注释
  let open = 0;
  let close = 0;
  for (const ch of l) {
    if (ch === "{") open++;
    else if (ch === "}") close++;
  }
  return { open, close };
}

/// 解析一行是不是**块声明**：`键 {`、`键 名 {`、`契约名 块名 {`（行尾注释与空白可省）。
///
/// 返回 `{ head, name, col, headLen, nameCol }`：`head` 是首词（可能是键，也可能是契约名），
/// `name` 是第二个词（若有两个词）。都是 0 起列号，供「悬停块名」判断光标落在哪个词上。
function blockDeclOf(rawLine) {
  const m = /^(\s*)([^\s:{}]+)(?:\s+([^\s{}]+))?\s*\{\s*(?:[#/].*)?$/.exec(rawLine);
  if (!m) return null;
  const head = m[2];
  if (head.startsWith("@")) return null; // 指令 / 片段定义不是数据块
  const col = m[1].length;
  const name = m[3];
  return {
    head,
    name,
    col,
    headLen: head.length,
    nameCol: name ? col + head.length + (rawLine.slice(col + head.length).match(/^\s+/) || [""])[0].length : -1,
  };
}

/// 求**某个块**在解析结果里的位置：自身名、完整路径、以及（按路径取到的）值。
///
/// `line` 是块声明行（0 起）。做法：从头做一次花括号配对扫描，得到每一层的名字栈，
/// 第 `line` 行开的新块其路径就是「外层栈 + 自己」——这样**嵌套块**也能定位
/// （此前只认顶层，`database { primary { @is Server … } }` 里 primary 的实例取不到，
/// 于是悬停只剩契约声明，看起来就像「没生效」）。
///
/// 返回 `{ key, path, value, closeLine, contractFromHead }` 或 `null`。
export function blockPath(text, line) {
  const lines = text.split("\n");
  if (line < 0 || line >= lines.length) return null;
  const decl = blockDeclOf(lines[line]);
  if (!decl) return null;
  const key = decl.name || decl.head;

  // 一次前向扫描：维护「当前处于哪几层块内」的名字栈；遇到 target 行就把栈定格为它的外层路径。
  //
  // ⚠️ 弹栈必须按**净关闭数**算，别按 `open - selfOpen + close`：
  // `address { city: Beijing }` 这种**行内块**（open=1 / close=1，净 0）既不是块声明、
  // 又不该弹掉外层 —— 老算法把它算成"多关了一层"，于是 `database { primary { } replica { } }`
  // 里 `database` 被提前弹掉，路径只剩 `["replica"]`、值取不到（字段悬浮因此说"这个块里没写"）。
  const stack = [];
  let outer = null;
  let prevWord = null;
  for (let i = 0; i < lines.length && outer === null; i++) {
    const d = blockDeclOf(lines[i]);
    if (i === line) outer = stack.slice();
    const { open, close } = bracesOf(lines[i]);
    if (d) {
      stack.push(d.name || d.head);
      // 本行若还多余的 `}`（罕见），按净关闭数弹
      for (let k = 0; k < Math.max(0, close - (open - 1)); k++) stack.pop();
    } else {
      const net = close - open;
      if (net > 0) {
        for (let k = 0; k < net; k++) stack.pop();
      } else if (net < 0) {
        // 净打开但不是块声明：C/`stringify` 的 dump 风格把 `k:` 与 `{` 分成两行，
        // 用上一非空行的词当这一层的名字（手写 SML 几乎不会走到这里）。
        for (let k = 0; k < -net; k++) stack.push(prevWord || "?");
      }
    }
    const t = lines[i].trim();
    if (t && !t.startsWith("#") && !t.startsWith("//")) {
      const km = /^([^\s:{}]+)\s*:/.exec(t);
      if (km) prevWord = km[1];
      else if (t.endsWith("{")) prevWord = t.slice(0, -1).trim().split(/\s+/).pop() || prevWord;
    }
  }
  if (outer === null) return null;
  const path = [...outer, key];

  const r = parseSafe(text);
  let value;
  if (r.ok && r.value && typeof r.value === "object") {
    value = r.value;
    for (const seg of path) {
      if (value === null || typeof value !== "object") { value = undefined; break; }
      value = value[seg];
    }
  }
  // 块的收尾行（供扫块体）：从声明行起按花括号配对找
  let depth = 0;
  let closeLine = -1;
  for (let i = line; i < lines.length; i++) {
    const { open, close } = bracesOf(lines[i]);
    depth += open - close;
    if (i > line || open > 0) {
      if (depth <= 0) { closeLine = i; break; }
    }
  }
  return { key, path, value, closeLine, contractFromHead: decl.name ? decl.head : null };
}

/// 找 `名字 {`（或 `契约名 块名 {`）在**解析结果**里的实例（默认值已由解析器填充）。
///
/// 现在支持**嵌套块**（走 `blockPath` 的路径查找）；取不到就返回 `null`，
/// 由调用方退化为「只显示契约声明」——宁可少显示，也不要显示错的内容。
///
/// 返回 `{ key, path, line, value, contract }` 或 `null`。
export function contractInstance(text, name) {
  if (!name) return null;
  // 主源（任务 F）：从契约映射找应用了 `name` 的实体，再回源定位其块声明行
  //（映射只记路径、不带行号，故用 blockPath 逐声明行回配）。
  const r0 = parseSafe(text, { traceContracts: true });
  if (r0.ok && r0.value && Array.isArray(r0.value.contractMap)) {
    const hit = r0.value.contractMap.find((e) => e.names.includes(name));
    if (hit) {
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (!blockDeclOf(lines[i])) continue;
        const info = blockPath(text, i);
        if (info && info.value !== undefined
            && info.path.length === hit.path.length
            && info.path.every((s, idx) => hit.path[idx].index === undefined && hit.path[idx].key === s)) {
          return { key: info.key, path: info.path, line: i, value: info.value, contract: name };
        }
      }
    }
  }
  // 兜底：原正则逐行扫描（逐字保留旧逻辑）
  const r = parseSafe(text);
  if (!r.ok) return null;
  const lines = text.split("\n");
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // 两种标注写法都认（文档主推 `@is`，类型标注形式在语义高亮里也在用）
  const isRe = new RegExp("^\\s*@is\\s+(" + esc + ")(?![\\p{L}\\p{N}_.\\-])", "u");
  const annoRe = new RegExp("^\\s*" + esc + "\\s+([^\\s{}]+)\\s*\\{\\s*$", "u");
  for (let i = 0; i < lines.length; i++) {
    let declLine = -1;
    if (isRe.test(lines[i])) {
      // 往上找最近的块声明行
      for (let j = i - 1; j >= 0; j--) {
        if (blockDeclOf(lines[j])) { declLine = j; break; }
      }
    } else {
      const a = annoRe.exec(lines[i]);
      if (a && !a[1].startsWith("@")) declLine = i;
    }
    if (declLine < 0) continue;
    const info = blockPath(text, declLine);
    if (info && info.value !== undefined) {
      return { key: info.key, path: info.path, line: declLine, value: info.value, contract: name };
    }
  }
  return null;
}

/// 组装「块」的悬浮内容（Markdown）：光标停在块声明行上时用。
///
/// 三件事：① 这个块叫什么、在哪条路径上；② 它应用了哪个契约（块内 `@is X`
/// 或 `契约名 块名 {` 形式）；③ **契约应用之后的实际结构**（解析器真跑出来的）。
/// 没有契约的块也给结构 —— 悬停块名「什么都不显示」是最容易被当成扩展坏了的情况。
export function blockHoverMarkdown(text, line, contractNames) {
  const info = blockPath(text, line);
  if (!info) return null;
  const out = [];
  out.push("**块 `" + info.key + "`**" + (info.path.length > 1 ? "　（路径 `" + info.path.join(".") + "`）" : ""));
  // 契约（任务 F：主源读契约映射，支持多名；取不到走正则兜底）
  const names = contractNamesAtBlock(text, line, contractNames);
  if (names.length) {
    out.push("");
    out.push("应用契约 " + names.map((n) => "**`" + n + "`**").join("、")
      + " —— 下面结构是**解析器应用契约后**的结果（缺失字段已按默认值填充）。");
  }
  if (info.value !== undefined) {
    out.push("");
    out.push("```sml");
    for (const l of stringify(info.value).split("\n")) if (l.trim() !== "") out.push(l);
    out.push("```");
  } else {
    out.push("");
    out.push("_当前文档无法解析，取不到这个块的结构_（先修掉校验错误，这里就会显示结果）。");
  }
  for (const cn of names) {
    const decl = contractDeclaration(text, cn);
    if (decl) {
      out.push("");
      out.push("**契约 `" + cn + "` 的声明**");
      out.push("");
      out.push("```sml");
      for (const l of decl.body) out.push(l);
      out.push("```");
    }
  }
  return out.join("\n");
}

/// 组装契约的悬浮内容（Markdown）。契约名不存在时返回 `null`。
///
/// 放在本模块而非 `extension.js`，是为了**能脱离 VSCode 用 node 直接测** ——
/// 悬浮内容是纯文本逻辑，没必要和编辑器 API 绑在一起才能验。
///
/// 两段内容：① 契约声明（有哪些字段、什么修饰符）；② **填入默认值后的结构**
/// （由解析器真正应用契约得到，不是抄一遍声明）。取不到实例时明说「未找到」，
/// 而不是把声明伪装成结果 —— 悬浮里最容易骗人的就是这种「看起来像结果」的东西。
export function contractHoverMarkdown(text, name) {
  const decl = contractDeclaration(text, name);
  if (!decl) return null;
  const out = ["**契约 `" + name + "`**　（`@contract` 声明）", "", "```sml"];
  for (const line of decl.body) out.push(line);
  out.push("```");
  const inst = contractInstance(text, name);
  if (inst) {
    out.push("");
    out.push("**填入默认值后的结构** —— 来自块 `" + inst.key + "`（第 " + (inst.line + 1) + " 行）");
    out.push("");
    out.push("```sml");
    for (const line of stringify(inst.value).split("\n")) {
      if (line.trim() !== "") out.push(line);
    }
    out.push("```");
  } else {
    out.push("");
    out.push(
      "_未找到可展开的实例_：本文档里没有用 `@is " +
        name +
        "` 或 `" +
        name +
        " 块名 {` 标注的**顶层**块（或当前文档无法解析）。上面只是契约声明本身。"
    );
  }
  return out.join("\n");
}

/// 收集文档中出现过的键名（供同文档内补全）
export function collectKeys(text) {
  const keys = new Set();
  const re = /^\s*([\p{L}_][\p{L}\p{N}_.\-]*)\s*:/gmu;
  let m;
  while ((m = re.exec(text)) !== null) keys.add(m[1]);
  return [...keys];
}

/// 收集 featag 名（契约内 `!name` 声明与块头 `!name` 用法）｜ collect featag names.
///
/// `!=` 与 `!!` 不是记号：后顾断言把这两类排掉，避免把比较运算符里的 `!` 当成标签。
export function collectFeatagNames(text) {
  const names = new Set();
  const re = /(?<![=!])!([\p{L}_][\p{L}\p{N}_.\-]*)/gu;
  let m;
  while ((m = re.exec(text)) !== null) names.add(m[1]);
  return [...names];
}

/// 收集文档显式引用的 profile 名（`@weakdoc <名>`）｜ collect `@weakdoc` references.
/** 去掉行内 `#` 注释（引号内的 `#` 不算）｜ strip an inline `#` comment. */
function stripHashComment(line) {
  let inStr = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"' && line[i - 1] !== "\\") inStr = !inStr;
    else if (ch === "#" && !inStr) return line.slice(0, i);
  }
  return line;
}

export function collectWeakDocs(text) {
  // 与 `weakDocRefs` 同一判据（单一实现）：注释里的 `@weakdoc` 不是引用。
  return [...new Set(weakDocRefs(text).map((r) => r.name))];
}

/** `@weakdoc <名>` 的**位置**（行列从 0 起）｜ positions of `@weakdoc` references.
 *
 * 与 `collectWeakDocs` 同一字符类，只是还要位置 —— 编辑器侧要点在名字上画提示。
 * 逐行扫：`\s` 会跨行，多行写法（`@weakdoc` 换行给名字）不算引用。
 */
export function weakDocRefs(text) {
  const out = [];
  const lines = String(text).split(/\r?\n/);
  const re = /@weakdoc[ \t]+([\p{L}_][\p{L}\p{N}_.\-]*)/gu;
  for (let i = 0; i < lines.length; i++) {
    // 注释里的不算：`# @weakdoc x` 不是引用（否则编辑器会为一句注释报提示）
    const line = stripHashComment(lines[i]);
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(line)) !== null) {
      out.push({
        name: m[1],
        line: i,
        col: m.index + m[0].length - m[1].length,
        endCol: m.index + m[0].length,
      });
    }
  }
  return out;
}

/** 引用的 profile **不在** `known` 里 ⇒ 需要提示（`W-CLI-001`）。
 *
 * `known` 由调用方扫文件系统得到 —— 本模块**不碰 fs**：库与解析器都不读文件系统
 * （`docs/swsml/spec/weakdoc.md` 的 I-17 硬约束），发现是编辑器 / `smltools` 的事。
 * 这样「有没有 profile，解析结果完全一致」由构造保证，不靠测试兜底。
 */
export function missingProfileRefs(text, known) {
  const names = known instanceof Set ? known : new Set(known || []);
  return weakDocRefs(text).filter((r) => !names.has(r.name));
}

/// 取出一个具名块的**配平**内容（不剥注释）｜ balanced body of a named block.
function blockBody(text, name) {
  const m = new RegExp("(?:^|\\s)" + name + "\\s*\\{", "m").exec(text);
  if (!m) return "";
  const start = m.index + m[0].length;
  let depth = 1, inStr = false, i = start;
  for (; i < text.length && depth > 0; i++) {
    const ch = text[i];
    if (ch === '"' && text[i - 1] !== "\\") inStr = !inStr;
    if (inStr) continue;
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
  }
  return text.slice(start, Math.max(start, i - 1));
}

/// 取 `[ ... ]` 里的词（引号串或裸词各算一个）｜ words inside a bracket list.
function listOf(body, key) {
  const m = new RegExp("\\b" + key + "\\s*:\\s*\\[([^\\]]*)\\]").exec(body);
  if (!m) return [];
  return [...m[1].matchAll(/"([^"]+)"|([\p{L}_][\p{L}\p{N}_.\-]*)/gu)]
    .map((x) => x[1] ?? x[2])
    .filter(Boolean);
}

/// 读 `.smlex` profile 的编辑器相关字段 ｜ read editor-facing fields of a `.smlex` profile.
///
/// 只取 `name` / `version` / `description` / `hints` / `applies_to.glob`；`checks` 与 `emit`
/// 归工具侧，编辑器不解释。返回 `{ name, version, description, keys, values, globs }`。
export function parseProfileFields(text) {
  const scalar = (key) => {
    const m = new RegExp("^\\s*" + key + "\\s*:\\s*(?:\"([^\"]*)\"|([^\\s#]+))", "m").exec(text);
    return m ? (m[1] ?? m[2] ?? "") : "";
  };
  const hints = blockBody(text, "hints");
  const values = Object.create(null);
  const vb = hints ? blockBody(hints, "values") : "";
  for (const m of vb.matchAll(/([\p{L}_][\p{L}\p{N}_.\-]*)\s*:\s*\[([^\]]*)\]/gu)) {
    values[m[1]] = listOf(vb, m[1]);
  }
  return {
    name: scalar("name"),
    version: scalar("version"),
    description: scalar("description"),
    keys: hints ? listOf(hints, "keys") : [],
    values,
    globs: listOf(blockBody(text, "applies_to"), "glob"),
  };
}
