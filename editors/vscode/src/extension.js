// SML 语言支持（VSCode 扩展）
//
// 提供三项能力：
//   1. 语法高亮     —— syntaxes/sml.tmLanguage.json（TextMate grammar，声明式）
//   2. 错误提示     —— 复用 js/sml.mjs 解析，把错误定位到精确行列并显示为诊断
//   3. 补全         —— 指令 / 契约关键字 / 类型 / 修饰符 / 常量 / 键名 / 片段名
//
// 设计取舍：不引入独立语言服务器（LSP），而是用 VSCode API 直接实现。
// 理由：SML 语法小、解析器零依赖且可直接 import，进程内调用更轻、
// 免安装/免端口协调；代价是能力局限在 VSCode。若将来需支持其他编辑器，
// 可把 src/sml-parse.mjs 包一层 LSP server 复用（见 ../../TODO.md）。

const vscode = require("vscode");
const path = require("path");
const fs = require("fs");

// ---------------------------------------------------------------------------
// 运行时 i18n：用 vscode.l10n.t 把面向用户的字符串本地化。
// 约定：中文为源语言（默认），英文翻译见 l10n/bundle.l10n.en.json。
// vscode.l10n 自 1.80 起内置；旧版本或 bundle 未加载时回退为原文（并支持 {0} 参数替换），
// 因此即使没有英文包，中文用户看到的也和以前完全一致。
const L = vscode.l10n && typeof vscode.l10n.t === "function"
  ? vscode.l10n.t.bind(vscode.l10n)
  : (message, ...args) =>
      args.length
        ? String(message).replace(/\{(\d+)\}/g, (_, i) => (args[Number(i)] ?? "").toString())
        : message;

// ---------------------------------------------------------------------------
// ⚠️ 顶层访问 vscode API 的安全护栏 —— 别删这段注释，它标的是一个致命坑
// ---------------------------------------------------------------------------
// **顶层绝不能直接读枚举成员。** VS Code 会**移除**枚举：本机 VS Code **1.138.0** 的扩展宿主里
// `vscode.InsertTextFormat` 已经不存在（`extensionHostProcess.js` 里该名字出现 0 次，自带
// `out/vscode-dts/vscode.d.ts` 里也没有 `enum InsertTextFormat`）。而
//     insertTextFormat: INSERT_SNIPPET
// 写在模块顶层 ⇒ **加载模块时就抛** `TypeError: Cannot read properties of undefined (reading 'Snippet')`
// ⇒ 整个扩展的 `activate` 从不执行 ⇒ provider / 命令 / 输出面板全都不会注册。而报错只落在
// 「扩展主机」日志里，界面上表现就是「悬停 / 右键菜单 / 特别高亮全都没反应」——与「扩展坏了」
// 无法区分。本仓库从 0.4.1 起就一直是这样（HANDOFF §22.12）。
// 因此：枚举一律经 helper 取，取不到就用**协议数值**（这几个数值是线上协议的稳定常量）。
const INSERT_SNIPPET = 2; // InsertTextFormat.Snippet
const INSERT_PLAIN = 1;   // InsertTextFormat.PlainText

// smlite 是独立语言：诊断 collection / provider 全部由 smlite.js 自行注册，
// 不复用 SML 的 ensureSml / collection / 命令；这里只注入已有常量与 L/CK。
const { activateSmlite } = require("./smlite.js");
const { activateBlockly } = require("./blockly.js");

/// 取 `CompletionItemKind` 的成员；枚举被移除时退化为 fallback（0 = Text，仅图标不同，不影响功能）
function CK(name, fallback) {
  const e = vscode.CompletionItemKind;
  const v = e ? e[name] : undefined;
  return v === undefined ? fallback : v;
}

// 桥接层是 ESM，扩展宿主为 CJS，故用动态 import 载入
let sml = null;
let smlLoadError = null;
async function ensureSml() {
  if (!sml && !smlLoadError) {
    try {
      sml = await import("./sml-parse.mjs");
    } catch (e) {
      // 加载失败必须留下痕迹：VSCode 会静默吞掉 provider 抛出的异常，
      // 若此处不记录，用户只会觉得「补全不存在」而无从排查。
      smlLoadError = e;
      console.error("[SML] 解析器加载失败，补全与诊断不可用：", e);
    }
  }
  return sml;
}

// ---------------------------------------------------------------------------
// 输出面板（「输出 → SML」）+ 自检
// ---------------------------------------------------------------------------
// 为什么需要它：provider 抛的异常 VSCode 只在「扩展主机」日志里留一行，用户看不到；
// 而「悬停为什么不显示展开」「命令为什么没反应」这类问题**必须能从编辑器里问出来** ——
// 否则只能靠猜（本项目已经为「猜」付过一次代价：把非法的 `web @is Server { }` 当成
// 扩展坏了去查）。
let outChannel = null;
function channel() {
  if (!outChannel) outChannel = vscode.window.createOutputChannel("SML");
  return outChannel;
}
function log(line) {
  channel().appendLine(line);
}
// 同一份文档只解释一次「为什么没有展开」，避免鼠标划过就刷屏
const explained = new Set();

// 本仓库当前 `src/vendor/sml.mjs` 的指纹（每次重打 VSIX 后同步这里；
// 与 sync-parser.py 打印的值同源）。自检会拿它对**已安装的包**做一次核对 ——
// 「包是不是新的」这件事以前只靠人肉解包比对（见 HANDOFF §22.2 第 1 条）。
// 期望的 `src/vendor/sml.mjs` 指纹。**改它必须同时做两件事**：
//   ① 跑 `python tools/check_js_copies.py` 确认四份副本与 `js/sml.mjs` 逐字节一致；
//   ② 重打 `.vsix`（否则库里那份二进制仍带着旧解析器 —— 见 TODO §三·十二 F 组）。
// 值取自 `python editors/vscode/scripts/sync-parser.py` 打印的字节数与 sha256 前 16 位。
const EXPECT_VENDOR = { size: 117990, shaPrefix: "0956e1d9dd36b192" };

// ---------------------------------------------------------------------------
// 补全候选
// ---------------------------------------------------------------------------

// 与 Rust 单一事实来源逐项对齐，`_verify_ext.mjs` 会核对，别在手边另抄一份：
//   · FEATURE_NAMES  ← rust/sml-feature/src/lib.rs::FEATURES（20 位，只追加不重排）
//   · EDITIONS       ← 同文件 EDITIONS（10/20/30/40 已发布；50 "camelia" dev 开发中）
//   · 内置指令       ← rust/sml-parse/src/ext.rs::BUILTIN_DIRECTIVES（10 个，含 weak* 三兄弟）
//
// 编辑器只给提示，**不代表本端解析器支持**：weak* / featag 是 Rust 单端；
// C / C++ / JS / Lua 按 S9 策略不实现。
// ⚠️ `50 "camelia" dev` 更特殊：规范里是合法的开发期写法，但 5.0 的功能集
// **尚未启用** —— Rust 与 JS 当前都报 E-FEATURE-004。补全登记它只为认语法，
// 必须明写「写入即报错」，否则就是教用户写错（与外置修饰符同一条纪律）。

// 公共说明必须在 DIRECTIVES 之前定义：数组字面量在模块加载时就会求值，
// 放到后面会撞上 const 的暂时性死区，整个扩展加载失败（顶层不报错、宿主日志里才看得见）。

// 特性开关的公共说明：域封闭、两段上限、不补别名、开发期新能力一律 opt-in。
const FEATURE_DOC = L(
  "**特性开关**：`@feature base <版本集> | enable|disable|mode|whitelist|blacklist <名字>[, …]`。\n\n新增特性名一律 `<域>.<名>`（域只有 `lex` / `mod` / `type` / `flow`，最多两段）；老特性保持平铺，**没有** `type.contract` 这类别名。\n\n`type.featag` / `lex.ident` / `type.weak` 是 opt-in，不在任何默认功能集里。"
);

// weak* 三兄弟的公共说明：同一开关、同一批端限制，逐条重复只会让人抄错。
const WEAK_DOC = L(
  "**弱声明族**（需 `@feature enable type.weak`，**Rust 单端**）：\n\n- `@weakbind <契约名> [<字段体>]`：块内数据仍在树里，库不校验；编辑器按内置契约给提示；\n- `@weakdata <名> { … }`：载荷只进旁路表，**绝不进主树**（同名后者覆盖）；\n- `@weakdoc <名>`：只引用 `.smlex` profile，**不接受载荷块**，同一 profile 不得重复挂。\n\n三者都只作用于提示：有无这些指令，解析结果的数据树逐字节相同。C / C++ / JS / Lua 按 S9 策略不实现。"
);

// 版本号 = 功能集（Edition），不是序号；代号与数字永久双向映射，dev 只能在末尾。
const EDITION_DOC = L(
  "**版本集（Edition）**：连写 `50` 是规范形式，`5.0` / `v5` / 代号 `\"camelia\"` 是等价写法。\n\n已发布版本集永久向后兼容（`v1`–`v4` 可直接写）；开发代号一旦出现破坏性改动会被移除并报「版本集已移除」。\n\n⚠️ **5.0 `camelia` 仍在开发、当前实现尚未启用**：即使按规范写成 `@version 50 \"camelia\" dev`，Rust 与 JS 解析器**都会报 `E-FEATURE-004`**「版本集仍在开发中，本实现尚未启用」。补全列出它只为登记语法；正式文档请继续用 `v4`。"
);
const EDITION_COMPLETIONS = [
  { lit: "v1", desc: L("1.0（连写 10）：允许裸词字符串；已发布、永久兼容") },
  { lit: "v2", desc: L("2.0（连写 20）：字符串须显式引号；已发布、永久兼容") },
  { lit: "v3", desc: L("3.0（连写 30）：与 2.0 同一套特性位；已发布、永久兼容") },
  { lit: "v4", desc: L("4.0（连写 40）：片段定义改用显式 type:/name: 参数；最新已发布版") },
  { lit: "50", desc: L("5.0 连写：⚠️ 未启用，写入报 E-FEATURE-004（Rust 与 JS 均拒绝）") },
  { lit: '"camelia"', desc: L("5.0 代号，与 50 永久双向映射；⚠️ 未启用，写入报 E-FEATURE-004") },
].map((e) => ({
  label: "@version " + e.lit,
  kind: CK("Constant", 0),
  detail: L("版本集：{0}", e.desc),
  documentation: new vscode.MarkdownString(EDITION_DOC),
  insertText: e.lit === "50" ? '@version 50 "camelia" dev' : "@version " + e.lit,
}));

const DIRECTIVES = [
  {
    label: "@version",
    kind: CK("Keyword", 0),
    detail: L("版本声明（版本号 = 功能集）"),
    documentation: new vscode.MarkdownString(EDITION_DOC),
    // 只引导已发布版本集：5.0 仍在 Dev 且当前实现未启用，放进默认选项会让用户
    // 一按回车就写下一行必然报错的声明（要试可在 `@version ` 后的候选里看，带警告）。
    insertText: "@version ${1|v1,v2,v3,v4|}",
    insertTextFormat: INSERT_SNIPPET,
  },
  {
    label: "@contract",
    kind: CK("Keyword", 0),
    detail: L("契约定义"),
    documentation: new vscode.MarkdownString(
      L("定义契约（schema），为块提供字段类型、枚举、默认值、区间约束。\n\n```sml\n@contract Server {\n    host: str\n    port: int default 5432\n}\n```\n\n契约定义本身不进解析结果。需要 `loose` 才允许未声明字段。")
    ),
    insertText: "@contract ${1:Name} {\n\t$0\n}",
    insertTextFormat: INSERT_SNIPPET,
  },
  {
    label: "@is",
    kind: CK("Keyword", 0),
    detail: L("应用契约"),
    documentation: new vscode.MarkdownString(
      L("在当前块应用契约：校验字段类型/枚举/区间，并填充缺失字段的默认值。\n\n契约须在 `@is` 之前定义。\n\n```sml\ndb {\n    @is Server\n    host: db1.internal\n}\n```")
    ),
    insertText: "@is ${1:Name}",
    insertTextFormat: INSERT_SNIPPET,
  },
  {
    label: "include",
    kind: CK("Keyword", 0),
    detail: L("引入外部文件"),
    documentation: L("把外部 .sml 文件内联进来。相对路径按**被包含文件自身所在目录**解析。"),
    insertText: 'include "${1:path}"',
    insertTextFormat: INSERT_SNIPPET,
  },
  {
    label: "import (部分引用)",
    kind: CK("Keyword", 0),
    detail: L("只挑指定顶层键并入，避免整文件 copy"),
    documentation: new vscode.MarkdownString(
      L("部分引用：只从目标文件挑出指定顶层键并入当前作用域（不引入其余键）。\n\n```sml\nimport \"widgets.sml\" { login, search }\n```\n配合 `as ns` 挂到命名空间隔离：\n```sml\nimport { login } as w in \"widgets.sml\"\n```")
    ),
    insertText: 'import "${1:path}" { ${2:key1}, ${3:key2} }',
    insertTextFormat: INSERT_SNIPPET,
  },
  {
    label: "@feature enable",
    kind: CK("Keyword", 0),
    detail: L("开启特性（新增特性名一律 <域>.<名>）"),
    documentation: new vscode.MarkdownString(FEATURE_DOC),
    insertText: "@feature enable ${1|type.featag,lex.ident,type.weak,typed-block,when,for|}",
    insertTextFormat: INSERT_SNIPPET,
  },
  {
    label: "@type",
    kind: CK("Keyword", 0),
    detail: L("自定义模式类型（@type name: X { … }）"),
    documentation: L("给值定义字面格式（编号 / 网段 / 时间窗…），契约字段可直接拿它当类型用。"),
    insertText: "@type name: ${1:X} {\n\t$0\n}",
    insertTextFormat: INSERT_SNIPPET,
  },
  {
    label: "@when",
    kind: CK("Keyword", 0),
    detail: L("条件裁剪（opt-in：需 @feature enable when）"),
    documentation: L("按条件保留或剔除紧邻的下一个块，如 @when $env.DEBUG == \"1\"。"),
    insertText: "@when ${1:$env.DEBUG} == \"${2:1}\"",
    insertTextFormat: INSERT_SNIPPET,
  },
  {
    label: "@for",
    kind: CK("Keyword", 0),
    detail: L("有界循环展开（opt-in：需 @feature enable for）"),
    documentation: L("把有界列表展开为数组；只在值位置生效。"),
    insertText: "@for ${1:item} in ${2:a} ${3:b} {\n\t$0\n}",
    insertTextFormat: INSERT_SNIPPET,
  },
  {
    label: "@weakbind",
    kind: CK("Keyword", 0),
    detail: L("弱绑定：本块按内置契约解释（Rust 单端）"),
    documentation: new vscode.MarkdownString(WEAK_DOC),
    insertText: "@weakbind ${1:ContractName}",
    insertTextFormat: INSERT_SNIPPET,
  },
  {
    label: "@weakdata",
    kind: CK("Keyword", 0),
    detail: L("旁路数据：载荷不进主树（Rust 单端）"),
    documentation: new vscode.MarkdownString(WEAK_DOC),
    insertText: "@weakdata ${1:name} {\n\t$0\n}",
    insertTextFormat: INSERT_SNIPPET,
  },
  {
    label: "@weakdoc",
    kind: CK("Keyword", 0),
    detail: L("引用 .smlex profile（Rust 单端）"),
    documentation: new vscode.MarkdownString(WEAK_DOC),
    insertText: "@weakdoc ${1:profile-name}",
    insertTextFormat: INSERT_SNIPPET,
  },
];


const CONTRACT_TYPES = [
  { label: "str", detail: L("字符串") },
  { label: "int", detail: L("整数") },
  { label: "num", detail: L("数值（整数或浮点）") },
  { label: "bool", detail: L("布尔（true / false）") },
  { label: "any", detail: L("任意类型") },
  { label: "[str]", detail: L("字符串数组") },
  { label: "[int]", detail: L("整数数组") },
  { label: "enum [ ]", detail: L("枚举：取值须来自给定列表") },
].map((ty) => ({
  label: ty.label,
  kind: CK("TypeParameter", 0),
  detail: L("类型：{0}", ty.detail),
  insertText: ty.label === "enum [ ]" ? "enum [ ${1:a} ${2:b} ]" : ty.label,
  insertTextFormat:
    ty.label === "enum [ ]" ? INSERT_SNIPPET : INSERT_PLAIN,
}));

// 修饰符分两组：
//  ① **内置**（解析器固有，默认入口就认）；
//  ② **外置**（`sml-contract/src/ext.rs` 实现，必须由调用方 `ParseOptions::with_modifier` 注册，
//     `parse` / `smltools` 的默认入口**不认**）。第 ② 组若只给词不给说明，等于教用户写
//     一条「补全里有、一保存就报 E-PARSE-006」的语法 —— 所以 detail 里必须写清要注册。
//  ⚠️ 别把外置组并进内置组：README 明确写了它们「不动 C/C++/JS/Lua」。
const MODIFIERS_BUILTIN = [
  { label: "required", detail: L("必填（默认行为，可省略）") },
  { label: "optional", detail: L("可选：缺失时不报错") },
  { label: "default", detail: L("默认值：字段缺失时填充") },
  { label: "min", detail: L("数值下界（含）") },
  { label: "max", detail: L("数值上界（含）") },
  { label: "loose", detail: L("允许契约未声明的字段（写在契约名后）") },
  { label: "from-featag", detail: L("只能由 featag 落点写入（需 type.featag，Rust 单端）") },
];

const MODIFIERS_EXT = [
  {
    label: "one_of",
    detail: L("组内至多一个出现（外置：需注册 one_of）"),
    insertText: "one_of [ ${1:a} ${2:b} ]",
    insertTextFormat: INSERT_SNIPPET,
  },
  {
    label: "exactly_one",
    detail: L("组内恰好一个出现（外置：需注册 exactly_one）"),
    insertText: "exactly_one [ ${1:a} ${2:b} ]",
    insertTextFormat: INSERT_SNIPPET,
  },
  {
    label: "any_of",
    detail: L("组内至少一个出现（外置：需注册 any_of）"),
    insertText: "any_of [ ${1:a} ${2:b} ]",
    insertTextFormat: INSERT_SNIPPET,
  },
  {
    label: "items_min",
    detail: L("数组元素个数下限（外置：需注册 items_min）"),
    insertText: "items_min ${1:1}",
    insertTextFormat: INSERT_SNIPPET,
  },
  {
    label: "items_max",
    detail: L("数组元素个数上限（外置：需注册 items_max）"),
    insertText: "items_max ${1:10}",
    insertTextFormat: INSERT_SNIPPET,
  },
  {
    label: "depends_on",
    detail: L("本字段出现 ⇒ 所列字段必须出现（外置：需注册 depends_on）"),
    insertText: "depends_on [ ${1:a} ]",
    insertTextFormat: INSERT_SNIPPET,
  },
  {
    label: "x_only",
    detail: L("按前缀放行未声明键，仅本契约生效（外置：需注册 x_only）"),
    insertText: 'x_only "${1:x-}"',
    insertTextFormat: INSERT_SNIPPET,
  },
];

// 外置修饰符的共同说明：必须点出「默认入口不认」，否则用户以为写完就能跑。
const EXT_MODIFIER_DOC = L(
  "**外置修饰符**：实现在 Rust 扩展点（`sml-contract/src/ext.rs`），必须由调用方用 `ParseOptions::with_modifier` 注册；`parse` / `smltools` 默认入口**不认**，写进文档会报 `E-PARSE-006`。这组能力不动 C/C++/JS/Lua。"
);

const MODIFIERS = [
  ...MODIFIERS_BUILTIN.map((m) => ({
    label: m.label,
    kind: CK("Keyword", 0),
    detail: L("修饰符：{0}", m.detail),
  })),
  ...MODIFIERS_EXT.map((m) => ({
    label: m.label,
    kind: CK("Keyword", 0),
    detail: L("修饰符：{0}", m.detail),
    insertText: m.insertText,
    insertTextFormat: m.insertTextFormat,
    documentation: new vscode.MarkdownString(EXT_MODIFIER_DOC),
  })),
];

// `@is <契约名>` **之后**可写的严格度档位（`Strictness::{Strict,Warn,Loose}`）：
// `strict` 是默认档，`warn` 放行未声明字段但产出告警（经 `*_with_warnings` 交出），
// `loose` 静默放行。此前这三档没有任何补全，用户只能靠记忆。
const STRICTNESS = [
  { label: "strict", detail: L("未声明字段报错（默认档，可省略）") },
  { label: "warn", detail: L("未声明字段放行 + 产出一条告警（经 *_with_warnings 交出）") },
  { label: "loose", detail: L("未声明字段静默放行") },
].map((s) => ({
  label: s.label,
  kind: CK("Keyword", 0),
  detail: L("契约严格度：{0}", s.detail),
}));

const CONSTANTS = ["true", "false", "null"].map((c) => ({
  label: c,
  kind: CK("Constant", 0),
  detail: L("字面量"),
}));

// 模式（@type）关键字：中英等价，二者可混写（sml-pattern 的 BILINGUAL 表）
const PATTERN_KEYWORDS = [
  { zh: "序列", en: "seq", detail: L("顺序匹配其后各项（值为数组）") },
  { zh: "类", en: "class", detail: L("字符类：数字/字母/空白/字/任意") },
  { zh: "次", en: "times", detail: L("量词：4 或 \"+\" / \"*\"；也可写 次: { 最小, 最大 }") },
  { zh: "最小", en: "min", detail: L("量词下界：与 次 / 最大 配合，或直接平铺在元素上") },
  { zh: "最大", en: "max", detail: L("量词上界：省略则无上界（min..*）") },
  { zh: "名", en: "name", detail: L("命名捕获") },
  { zh: "字面", en: "lit", detail: L("字面量（精确匹配）") },
  { zh: "任一", en: "alt", detail: L("多选一（分支）") },
  { zh: "组", en: "group", detail: L("内联分组（值为数组）") },
  { zh: "用", en: "use", detail: L("引用另一条规则") },
  { zh: "可选", en: "optional", detail: L("该项可省略") },
  { zh: "直到", en: "until", detail: L("推进直到其后条件成立（JS 引擎暂不支持，请用 Rust 引擎）") },
  { zh: "正则", en: "regex", detail: L("regex 逃生舱：直接写正则表达式") },
].flatMap((k) => [
  {
    label: k.zh,
    kind: CK("Keyword", 0),
    detail: L("模式关键字：{0}", k.detail),
    insertText: `${k.zh}: `,
  },
  {
    label: k.en,
    kind: CK("Keyword", 0),
    detail: L("模式关键字（英文）：{0}", k.detail),
    documentation: L("等价于中文关键字「{0}」", k.zh),
    insertText: `${k.en}: `,
  },
]);

// 字符类取值（中英等价）
const PATTERN_CLASSES = [
  { zh: "数字", en: "digit" },
  { zh: "字母", en: "alpha" },
  { zh: "空白", en: "space" },
  { zh: "字", en: "word" },
  { zh: "任意", en: "any" },
].flatMap((c) => [
  {
    label: c.zh,
    kind: CK("TypeParameter", 0),
    detail: L("字符类：{0}", c.zh),
  },
  {
    label: c.en,
    kind: CK("TypeParameter", 0),
    detail: L("字符类（英文）：{0}", c.zh),
  },
]);

// 特性名（供 @feature enable/disable 补全）：顺序 = rust/sml-feature/src/lib.rs::FEATURES
// 的位序，只追加不重排。新特性带域（type.featag / lex.ident / type.weak / lex.quotes），老名保持平铺。
const FEATURE_NAMES = [
  { n: "bareword-string", d: L("裸词字符串（1.0 开，2.0 起关）") },
  { n: "include", d: L("文件包含 include（默认开启）") },
  { n: "env", d: L("$env.VAR 环境变量内插（默认开启）") },
  { n: "contract", d: L("契约系统 @contract / @is（默认开启）") },
  { n: "fragment", d: L("片段复用 @name / &name（默认开启）") },
  { n: "top-level-array", d: L("顶层数组（默认开启）") },
  { n: "namespace", d: L("include ... as ns 命名空间（默认开启）") },
  { n: "implicit-ns", d: L("隐式命名空间（默认开启）") },
  { n: "multi-include", d: L("多目标 include（opt-in）") },
  { n: "glob-include", d: L("通配符 include（opt-in）") },
  { n: "regex-include", d: L("正则 include（opt-in）") },
  { n: "ext-rewrite", d: L("include 后缀改写（opt-in）") },
  { n: "when", d: L("@when 条件裁剪（opt-in）") },
  { n: "for", d: L("@for 有界循环展开（opt-in）") },
  { n: "typed-block", d: L("块级类型标注 `<契约名> <块名> { }`（opt-in）") },
  { n: "case-insensitive", d: L("契约名大小写不敏感查找（opt-in）") },
  { n: "block-name", d: L("typed-block 下允许块名（opt-in）") },
  { n: "type.featag", d: L("块头 featag 标签 !name / name[值]（Rust 单端，opt-in）") },
  { n: "lex.ident", d: L("标识符白名单与每契约单一语种（Rust 单端，opt-in）") },
  { n: "type.weak", d: L("弱声明族 @weakbind / @weakdata / @weakdoc（Rust 单端，opt-in）") },
  { n: "lex.quotes", d: L("单引号 / 三引号字符串族（opt-in，不进版本集；五端已实现）") },
].map((f) => ({
  label: f.n,
  kind: CK("Property", 0),
  detail: L("特性：{0}", f.d),
}));

// ---------------------------------------------------------------------------
// 诊断
// ---------------------------------------------------------------------------

/// 为 `parseSafe(text, { files })` 准备**被包含文件的内容表**。
///
/// 为什么必需：JS 解析器把 include 目标查这张表（`files[路径]`），查不到就报
/// `E-INCLUDE-001「include 目标未找到」`。扩展此前只传 `doc.getText()` ⇒
/// **凡是用 include 的文档在编辑器里整行标红**（用户实测：`examples/advanced.sml`
/// 的 include / import 行全红，而同一文件在命令行下完全正常）。
///
/// 键给三种形态以尽量命中"文档里的相对写法"：
///   · 工作区相对路径（`examples/common.sml`）
///   · 相对**当前文档目录**的路径（`common.sml` —— include 里通常这么写）
///   · 裸文件名（兜底）
async function buildFilesMap(doc) {
  const map = Object.create(null);
  let uris = [];
  try {
    uris = await vscode.workspace.findFiles("**/*.sml", "**/node_modules/**", 400);
  } catch {
    return map; // 拿不到列表就不传文件表（退回旧行为，不因此报错）
  }
  const docDir = doc.uri.path.replace(/\/[^/]*$/, "").replace(/^\//, "");
  for (const u of uris) {
    if (u.toString() === doc.uri.toString()) continue; // 自身由 text 提供
    try {
      const buf = await vscode.workspace.fs.readFile(u);
      const text = Buffer.from(buf).toString("utf8");
      const rel = String(vscode.workspace.asRelativePath(u, false)).replace(/\\/g, "/");
      map[rel] = text;
      const base = rel.split("/").pop();
      if (base) map[base] = text;
      if (docDir && rel.startsWith(docDir + "/")) map[rel.slice(docDir.length + 1)] = text;
    } catch {
      /* 单个文件读失败不影响其它 */
    }
  }
  return map;
}

/// 解析某一行上的 `include` / `import` 目标，并把它们**解析成工作区文件 Uri**。
///
/// 返回 `[{ path, col, end, viaImport, regex, uri }]`；`uri === null` 表示没找到目标
/// （悬停要如实说"未找到"，跳转则返回 null）。
///
/// 解析规则在桥接层 `parseIncludeTargets`（照 JS 解析器的 `parseIncludeTargets` 重写 ——
/// 那个函数**未导出**）；这里只负责"路径 → Uri"：按 `include` 的语义**先相对当前文档目录**，
/// 再退到工作区相对路径 / 裸文件名（与 `buildFilesMap` 的键策略一致）。
async function resolveIncludeTargets(doc, line) {
  const { parseIncludeTargets } = await ensureSml();
  if (!parseIncludeTargets) return [];
  const targets = parseIncludeTargets(line).map((t) => ({ ...t, uri: null }));
  if (!targets.length) return targets;
  let uris = [];
  try {
    uris = await vscode.workspace.findFiles("**/*.sml", "**/node_modules/**", 400);
  } catch {
    return targets;
  }
  const docDir = doc.uri.path.replace(/\/[^/]*$/, "");
  for (const t of targets) {
    if (t.regex) continue; // `re:"…"` 是正则匹配，不是文件路径
    const want = t.path.replace(/\\/g, "/");
    const cands = want.endsWith(".sml") ? [want] : [want, want + ".sml"];
    for (const u of uris) {
      if (u.toString() === doc.uri.toString()) continue;
      const p = String(u.path || u.fsPath || "").replace(/\\/g, "/");
      const rel = String(vscode.workspace.asRelativePath(u, false)).replace(/\\/g, "/");
      const hit = cands.some(
        (c) =>
          p === docDir + "/" + c || // ① 相对当前文档目录（include 的语义）
          p.endsWith("/" + c) || // ② 工作区内的相对路径
          rel === c ||
          rel.split("/").pop() === c.split("/").pop() // ③ 裸文件名兜底
      );
      if (hit) {
        t.uri = u;
        break;
      }
    }
  }
  return targets;
}

/// 定义种类的中文说法（悬停里用）。
const KIND_ZH = { fragment: "片段定义", contract: "契约定义", block: "块", key: "键" };

/// 文件表缓存：键为文档 Uri，值为 `{ version, map }`。
///
/// 为什么需要：`buildFilesMap` 要 `findFiles` + 逐个 `readFile` 整个工作区的 `.sml`。
/// 诊断在每次改动后都要用（已有），悬停/跳转现在也要用 —— 而悬停是**高频**的
/// （鼠标每停一下都会问一次），不缓存就等于每次悬停把全仓读一遍。
/// 以**文档版本号**为键：内容一变（version++）自动重算，不会读到旧表。
const filesCache = new Map();
async function filesMapFor(doc) {
  const key = doc.uri.toString();
  const hit = filesCache.get(key);
  if (hit && hit.version === doc.version) return hit.map;
  const map = await buildFilesMap(doc);
  if (filesCache.size > 20) filesCache.clear(); // 有界，别把长会话堆成内存泄漏
  filesCache.set(key, { version: doc.version, map });
  return map;
}

/// 找出**声明了命名空间 `ns`** 的 include 行，并把它解析成目标文件 Uri。
///
/// 用于 `ns.键` 形式的引用：要跳到定义，先得知道 `ns` 是哪个 `as` 声明的、
/// 那个 `as` 指向哪个文件。判据是「本文档里真的写了 `as ns`」——不做猜测。
async function namespaceTarget(document, ns) {
  const { parseIncludeTargets } = await ensureSml();
  if (!parseIncludeTargets || !ns) return null;
  const lines = document.getText().split("\n");
  for (let i = 0; i < lines.length; i++) {
    const ts = parseIncludeTargets(lines[i]);
    if (!ts.some((t) => t.ns === ns)) continue;
    const tgs = await resolveIncludeTargets(document, lines[i]);
    const hit = tgs.find((t) => t.ns === ns);
    if (hit) return { ...hit, line: i };
  }
  return null;
}

/// 在目标文件里找 `name` 的定义位置（片段 / 契约 / 键块 / 键）。
/// 读不到文件时返回 `null`（悬停/跳转都当作「没找到」，不弹错误）。
async function definitionInFile(uri, name) {
  try {
    const mod = await ensureSml();
    if (!mod || !mod.definitionInText || !uri || !name) return null;
    const txt = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString("utf8");
    return mod.definitionInText(txt, name);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// `@weakdoc X` 找不到 profile ⇒ Information（`W-CLI-001`）
// ---------------------------------------------------------------------------
//
// 解析器**不读文件系统**（`docs/swsml/spec/weakdoc.md` 的 I-17 硬约束），所以
// 「这份 profile 装没装」只有编辑器/工具能回答。这里**只提示、不阻断**：
// Information 级别，不影响保存、格式化与其它诊断。
function profileRootsFor() {
  const roots = [];
  for (const folder of vscode.workspace.workspaceFolders || []) {
    roots.push(path.join(folder.uri.fsPath, ".smlex", "profiles"));
  }
  if (process.platform === "win32") {
    if (process.env.APPDATA) roots.push(path.join(process.env.APPDATA, "sml", "profiles"));
    if (process.env.ProgramData) roots.push(path.join(process.env.ProgramData, "sml", "profiles"));
  } else {
    const xdg = process.env.XDG_CONFIG_HOME
      || (process.env.HOME ? path.join(process.env.HOME, ".config") : "");
    if (xdg) roots.push(path.join(xdg, "sml", "profiles"));
    roots.push("/usr/share/sml/profiles");
  }
  return roots;
}

/// 已安装的 profile 名（只读目录；读不出的目录直接跳过）。
function knownProfileNames() {
  const names = new Set();
  for (const dir of profileRootsFor()) {
    let files;
    try {
      files = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const f of files) if (f.endsWith(".smlex")) names.add(path.basename(f, ".smlex"));
  }
  return names;
}

/// `@weakdoc` 未命中的信息级诊断（与 `smltools` 的 `W-CLI-001` 同码同文案）。
async function missingProfileDiagnostics(doc) {
  const text = doc.getText();
  if (!text.includes("@weakdoc")) return [];
  const mod = await ensureSml();
  if (!mod || typeof mod.missingProfileRefs !== "function") return [];
  return mod.missingProfileRefs(text, knownProfileNames()).map((ref) => {
    const d = new vscode.Diagnostic(
      new vscode.Range(
        new vscode.Position(ref.line, ref.col),
        new vscode.Position(ref.line, Math.max(ref.endCol, ref.col + 1))
      ),
      L("未找到 profile `{0}`（项目 / 用户 / 系统三处都没命中）", ref.name),
      vscode.DiagnosticSeverity.Information
    );
    d.source = "sml";
    d.code = "W-CLI-001";
    return d;
  });
}

async function updateDiagnostics(doc, collection) {
  if (doc.languageId !== "sml") {
    collection.delete(doc.uri);
    return;
  }
  const { diagnose } = await ensureSml();
  const files = await filesMapFor(doc); // ← 没有它，每个 include/import 行都会被标红
  const items = diagnose(doc.getText(), { files });
  const diags = items.map((it) => {
    const range = new vscode.Range(
      new vscode.Position(it.line, it.col),
      new vscode.Position(it.line, Math.max(it.col + 1, it.endCol ?? it.col + 1))
    );
    const d = new vscode.Diagnostic(
      range,
      it.message,
      it.severity === "warning"
        ? vscode.DiagnosticSeverity.Warning
        : vscode.DiagnosticSeverity.Error
    );
    d.source = "sml";
    return d;
  });
  try {
    diags.push(...(await missingProfileDiagnostics(doc)));
  } catch {
    /* 发现失败不该让语法诊断一起消失 */
  }
  collection.set(doc.uri, diags);
}

// ---------------------------------------------------------------------------
// 激活
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 语义高亮：块级类型标注 `<契约名> <块名> { .. }`
// ---------------------------------------------------------------------------
//
// grammar（TextMate 正则）无法知道哪些名字是契约 —— 那是语义，只有解析过文档
// 才知道。故这里按「文档中已定义的契约名」反查块首词，用 decorations 给它上
// 类型色，让「这块数据受哪个契约约束」一眼可见。
function initSemanticHighlight(context) {
  const deco = vscode.window.createTextEditorDecorationType({
    color: new vscode.ThemeColor("symbolIcon.classForeground"),
  });

  const refresh = async (editor) => {
    if (!editor || editor.document.languageId !== "sml") return;
    const mod = await ensureSml();
    if (!mod || !mod.findAnnotatedBlocks) return;
    const text = editor.document.getText();
    const blocks = mod.findAnnotatedBlocks(text, mod.collectContractNames(text));
    editor.setDecorations(
      deco,
      blocks.map(
        (b) => new vscode.Range(b.line, b.col, b.line, b.col + b.length)
      )
    );
  };

  if (vscode.window.activeTextEditor) refresh(vscode.window.activeTextEditor);
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor((e) => refresh(e))
  );

  // 文档变更防抖：契约定义可能刚写完，稍后再反查
  let timer = null;
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.document.languageId !== "sml") return;
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document !== e.document) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => refresh(editor), 200);
    })
  );
}

/// 报告**包内**解析器的指纹：与仓库当前版本对不上 ⇒ 装的是旧包（或源码又改过）。
/// 这条以前只能靠人肉解包比对（HANDOFF §22.2 第 1 条），现在编辑器里就能问到。
function reportVendor() {
  try {
    const fs = require("fs");
    const crypto = require("crypto");
    const b = fs.readFileSync(path.join(__dirname, "vendor", "sml.mjs"));
    const sha = crypto.createHash("sha256").update(b).digest("hex").slice(0, 16);
    log(L("包内解析器 vendor/sml.mjs：{0} B / sha256 {1}", b.length, sha));
    if (b.length === EXPECT_VENDOR.size && sha.startsWith(EXPECT_VENDOR.shaPrefix)) {
      log(L("  ⇒ 与仓库当前版本一致 ✓（含 W16 之后的解析器）"));
    } else {
      log(L("  ⚠️ 与仓库当前版本**不一致**（期望 {0} B / {1}…）", EXPECT_VENDOR.size, EXPECT_VENDOR.shaPrefix));
      log(L("  ⇒ 装的是旧包：重打并重装 VSIX（见 editors/vscode/README 的安装一节）"));
    }
  } catch (e) {
    log(L("包内解析器读取失败：{0}", e && e.message));
  }
}

/// 「.sml 文件没被当成 SML 打开」是「悬浮 / 诊断 / 补全 / 右键菜单**全都没反应**」的
/// 头号原因，而且它**不留任何痕迹**：
///   · provider 是按语言选择器（`{ language: "sml" }`）注册的 ⇒ 语言不符就不会被调用；
///   · 右键菜单项带 `when: editorLangId == sml` ⇒ 直接不显示；
///   · TextMate 语法也绑在 `sml` 这个语言上 ⇒ 连高亮都不生效。
/// 于是「扩展坏了」和「文件没被识别」看起来一模一样。这里把它变成一句话 + 一个按钮。
/// 注意：`workspaceContains:**/*.sml` 让扩展在**工作区里有 .sml 时**也会激活 ——
/// 否则语言模式不对时扩展压根不激活，这段检查根本跑不到（鸡生蛋问题）。
function initLanguageGuard(context) {
  const warned = new Set();
  const check = async (doc) => {
    if (!doc || !/\.sml$/i.test(doc.fileName || "")) return;
    if (doc.languageId === "sml") return;
    const key = doc.uri.toString() + "@" + doc.languageId;
    if (warned.has(key)) return;
    warned.add(key);
    log(L("⚠️ {0} 当前语言模式是「{1}」—— SML 的悬浮 / 诊断 / 补全 / 右键菜单都不会生效", doc.fileName, doc.languageId));
    const setSmlLabel = L("设为 SML");
    const openSelfcheckLabel = L("打开自检");
    const pick = await vscode.window.showWarningMessage(
      L("SML：这个 .sml 文件的语言模式是「{0}」，所以悬浮 / 诊断 / 右键菜单都没有反应。", doc.languageId),
      setSmlLabel,
      openSelfcheckLabel
    );
    if (pick === setSmlLabel) {
      try {
        await vscode.languages.setTextDocumentLanguage(doc, "sml");
        log(L("已把该文件语言模式改为 sml ✓"));
      } catch (e) {
        log(L("改语言模式失败：{0}", e && e.message));
        log(L("  ⇒ 本窗口没有注册 `sml` 语言 ⇒ 扩展**没有被加载**（被禁用 / 受限模式 / 未安装），此时连右键菜单都不会出现。"));
        vscode.window.showErrorMessage(
          L("改不成功：本窗口没有注册 SML 语言 —— 扩展没被加载（检查是否被禁用、是否处于受限模式）。")
        );
      }
    } else if (pick === openSelfcheckLabel) {
      vscode.commands.executeCommand("sml.selfCheck");
    }
  };
  context.subscriptions.push(vscode.workspace.onDidOpenTextDocument((d) => check(d)));
  vscode.workspace.textDocuments.forEach((d) => check(d));
  // 启动时先报一句「sml 语言是否已注册」—— 这是「扩展到底加载了没有」的判据
  if (vscode.languages.getLanguages) {
    vscode.languages.getLanguages().then(
      (langs) => {
        const has = langs.includes("sml");
        log(L("SML 语言已注册：{0}", has ? L("✓") : L("✗ —— 扩展没被加载（被禁用 / 受限模式 / 未安装），此时连右键菜单都不会出现")));
        if (!has) log(L("  ⇒ 修复：扩展面板里确认 snoware.sml-lang 已启用、未被「限制模式」拦下，然后重启窗口。"));
      },
      () => {}
    );
  }
}

/// 「应用特殊颜色」：把光标处 / 选中的词登记成 HL-cfg.sml 里的一组，并立即生效。
///
/// 为什么带「单元识别」这道闸门：特殊颜色若只按字面匹配，`active` 这类词会被染到
/// 注释、字符串、无关的键上 —— 一处着色、满屏变色。SML 里「单元」是**语法位置**的概念
/// （契约名 / 片段名 / 类型名 / 键 / 指令），所以默认只染语法位置；用户坚持按普通词染，
/// 也可以显式选「按普通词着色」（`unit: text`）。
///
/// 配置写在**文件**里（HL-cfg.sml，随仓库走），不是编辑器私有状态 —— 换机器、换人
/// 都能拿到同样的颜色，也能直接手写编辑（这正是「可以编写或选择」里的后半句）。
function initApplyColor(context) {
  const PRESETS = [
    { label: L("$(circle-filled) 琥珀 #ff9f43"), color: "#ff9f43" },
    { label: L("$(circle-filled) 天青 #4ec9b0"), color: "#4ec9b0" },
    { label: L("$(circle-filled) 品红 #d16d9e"), color: "#d16d9e" },
    { label: L("$(circle-filled) 蓝紫 #9a7fd1"), color: "#9a7fd1" },
    { label: L("$(circle-filled) 橙红 #e06c75"), color: "#e06c75" },
    { label: L("$(circle-filled) 草绿 #98c379"), color: "#98c379" },
    { label: L("$(circle-filled) 金黄 #e5c07b"), color: "#e5c07b" },
    { label: L("$(circle-filled) 灰蓝 #7f8c9b"), color: "#7f8c9b" },
    { label: L("$(symbol-color) 自定义…（#RRGGBB 或主题色 id）"), color: null },
  ];
  context.subscriptions.push(
    vscode.commands.registerCommand("sml.applySpecialColor", async () => {
      const ed = vscode.window.activeTextEditor;
      if (!ed) return vscode.window.showInformationMessage(L("先在 .sml 文件里选中一个词（或把光标放在词上）"));
      const mod = await ensureSml();
      if (!mod || !mod.detectUnitKind || !mod.stringify) {
        return vscode.window.showErrorMessage(L("解析器不可用（详见「输出 → SML」）"));
      }
      const sel = ed.selection;
      let word = "";
      if (!sel.isEmpty) {
        word = ed.document.getText(sel);
      } else {
        const r = ed.document.getWordRangeAtPosition(sel.active, /[@&]?[A-Za-z0-9_\u4e00-\u9fa5.\-]+/);
        if (r) word = ed.document.getText(r);
      }
      word = word.trim().replace(/^[@&]/, "");
      if (!word || /\s/.test(word)) {
        return vscode.window.showInformationMessage(L("请选中**一个词**（不含空白）再应用特殊颜色"));
      }

      const text = ed.document.getText();
      let kind = mod.detectUnitKind(text, word);
      if (!kind) {
        const colorAsTextLabel = L("按普通词着色");
        const cancelLabel = L("取消");
        const pick = await vscode.window.showWarningMessage(
          L("「{0}」在本文档里不是可识别的语法单元（契约 / 片段 / 类型 / 键 / 指令）。", word) +
            L("特殊颜色默认只对语法单元生效 —— 这样它不会染到注释和字符串里的同名文字。"),
          colorAsTextLabel,
          cancelLabel
        );
        if (pick !== colorAsTextLabel) return;
        kind = "text";
      }

      const COLOR = await vscode.window.showQuickPick(PRESETS, {
        placeHolder: L("给「{0}」（识别为 {1}{2}）选一个颜色", word, kind, kind === "text" ? L("：普通词") : ""),
      });
      if (!COLOR) return;
      let color = COLOR.color;
      if (!color) {
        color = await vscode.window.showInputBox({
          prompt: L("颜色：十六进制（#ff9f43）或主题色 id（editorError.foreground / charts.yellow）"),
          value: "#ff9f43",
          validateInput: (v) =>
            /^#[0-9a-fA-F]{6}$/.test(v) || /^[a-zA-Z][\w.]*$/.test(v)
              ? null
              : L("形如 #ff9f43 或 editorError.foreground"),
        });
        if (!color) return;
      }

      const hl = require("./highlight.js");
      const p = hl.configPath ? hl.configPath() : null;
      if (!p) {
        return vscode.window.showErrorMessage(L("请先打开一个工作区文件夹 —— HL-cfg.sml 写在工作区根目录"));
      }
      // 组名要能当 SML 键（不含空白；`-` 与 `.` 合法）
      const groupName = `${kind}_${word}`.replace(/[^\p{L}\p{N}_.\-]/gu, "-");
      const block = mod.stringify({ [groupName]: { words: [word], color, unit: kind } });
      const header = fs.existsSync(p)
        ? ""
        : "# SML 自定义高亮配置（由「SML: 应用特殊颜色」生成；本文件自身也是 SML）\n" +
          "#\n" +
          "# 每个顶层块 = 一组：words 必填；color / background / bold / italic / underline /\n" +
          "# matchCase 可选；unit 可选，限定只对某种**语法单元**生效\n" +
          "# （contract / fragment / type / key / directive；缺省或 text = 按普通词着色）。\n";
      try {
        fs.appendFileSync(p, header + (header ? "\n" : "\n") + block + "\n", "utf-8");
      } catch (e) {
        return vscode.window.showErrorMessage(L("写入 HL-cfg.sml 失败：{0}", e && e.message));
      }
      await hl.reload(false);
      log(L("应用特殊颜色：{0}（{1}）→ {2}，已写入 {3}", word, kind, color, p));
      vscode.window.showInformationMessage(
        L("已写入 {0}：{1} → {2}（立即生效；该文件可直接手写编辑）", path.basename(p), groupName, color)
      );
    })
  );
}

/// 自检：把「为什么没反应」的每一环摊开写进「输出 → SML」。
/// 它只**报告**，不做任何修改 —— 排查工具不该顺手改状态。
function initSelfCheck(context) {
  context.subscriptions.push(
    vscode.commands.registerCommand("sml.selfCheck", async () => {
      channel().show(true);
      log("");
      log(L("========== SML 扩展自检 =========="));
      log(L("时间：{0}", new Date().toLocaleString()));
      try {
        const pkg = (context.extension && context.extension.packageJSON) || {};
        log(L("扩展：snoware.sml-lang {0}（目录 {1}）", pkg.version || "?", context.extensionPath));
      } catch { /* 拿不到版本不影响自检 */ }

      const mod = await ensureSml();
      log(L("桥接层 sml-parse.mjs：{0}", mod ? L("已加载 ✓") : L("**未加载 ✗**") + (smlLoadError ? L(" —— {0}", smlLoadError.message || smlLoadError) : "")));
      reportVendor();
      if (!mod) {
        log(L("⇒ 解析器不可用：补全 / 悬浮 / 诊断 / 跳转**全部失效**。先修上面那条报错，或重装扩展。"));
        log(L("========== 自检结束 =========="));
        return;
      }

      // 命令是否注册（能直接判出「装的是旧包」：旧包里没有 sml.specialHighlight）
      let cmds = [];
      try { cmds = await vscode.commands.getCommands(true); } catch { /* 忽略 */ }
      const need = ["sml.specialHighlight", "sml.clearSpecialHighlight", "sml.selfCheck"];
      log(L("命令注册：{0}", need.map((c) => c + (cmds.includes(c) ? " ✓" : " ✗")).join("  ")));
      if (!cmds.includes("sml.specialHighlight")) log(L("  ⇒ 缺 `sml.specialHighlight` ⇒ **装的是旧包**，重装 VSIX 即可"));

      // `sml` 语言是否已注册：判「扩展到底加载了没有」。没注册时，语言模式改不回 SML，
      // 右键菜单也不会出现 —— 这是「看起来像扩展坏了」的另一种真身。
      try {
        const langs = await vscode.languages.getLanguages();
        log(L("SML 语言已注册：{0}", langs.includes("sml") ? "✓" : L("✗ —— 扩展没被加载（被禁用 / 受限模式 / 未安装）")));
      } catch { /* 拿不到不影响后续 */ }

      const ed = vscode.window.activeTextEditor;
      if (!ed) {
        log(L("当前没有打开的编辑器（provider 只对已打开的 .sml 生效）。"));
        log(L("========== 自检结束 =========="));
        return;
      }
      const doc = ed.document;
      log(L("当前文件：{0}", doc.uri.fsPath));
      log(L("语言模式：languageId = {0}{1}", doc.languageId, doc.languageId === "sml" ? " ✓" : L(" ⚠️ **不是 sml** ⇒ 所有 provider 都不生效（右下角点语言模式改成 SML）")));
      if (doc.languageId !== "sml") { log(L("========== 自检结束 ==========")); return; }

      const text = doc.getText();
      // 自检也要带文件表：否则凡含 include 的文档都会被判"校验失败"（同诊断那条根因）
      const files = await buildFilesMap(doc);
      const r = mod.parseSafe ? mod.parseSafe(text, { files }) : { ok: true };
      log(L("文档校验：{0}", r.ok ? L("通过 ✓") : L("**失败 ✗** → {0}", r.error)));
      if (!r.ok) log(L("  ⇒ 两点后果：① 诊断面板有红字；② 悬浮的「展开」那半段不会出现（它还要求整份文档全绿）"));

      const names = mod.collectContractNames ? mod.collectContractNames(text) : [];
      const frags = mod.collectFragmentNames ? mod.collectFragmentNames(text) : [];
      log(L("本文档声明的契约：{0}", names.length ? names.join("、") : L("（无）")));
      log(L("本文档声明的片段：{0}", frags.length ? frags.join("、") : L("（无）")));

      const sel = ed.selection;
      const wr = doc.getWordRangeAtPosition(sel.active, /[@&]?[A-Za-z0-9_\u4e00-\u9fa5.\-]+/);
      const word = wr ? doc.getText(wr) : "";
      const name = word.startsWith("&") ? word.slice(1) : word;
      log(L("光标下的词：{0}{1}", JSON.stringify(word), wr ? L("（第 {0} 行第 {1} 列）", wr.start.line + 1, wr.start.character + 1) : L("（此处没有词）")));

      if (names.includes(name)) {
        let inst = null;
        try { inst = mod.contractInstance ? mod.contractInstance(text, name) : null; } catch { /* 忽略 */ }
        log(L("契约 `{0}`：声明 ✓；实例 {1}", name,
          inst ? L("✓（块 `{0}`，第 {1} 行）⇒ 悬浮会显示「填入默认值后的结构」", inst.key, inst.line + 1)
               : L("✗ ⇒ 悬浮**只显示声明**")));
        if (!inst) log(L("  取不到实例的常见原因：文档没通过校验 / 没有**顶层** `@is {0}` 块", name));
      } else {
        log(L("⇒ 光标不在契约名上：悬浮的契约展开只对**契约名**生效（`@is X` / `@contract X` 里的 X）"));
      }

      const def = mod.findDefinition
        ? mod.findDefinition(text, name, word.startsWith("&") ? "fragment" : "contract")
        : null;
      log(L("跳转到定义：{0}", def ? L("✓ 会跳到第 {0} 行第 {1} 列", def.line + 1, def.col + 1) : L("✗ 找不到同名定义（只做文档级同名匹配）")));
      log(L("========== 自检结束 =========="));
      vscode.window.showInformationMessage(L("SML 自检完成：结果在「输出 → SML」面板"));
    })
  );
}

// ---------------------------------------------------------------------------
// `.smlex` profile 发现（三命名空间；工具侧规则，库不参与）
// ---------------------------------------------------------------------------
// 项目 <ws>/.smlex/profiles、用户全局、系统：按名先命中者胜。编辑器只消费 `hints`
// （补全词表 + 悬停说明）；`checks` / `emit` 归工具侧，这里不解释。
// 不按 `applies_to` 自动挂载 —— profile 只由文档里的 `@weakdoc` 显式引用（smlex.md §3.1）。

const PROFILE_FIELDS = [
  { n: "name", d: L("必填：必须与文件名 stem 一致") },
  { n: "version", d: L("必填：profile 格式版本，当前为 1") },
  { n: "description", d: L("可选：一句话说明，编辑器悬停时显示") },
  { n: "applies_to", d: L("可选：适用范围（glob / requires），只提示不自动挂") },
  { n: "checks", d: L("可选：只读检查清单（工具侧 --lint 执行）") },
  { n: "hints", d: L("可选：编辑器词表（keys / values）") },
  { n: "emit", d: L("可选：按后端分块的生成参数") },
].map((f) => ({
  label: f.n,
  kind: CK("Property", 0),
  detail: L("profile 字段：{0}", f.d),
  insertText: ["applies_to", "checks", "hints", "emit"].includes(f.n)
    ? `${f.n} {\n\t$0\n}`
    : `${f.n}: $0`,
  insertTextFormat: INSERT_SNIPPET,
}));

function profileRoots() {
  const roots = [];
  for (const f of vscode.workspace.workspaceFolders || []) {
    roots.push({ scope: L("项目"), dir: path.join(f.uri.fsPath, ".smlex", "profiles") });
  }
  if (process.platform === "win32") {
    if (process.env.APPDATA) roots.push({ scope: L("用户"), dir: path.join(process.env.APPDATA, "sml", "profiles") });
    if (process.env.ProgramData) roots.push({ scope: L("系统"), dir: path.join(process.env.ProgramData, "sml", "profiles") });
  } else {
    const xdg = process.env.XDG_CONFIG_HOME || (process.env.HOME ? path.join(process.env.HOME, ".config") : "");
    if (xdg) roots.push({ scope: L("用户"), dir: path.join(xdg, "sml", "profiles") });
    roots.push({ scope: L("系统"), dir: "/usr/share/sml/profiles" });
  }
  return roots;
}

let profilesCache = null;
function profilesOf(mod) {
  if (profilesCache) return profilesCache;
  const out = new Map();
  for (const { scope, dir } of profileRoots()) {
    let files;
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".smlex")); } catch { continue; }
    for (const file of files) {
      const name = path.basename(file, ".smlex");
      if (out.has(name)) continue;                 // 高层先命中者胜
      let text;
      try { text = fs.readFileSync(path.join(dir, file), "utf-8"); } catch { continue; }
      const fields = mod.parseProfileFields ? mod.parseProfileFields(text) : null;
      if (!fields) continue;
      out.set(name, { scope, file: path.join(dir, file), mismatch: !!fields.name && fields.name !== name, ...fields });
    }
  }
  profilesCache = out;
  return out;
}

function activate(context) {
  const collection = vscode.languages.createDiagnosticCollection("sml");
  context.subscriptions.push(collection, channel());
  log(L("扩展激活（{0}）—— 有「没反应」的地方，执行命令 `SML: 自检`", new Date().toLocaleString()));

  // 启动自检：解析器不可用时明确告知，避免「补全静默失效」无从排查
  ensureSml().then((m) => {
    if (m) {
      log(L("解析器加载成功 ✓（补全 / 悬浮 / 跳转 / 诊断可用）"));
    } else {
      log(L("解析器加载失败 ✗{0}", smlLoadError ? L("：{0}", smlLoadError.message || smlLoadError) : ""));
      vscode.window.showWarningMessage(
        L("SML 扩展：解析器加载失败，补全与错误提示不可用（详见「输出 → SML」）。")
      );
    }
  });

  // 变更即校验（防抖，避免大文件频繁解析）
  let timer = null;
  const schedule = (doc) => {
    if (doc.languageId !== "sml") return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => updateDiagnostics(doc, collection), 200);
  };

  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument((doc) => updateDiagnostics(doc, collection)),
    vscode.workspace.onDidChangeTextDocument((e) => schedule(e.document)),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      // 存盘的可能正是**被包含的那个文件**：文件表缓存必须整体失效 ——
      // 它的键是「当前文档的 version」，别的文件存盘时当前文档并没变，会一直读到旧内容。
      // profile 同理：改了 .smlex 里的 hints，补全不能一直读旧词表。
      filesCache.clear();
      profilesCache = null;
      return updateDiagnostics(doc, collection);
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => collection.delete(doc.uri))
  );

  // 已打开的文档立即校验一次
  vscode.workspace.textDocuments.forEach((doc) => updateDiagnostics(doc, collection));

  // —— 补全 ——
  const provider = {
    async provideCompletionItems(document, position) {
      const linePrefix = document
        .lineAt(position)
        .text.slice(0, position.character);
      const fullText = document.getText();
      const mod = await ensureSml();
      if (!mod) return [];
      const {
        collectContractNames, collectFragmentNames, collectKeys, collectTypeNames,
        collectFeatagNames, collectWeakDocs, declBodyKind,
      } = mod;
      const items = [];
      const contractNames = collectContractNames(fullText);
      const typeNames = collectTypeNames(fullText);
      // 光标落在哪种声明体里（`@contract` / `@type` / `@weakbind`），都不在则 null。
      // 声明体的 `字段: X` 是**类型位**，数据块的是**值位** —— 两者补全候选不同。
      const declKind = declBodyKind ? declBodyKind(fullText, document.offsetAt(position)) : null;

      // SML 标识符可含中文（如契约名 `受理人`），故所有位置匹配统一用 CJK 感知的字符类
      // `[A-Za-z0-9_\u4e00-\u9fa5]`，避免 \w 把中文名整个漏掉导致补全/标注失效。
      const ID = "A-Za-z0-9_\\u4e00-\\u9fa5";
      // 特性名 / 版本字面量 / profile 名这一组允许 `.` 与 `-`（`type.featag`、`5.0`、`api-docs`）。
      const DOT_ID = "A-Za-z0-9_.\\-\\u4e00-\\u9fa5";
      const isProfileFile = document.fileName.endsWith(".smlex");
      const profiles = profilesOf(mod);
      const activeProfiles = collectWeakDocs ? collectWeakDocs(fullText) : [];

      // 1) 行首或 @ 触发：指令
      if (new RegExp(`(^|\\s)@[${ID}]*$`).test(linePrefix) || /^\s*$/.test(linePrefix)) {
        items.push(...DIRECTIVES);
      }

      // 1b) 行首：契约名直接作块级类型标注 `<契约名> <块名> { .. }`
      //     （与既有裸块同形，零新语法；需 @feature enable typed-block 才校验）
      //     声明体里行首是字段名，不是块头 —— 那里由 2) 管。
      //     多契约块头 `A B item {`：已写下的每个契约词后面都要继续补下一个，
      //     故这里匹配「若干标识符 + 空白」的前缀（含尾随空格），不能只认单个词。
      const BLOCK_HEAD_RE = new RegExp(`^\\s*(?:[${ID}]+\\s+)*[${ID}]*\\s*$`);
      if (!declKind && BLOCK_HEAD_RE.test(linePrefix) && !linePrefix.includes("@")) {
        for (const n of contractNames) {
          items.push({
            label: n,
            kind: CK("Struct", 0),
            detail: L("契约名 · 块级类型标注 `<契约名> <块名> { }`"),
            documentation: new vscode.MarkdownString(
              L("以契约名作为块前缀，声明该块即校验：\n\n```sml\n{0} 实例名 {\n  ...\n}\n```\n\n等价于在块内首行写 `@is {1}`。需 `@feature enable typed-block`。", n, n)
            ),
          });
        }
      }

      // 1c) @feature <动词> 之后：特性名。字符类必须含 `.`，
      //     否则用户打到 `type.` 时正则失配 ⇒ 带域特性一个都补不出来。
      if (new RegExp(`@feature\\s+(?:base|enable|disable|mode|whitelist|blacklist)\\s+[${DOT_ID}]*$`).test(linePrefix)) {
        items.push(...FEATURE_NAMES);
      }

      // 1d) @version 之后：版本集（Edition）。代号与数字等价，不是 v1/v2 的序号表。
      if (new RegExp(`@version\\s+[${DOT_ID}"]*$`).test(linePrefix)) {
        items.push(...EDITION_COMPLETIONS);
      }

      // 1e) @weakdoc 之后：三命名空间里实际存在的 profile 名（只列找得到的，不猜）
      if (new RegExp(`@weakdoc\\s+[${DOT_ID}]*$`).test(linePrefix)) {
        for (const [name, p] of profiles) {
          items.push({
            label: name,
            kind: CK("Module", 0),
            detail: L("profile（{0}）：{1}", p.scope, p.description || p.file),
            documentation: new vscode.MarkdownString(
              L("`.smlex` profile：{0}\n\n来源（{1}）：`{2}`\n\n{3}",
                name, p.scope, p.file,
                p.mismatch
                  ? L("⚠️ name 与文件名 stem 不一致，工具侧会报错")
                  : L("只由 `@weakdoc` 显式挂载，不按 applies_to 自动挂。"))
            ),
          });
        }
      }

      // 1f) @weakbind 之后：本文档定义过的契约名（形状仍由宿主内置表给）
      if (new RegExp(`@weakbind\\s+[${DOT_ID}]*$`).test(linePrefix)) {
        for (const n of contractNames) {
          items.push({ label: n, kind: CK("Struct", 0), detail: L("契约名（弱绑定）") });
        }
      }

      // 1g) 块头 `!` 之后：契约里声明过的 featag 名。
      //     `!any` / `!strict-paths` 是契约级开关，不出现在块头，故过滤掉。
      if (/![A-Za-z0-9_.\-\u4e00-\u9fa5]*$/.test(linePrefix) && collectFeatagNames) {
        for (const n of collectFeatagNames(fullText)) {
          if (n === "any" || n === "strict-paths") continue;
          items.push({ label: n, kind: CK("Enum", 0), detail: L("featag：{0}", n) });
        }
      }

      // 1h) `.smlex` 自身就是普通 SML 文档：补 v1.0 的顶层字段
      if (isProfileFile && /^\s*[A-Za-z0-9_]*$/.test(linePrefix)) {
        items.push(...PROFILE_FIELDS);
      }

      // 1i) hints 只服务**显式挂载**的 profile：applies_to 命中也不自动挂（smlex.md §3.1）
      for (const ref of activeProfiles) {
        const p = profiles.get(ref);
        if (!p) continue;
        for (const k of p.keys || []) {
          items.push({
            label: k,
            kind: CK("Property", 0),
            detail: L("profile {0} 的 hints.keys", ref),
            insertText: k + ": ",
          });
        }
        const valueKey = /^\s*([\w.\-]+)\s*:\s*$/.exec(linePrefix)?.[1];
        for (const v of p.values?.[valueKey] || []) {
          items.push({
            label: v,
            kind: CK("Constant", 0),
            detail: L("profile {0} 的 hints.values.{1}", ref, valueKey),
          });
        }
      }

      // 2) 声明体（`@contract` / `@weakbind` 的字段规格）里冒号之后是**类型位**：
      //    内置类型 + **组合契约** + **@type 自定义类型**。契约名放这里才有意义
      //    （`address: Address` 表示字段值是另一个契约）；放到数据块的值位就是
      //    「写下来只是个裸词字符串」的噪音。
      const isDeclBody = declKind === "contract" || declKind === "weakbind";
      if (isDeclBody) {
        const typeItems = [
          ...CONTRACT_TYPES,
          ...contractNames.map((n) => ({
            label: n,
            kind: CK("Struct", 0),
            detail: L("契约（组合：字段类型是另一个契约）"),
          })),
          ...typeNames.map((n) => ({
            label: n,
            kind: CK("TypeParameter", 0),
            detail: L("自定义类型（@type 声明的模式）"),
          })),
        ];
        if (new RegExp(`:\\s*[${ID}]*$`).test(linePrefix)) items.push(...typeItems);
        else items.push(...MODIFIERS, ...typeItems);
      }

      // 2b) @type 模式体内：模式关键字（中英）与字符类
      if (declKind === "type") {
        if (new RegExp(`(类|class)\\s*:\\s*[${ID}]*$`).test(linePrefix)) items.push(...PATTERN_CLASSES);
        else items.push(...PATTERN_KEYWORDS, ...PATTERN_CLASSES);
      }

      // 3) 值位置（冒号后，数据块）：常量 / 片段引用。
      //    这里**不给**契约名与 @type 类型 —— 值位写它们只是裸词字符串，
      //    契约要用块头标注或 `@is` 应用（类型位在 2)）。
      if (new RegExp(`:\\s*[${ID}]*$`).test(linePrefix) && !isDeclBody && declKind !== "type") {
        items.push(...CONSTANTS);
        for (const n of collectFragmentNames(fullText)) {
          items.push({
            label: "&" + n,
            kind: CK("Reference", 0),
            detail: L("片段引用（展开为片段内容）"),
            insertText: "&" + n,
          });
        }
      }

      // 4) @is 之后：契约名；@is type( 之后：契约名并自动补右括号
      if (new RegExp(`@is\\s+type\\([${ID}]*$`).test(linePrefix)) {
        for (const n of contractNames) {
          items.push({
            label: n,
            kind: CK("Struct", 0),
            detail: L("契约名（类型标注形式 @is type(契约名)）"),
            insertText: n + ")",
          });
        }
      } else if (new RegExp(`@is\\s+[${ID}]*$`).test(linePrefix)) {
        for (const n of contractNames) {
          items.push({
            label: n,
            kind: CK("Struct", 0),
            detail: L("契约名"),
          });
        }
      }

      // 4b) `@is <契约名> ` 之后：严格度档位。注意顺序 —— 必须排在 4) 的
      //     `@is\s+[ID]*$` 之后，否则 `@is C`（只有一个词）会被这一条先吃掉。
      if (new RegExp(`@is\\s+[${ID}]+\\s+[${ID}]*$`).test(linePrefix)) {
        items.push(...STRICTNESS);
      }

      // 5) 行首键名补全（同文档出现过的键）
      if (!declKind && new RegExp(`^\\s*[${ID}]*$`).test(linePrefix) && !linePrefix.includes("@")) {
        for (const k of collectKeys(fullText)) {
          items.push({
            label: k,
            kind: CK("Property", 0),
            detail: L("本文档中出现过的键"),
            insertText: `${k}: `,
          });
        }
      }

      // 6) include / import 的**路径位置**：列出工作区里的 `.sml`（相对当前文档目录优先）。
      //    这是"模块化语法在编辑器里能用"的一半 —— 另一半是跳转（见 provideDefinition）。
      if (/^[\t ]*@?(include|import)[\t ]/.test(linePrefix)) {
        const opened = (linePrefix.match(/"/g) || []).length % 2 === 1; // 引号已开、未闭合
        // 不过滤"本行已用过的目标"：用户可能正想把这一处**改指到**别的文件，
        // 而 VS Code 本身会按已输入内容过滤，重复列出来的代价很小。
        let uris = [];
        try {
          uris = await vscode.workspace.findFiles("**/*.sml", "**/node_modules/**", 400);
        } catch {
          uris = [];
        }
        const docDir = document.uri.path.replace(/\/[^/]*$/, "");
        for (const u of uris) {
          if (u.toString() === document.uri.toString()) continue;
          const p = String(u.path || u.fsPath || "").replace(/\\/g, "/");
          const rel = String(vscode.workspace.asRelativePath(u, false)).replace(/\\/g, "/");
          // 展示与插入都用"相对当前文档目录"的写法（include 就是按那个解析的）
          const label = docDir && p.startsWith(docDir + "/") ? p.slice(docDir.length + 1) : rel;
          items.push({
            label,
            kind: CK("File", 0),
            detail: L("被包含文件（工作区内）"),
            insertText: opened ? label : '"' + label + '"',
          });
        }
      }

      return items;
    },
  };
  context.subscriptions.push(
    vscode.languages.registerCompletionItemProvider(
      { language: "sml", scheme: "file" },
      provider,
      "@",
      ":",
      "&",
      " "
    )
  );

  // —— 悬浮说明：契约展开结果 + 指令关键字 ——
  const hoverProvider = {
    async provideHover(document, position) {
      const range = document.getWordRangeAtPosition(position, /[@&]?[A-Za-z0-9_\u4e00-\u9fa5.\-]+/);
      if (!range) return null;
      const word = document.getText(range);

      // 契约名（`@is Server` / `@contract Server` 里的 Server）→ 显示契约展开结果。
      // 内容由桥接层组装（纯文本，可脱离 VSCode 单测），这里只做包装。
      const mod = await ensureSml();

      // include / import 的**路径**上：显示解析结果（找到 ✓ / 未找到 ✗ + 目标顶层键）。
      // 为什么单独做：`getWordRangeAtPosition` 的字符类不含 `/`，路径跨目录时会只拿到尾段。
      {
        const line = document.lineAt(position).text;
        if (/^[\t ]*@?(include|import)[\t ]/.test(line)) {
          const tgs = await resolveIncludeTargets(document, line);
          const hit = tgs.find((t) => position.character >= t.col - 1 && position.character <= t.end + 1);
          if (hit) {
            let md;
            if (hit.regex || String(hit.path).includes("*")) {
              // 通配 / 正则目标不是一个真实文件 ⇒ 不能走下面的"找到/未找到"。这里改为给出
              // **命中几个**：命中 0 个时解析器是**静默**的（与 Rust 同语义），所以这句话
              // 是用户唯一的线索 —— 编辑器必须说清楚，别让它埋没。
              const kind = hit.regex ? L("正则") : L("通配");
              md = L("**{0} include**：`{1}`", kind, hit.path);
              const hits =
                mod && mod.expandIncludePaths
                  ? mod.expandIncludePaths(await filesMapFor(document), hit.path)
                  : null;
              if (hits) {
                const names = hits.map((h) => String(h).split("/").pop());
                md += hits.length
                  ? L("\n\n在**被包含文件所在目录**里命中 **{0}** 个：{1}", hits.length, names.slice(0, 10).join("、") + (names.length > 10 ? " …" : ""))
                  : L("\n\n⚠️ **一个都没命中**：解析器会**静默**展开为空（与 Rust 一致）—— 检查模式、以及「模式里的目录部分决定在哪个目录里找」（不递归子目录）。");
              }
              if (hit.regex) {
                md += L("\n\n受限正则（与 Rust 的 `sml-regex` 同一子集）：无分组 / 交替 / `{n,m}` / `\\d`；那些写法里的字符按**字面**处理。模式长度 ≤ 256，需 `@feature enable regex-include`。");
              } else {
                md += L("\n\n通配（`*`）需 `@feature enable glob-include`。");
              }
            } else if (hit.uri) {
              md = L("**被包含文件**：`{0}` ✓\n\nF12 / Ctrl+Click 可跳过去。", String(hit.uri.fsPath || hit.uri.path));
              try {
                const t = Buffer.from(await vscode.workspace.fs.readFile(hit.uri)).toString("utf8");
                const keys = mod && mod.collectKeys ? mod.collectKeys(t) : [];
                if (keys.length) {
                  md += L("\n\n**该文件顶层键**：{0}", keys.slice(0, 12).join("、") + (keys.length > 12 ? " …" : ""));
                }
              } catch {
                /* 读不到内容就只显示路径 */
              }
            } else {
              md = L("**未找到目标**：`{0}`\n\n相对路径按**被包含文件所在目录**解析；检查文件名与是否在工作区内。", hit.path);
            }
            return new vscode.Hover(new vscode.MarkdownString(md));
          }
          // `as ns` 别名上：**这个命名空间里到底有什么**。
          // 为什么单独做：别名是「一整个作用域的入口」，而此前停在 `as ui.base` 上
          // 什么都不显示（路径分支的区间只覆盖引号里的路径）。
          const alias = tgs.find(
            (t) => t.ns && position.character >= t.nsCol - 1 && position.character <= t.nsEnd + 1
          );
          if (alias && mod && mod.namespaceHoverMarkdown) {
            // 文档解析失败时（例如某个 include 目标缺失）退化为「被包含文件里出现的键」：
            // 悬停里只说「取不到」对写文档毫无帮助，而目标文件是能读到的。
            let fb = [];
            if (alias.uri) {
              try {
                const t = Buffer.from(await vscode.workspace.fs.readFile(alias.uri)).toString("utf8");
                fb = mod.collectKeys ? mod.collectKeys(t) : [];
              } catch {
                /* 读不到就没有近似值 */
              }
            }
            const md = mod.namespaceHoverMarkdown(
              document.getText(),
              alias.ns,
              await filesMapFor(document),
              fb
            );
            if (md) return new vscode.Hover(new vscode.MarkdownString(md), range);
          }
        }
      }

      if (mod && mod.contractHoverMarkdown && mod.collectContractNames) {
        const text = document.getText();
        const contractNames = mod.collectContractNames(text);
        if (contractNames.includes(word)) {
          const md = mod.contractHoverMarkdown(text, word);
          if (md) {
            // 「只显示声明、没有展开」是最容易被当成「功能坏了」的一种情况，
            // 故把**原因**写进输出面板（同一文档版本只解释一次，免得鼠标划过就刷屏）。
            const key = document.uri.toString() + "@" + document.version;
            if (!explained.has(key)) {
              if (explained.size > 200) explained.clear();
              explained.add(key);
              let inst = null;
              try { inst = mod.contractInstance ? mod.contractInstance(text, word) : null; } catch { /* 忽略 */ }
              if (!inst) {
                const r = mod.parseSafe ? mod.parseSafe(text) : { ok: true };
                log(L("悬停「{0}」：只显示契约声明（取不到实例）", word));
                log(!r.ok
                  ? L("  原因：文档未通过校验 —— {0}", r.error)
                  : L("  原因：文档能解析，但没有用 `@is {0}` 或 `{1} 块名 {` 标注的块", word, word));
              }
            }
            return new vscode.Hover(new vscode.MarkdownString(md), range);
          }
        }

        // 自定义类型（`@type`）：停在类型名上 → 匹配签名 + 模式原文。
        // 两个位置都会命中：`@type name: 规则编号 {` 的定义处，以及契约字段的
        // 类型位（`编号: 规则编号`）。排在块名之前 —— 类型名与块名同名时类型才是答案。
        if (mod && mod.typeHoverMarkdown && mod.collectTypeNames) {
          const typeNames = mod.collectTypeNames(text);
          if (typeNames.includes(word)) {
            const md = mod.typeHoverMarkdown(text, word);
            if (md) return new vscode.Hover(new vscode.MarkdownString(md), range);
          }
        }

        // 块名（`primary {` / `Server primary {`）→ 显示这个块的结构 + 它应用的契约。
        // 为什么要做：块名上的悬停此前**什么都不显示**（只认契约名与关键字），
        // 而用户最常停的地方就是块名 —— 于是「悬停没用」的印象多半来自这里。
        if (mod.blockHoverMarkdown) {
          const lineText = document.lineAt(position.line).text;
          const bm = /^(\s*)([^\s:{}]+)(?:\s+([^\s{}]+))?\s*\{\s*(?:[#/].*)?$/.exec(lineText);
          if (bm) {
            const headCol = bm[1].length;
            const headEnd = headCol + bm[2].length;
            const nameCol = bm[3] ? lineText.indexOf(bm[3], headEnd) : -1;
            const c = position.character;
            const onHead = c >= headCol && c <= headEnd;
            const onName = nameCol >= 0 && c >= nameCol && c <= nameCol + bm[3].length;
            if (onHead || onName) {
              const md = mod.blockHoverMarkdown(text, position.line, contractNames);
              if (md) return new vscode.Hover(new vscode.MarkdownString(md), range);
            }
          }
        }

        // 字段级：契约声明里停在字段名上（`port: int default 5432`），或数据区里停在
        // 属于某契约的键上 → 给类型 / 枚举 / 默认值 / 区间 / 必填可选 + 行尾说明 + 当前值。
        if (mod.fieldHoverMarkdown) {
          const md = mod.fieldHoverMarkdown(text, word, position.line);
          if (md) return new vscode.Hover(new vscode.MarkdownString(md), range);
        }
      }

      // `ns.键`（命名空间引用）：说清它是**哪个被包含文件**里的什么定义。
      // 这是写完 `include … as ns` 后最常问的问题：「`ui.base.net` 到底是哪儿来的」。
      //
      // 位置刻意排在**本地定义之后**：本文件里若真有同名契约 / 片段，本地那条才是答案
      // （与跳转的优先级一致），别被跨文件引用抢答。
      if (mod && mod.splitNamespacedRef) {
        const split = mod.splitNamespacedRef(document.getText(), word);
        if (split) {
          const t = await namespaceTarget(document, split.ns);
          if (t && t.uri) {
            const seg = split.rest.split(".")[0];
            const def = await definitionInFile(t.uri, seg);
            let md = L("**命名空间引用**：`{0}` ← `{1}`", split.ns, t.path);
            md += def
              ? L("\n\n`{0}` 在该文件里是 **{1}（第 {2} 行）**。F12 / Ctrl+Click 可跳过去。", seg, (KIND_ZH[def.kind] || def.kind), def.line + 1)
              : L("\n\n该文件里没找到 `{0}` 的定义。", seg);
            return new vscode.Hover(new vscode.MarkdownString(md), range);
          }
        }
      }

      // `@weakdoc <名>`：悬停显示命中的 profile（描述 / 来源 / hints 词表）。
      // 找不到就明说，不静默 —— 工具侧 `--resolve-profiles` 同样把「未命中」当错误报。
      {
        const line = document.lineAt(position).text;
        const ref = /^\s*@weakdoc\s+([\w.\-]+)/.exec(line)?.[1];
        if (ref && word === ref) {
          const p = profilesOf(mod).get(ref);
          let md;
          if (!p) {
            md = L("**profile `{0}` 未找到**：项目 / 用户 / 系统三处命名空间都没有同名 `.smlex`。", ref);
          } else {
            md = L("**profile `{0}`**（{1}）：{2}\n\n`{3}`", ref, p.scope, p.description || L("（无描述）"), p.file);
            if (p.mismatch) md += L("\n\n⚠️ `name` 与文件名 stem 不一致，工具侧会报错。");
            if (p.keys?.length) md += L("\n\n补全词表（hints.keys）：{0}", p.keys.join("、"));
            if (p.globs?.length) md += L("\n\n适用范围（applies_to.glob）：{0} —— 只提示，不自动挂。", p.globs.join("、"));
          }
          return new vscode.Hover(new vscode.MarkdownString(md), range);
        }
      }

      const map = {
        "@contract": L("**契约定义**：为块定义字段类型、枚举、默认值与区间约束。定义本身不进解析结果。"),
        "@is": L("**应用契约**：校验当前块并填充缺失字段的默认值。契约须在 `@is` 之前定义。"),
        "@type": L("**自定义类型（模式）**：`@type name: X { 序列: [...] }` 给值定义字面格式（编号 / 网段 / 时间窗…），契约字段可直接拿它当类型用。解析期全文匹配，不符报 `E-CONTRACT-009`。仅 Rust / JS 实现（C / C++ / Lua 会明确报错）。"),
        "loose": L("**放宽严格性**：允许契约未声明的字段。默认严格（未声明字段会报错）。"),
        "warn": L("**契约严格度 warn**：未声明字段放行并产出一条告警（经 `*_with_warnings` 交出）。"),
        "strict": L("**契约严格度 strict**：未声明字段报错（默认档）。"),
        "@version": EDITION_DOC,
        "@feature": FEATURE_DOC,
        "@when": L("**条件裁剪**：按条件保留或剔除紧邻的下一个块；需 `@feature enable when`。"),
        "@for": L("**有界循环**：把有界列表展开为数组，只在值位置生效；需 `@feature enable for`。"),
        "@requires": L("**契约级依赖声明**：`@requires NAME { NAME … }`，Rust 单端；JS 端报 `E-CONTRACT-018`。"),
        "@weakbind": WEAK_DOC,
        "@weakdata": WEAK_DOC,
        "@weakdoc": WEAK_DOC,
        "from-featag": L("**字段写入来源**：该键只能由 featag 落点写入，文档里直接写会报错；需 `type.featag`（Rust 单端）。"),
        "__featags": L("**featag 数据**：块头标签落成的保序数组，由解析器产出，正文手写保留键在 v5 会被拒绝。"),
        "null": L("**null**：外来 JSON 需要它，但契约里不鼓励用来表达「没有」——用 `optional` 表示键缺失；`default null` 在 v5 起禁用。"),
        "dev": L("**开发标记**：`Dev` 状态的版本集必须带 `dev`，且只能在 `@version` 行末尾；定稿后去掉。"),
        "camelia": L("**5.0 代号**：与 `50` 永久双向映射，可只写代号 `@version \"camelia\"`；开发期仍须带 `dev`。"),
        "include": L("**文件引入**：把外部 .sml 内联进来（文本内联，可出现在块内）。相对路径按被包含文件所在目录解析。"),
        "optional": L("字段可选：缺失时不报错。"),
        "required": L("字段必填（默认行为）。"),
        "default": L("字段缺失时填充的默认值。"),
        "min": L("数值下界（含）。"),
        "max": L("数值上界（含）。"),
      };
      const doc = map[word];
      if (!doc) return null;
      return new vscode.Hover(new vscode.MarkdownString(doc), range);
    },
  };
  context.subscriptions.push(
    vscode.languages.registerHoverProvider({ language: "sml", scheme: "file" }, hoverProvider)
  );

  // —— 跳转到定义：`@is Server` -> `@contract Server`；`&base` -> `@base { }`；
  //    契约字段的类型位 `编号: 规则编号` -> `@type name: 规则编号 { … }` ——
  //
  // 只做「同名定义」的跳转，不做作用域分析（SML 的片段/契约是文档级名字）。
  // 找不到定义时返回 null，交给 VSCode 显示「未找到定义」——不要自己弹窗报错，
  // 否则用户只是把光标放到一个普通裸词上也会被打断。
  context.subscriptions.push(
    vscode.languages.registerDefinitionProvider(
      { language: "sml", scheme: "file" },
      {
        async provideDefinition(document, position) {
          const mod = await ensureSml();
          if (!mod || !mod.findDefinition) return null;
          // 允许 `&`/`@` 前缀与中文名（与补全、语义高亮用同一套字符类）
          const range = document.getWordRangeAtPosition(
            position,
            /[@&]?[A-Za-z0-9_\u4e00-\u9fa5.\-]+/
          );
          if (!range) return null;
          const word = document.getText(range);
          const isRef = word.startsWith("&");
          const name = isRef ? word.slice(1) : word;
          if (!name) return null;
          const text = document.getText();
          // 字段优先：数据区的键 → 契约里的字段声明；契约里的字段 → 数据区第一处同名键。
          // 「键 → 字段」是这套契约机制里最省事的一跳：读到 `port: 9090` 想知道它是什么，
          // 直接跳过去看 `port: int default 5432 min 1 max 65535`。
          if (!isRef && mod.findFieldDefinition) {
            const f = mod.findFieldDefinition(text, name, position.line);
            if (f) {
              const start = new vscode.Position(f.line, f.col);
              return new vscode.Location(
                document.uri,
                new vscode.Range(start, start.translate({ characterDelta: f.length }))
              );
            }
          }
          // `&frag` 只可能是片段；裸名（含 `@is Server` 的 Server、以及契约字段类型位
          // 的 `规则编号`）依次按 **契约 → 自定义类型（@type）→ 片段** 找。
          // 类型夹在中间的原因：契约与类型同名时契约优先（与补全的候选顺序一致）；
          // 而 `@type` 声明的名字不会是片段 —— `type` 在保留指令名单里，片段分支会排除它。
          for (const kind of isRef ? ["fragment"] : ["contract", "type", "fragment"]) {
            const loc = mod.findDefinition(text, name, kind);
            if (!loc) continue;
            const start = new vscode.Position(loc.line, loc.col);
            return new vscode.Location(
              document.uri,
              new vscode.Range(start, start.translate({ characterDelta: loc.length }))
            );
          }

          // include / import 的**路径** ⇒ 跳到**被包含文件**（跨文件跳转）。
          // 注意：光标落在关键字或路径上都能触发（路径列区间 ±1 是给引号/空格留余量）。
          {
            const line = document.lineAt(position).text;
            if (/^[\t ]*@?(include|import)[\t ]/.test(line)) {
              const tgs = await resolveIncludeTargets(document, line);
              const hit = tgs.find(
                (t) => position.character >= t.col - 1 && position.character <= t.end + 1
              );
              if (hit && hit.uri) {
                return new vscode.Location(hit.uri, new vscode.Range(0, 0, 0, 0));
              }
              // `as ns` 别名上：同样跳到被包含文件（别名就是这个作用域的入口）
              const alias = tgs.find(
                (t) => t.ns && position.character >= t.nsCol - 1 && position.character <= t.nsEnd + 1
              );
              if (alias && alias.uri) {
                return new vscode.Location(alias.uri, new vscode.Range(0, 0, 0, 0));
              }
            }
          }
          // `ns.键…`（命名空间引用）⇒ 跳到**被包含文件里**的那个定义。
          // 只定位到第一段（`ui.base.net.region` 找 `net`）：后续段可能是子块 / 数组元素，
          // 在目标文件里未必有对应的「定义」，硬猜会把光标丢到无关位置。
          if (mod.splitNamespacedRef) {
            const split = mod.splitNamespacedRef(text, name);
            if (split) {
              const t = await namespaceTarget(document, split.ns);
              if (t && t.uri) {
                const seg = split.rest.split(".")[0];
                const def = await definitionInFile(t.uri, seg);
                if (def) {
                  const start = new vscode.Position(def.line, def.col);
                  return new vscode.Location(
                    t.uri,
                    new vscode.Range(start, start.translate({ characterDelta: def.length }))
                  );
                }
              }
            }
          }
          return null;
        },
      }
    )
  );

  // —— 格式化：把当前文档按 SML 规范重排（解析 -> stringify）——
  context.subscriptions.push(
    vscode.languages.registerDocumentFormattingEditProvider(
      { language: "sml", scheme: "file" },
      {
        async provideDocumentFormattingEdits(document) {
          const { parseSafe, stringify } = await ensureSml();
          const text = document.getText();
          // 带文件表：否则含 include 的文档会"无法格式化：include 目标未找到"
          const r = parseSafe(text, { files: await buildFilesMap(document) });
          if (!r.ok) {
            vscode.window.showErrorMessage(L("无法格式化：{0}", r.error));
            return [];
          }
          const out = stringify(r.value);
          return [
            vscode.TextEdit.replace(
              new vscode.Range(
                document.positionAt(0),
                document.positionAt(text.length)
              ),
              out
            ),
          ];
        },
      }
    )
  );

  // —— 自检：把「为什么没反应」摊开写进「输出 → SML」——
  initSelfCheck(context);
  initLanguageGuard(context);

  // —— 特殊颜色：选中词 → 右键应用（写入 HL-cfg.sml，随仓库走）——
  initApplyColor(context);

  // —— 自定义高亮：HL-cfg.sml + 强度开关（见 src/highlight.js）——
  require("./highlight.js").initHighlight(context);

  // —— 特别高亮：把选中词在整个工作区点亮（见 src/special-highlight.js）——
  // 与上面的「自定义高亮」不是一回事：那个按 HL-cfg.sml 静态配置点亮**关键词**，
  // 这个是**临时探照灯** —— 选中什么就点亮什么，再触发一次即取消。
  require("./special-highlight.js").initSpecialHighlight(context);

  // —— 语义高亮：块级类型标注 `<契约名> <块名> { .. }` 的契约名 ——
  initSemanticHighlight(context);

  suggestIconTheme(context);
  initIconThemeCommand(context);

  // —— smlite（.smlite）：独立诊断 + 基础补全，不经过上面任何 SML 代码路径 ——
  activateSmlite(context, { L, CK, INSERT_SNIPPET, INSERT_PLAIN });

  // —— smlite 只读方块树视图（独立 panel，不经过任何 SML provider）——
  activateBlockly(context, { L });
}

// 文件图标主题需用户选择才生效，故首次激活时询问一次（可永久关闭提示）
//
// ⚠️ 这里踩过一个很贵的坑（用户报「启用完别的文件全没图标了」）：
// 我们**贡献了两个**图标主题 —— `sml-icons`（仅 .sml，其他文件没有图标）与
// `sml-icons-seti`（SML + Seti 兜底，其他文件沿用 Seti）。提示语写的是「继承现有图标集，
// 只影响 .sml」，但代码设的却是 **`sml-icons`** ⇒ 一按「启用」，用户整个工作区的图标全没了
// （只剩 .sml 有图标）。**提示语与行为不一致**，是最难被发现的那类 bug：文案是对的，代码是错的。
// 现在：默认一律用 `sml-icons-seti`；且**不覆盖**用户已有的第三方图标主题（改为引导他去选）；
// 另外给已经中招的人（当前就是 `sml-icons`）一次性修复提示。
const ICON_THEMES = {
  ours: ["sml-icons-seti", "sml-icons"],
  // 「继承其他文件图标」的那个（Seti 兜底）—— 一律优先用它
  combined: "sml-icons-seti",
  smlOnly: "sml-icons",
};

async function suggestIconTheme(context) {
  const promptedKey = "sml.iconThemePrompted";
  const repairedKey = "sml.iconThemeRepairPrompted";
  const cfg = vscode.workspace.getConfiguration("workbench");
  const current = cfg.get("iconTheme", "");

  // ① 修复路径：装过更早版本的用户被切到了「仅 .sml」主题 ⇒ 其他文件没有图标。
  //    给一次「换成 SML + Seti」的机会（不强制，也不重复烦他）。
  if (current === ICON_THEMES.smlOnly && !context.globalState.get(repairedKey)) {
    await context.globalState.update(repairedKey, true);
    const switchLabel = L("换成 SML + Seti");
    const keepLabel = L("保持现状");
    const fix = await vscode.window.showInformationMessage(
      L("SML：当前文件图标主题是「SML Icons（仅 .sml）」，其他文件会没有图标。") +
        L("换成「SML Icons + Seti」可以保留其他文件的图标。"),
      switchLabel,
      keepLabel
    );
    if (fix === switchLabel) {
      await cfg.update("iconTheme", ICON_THEMES.combined, vscode.ConfigurationTarget.Global);
      vscode.window.showInformationMessage(L("已切换为「SML Icons + Seti」✓"));
    }
    return;
  }

  if (context.globalState.get(promptedKey)) return;
  if (ICON_THEMES.ours.includes(current)) return;

  const enableLabel = L("启用");
  const noMoreLabel = L("不再提示");
  const pick = await vscode.window.showInformationMessage(
    L("SML：是否为 .sml 文件启用青色图标？（用「SML Icons + Seti」——其他文件沿用你原来的 Seti 图标）"),
    enableLabel,
    noMoreLabel
  );
  if (pick === enableLabel) {
    // 用户已有**第三方**图标主题时不硬换（那会把他整套图标换掉，就是本次的教训）——
    // 改为把他送到「文件图标主题」选择器，由他自己挑。
    if (current && !ICON_THEMES.ours.includes(current)) {
      const openSelectorLabel = L("打开图标主题选择器");
      const stillSwitchLabel = L("仍然切换");
      const go = await vscode.window.showInformationMessage(
        L("你现在用的是「{0}」图标主题，直接切换会把它换掉。", current) +
          L("建议在图标主题选择器里手动选「SML Icons + Seti」（它自带 Seti 兜底）。"),
        openSelectorLabel,
        stillSwitchLabel
      );
      if (go === openSelectorLabel) {
        await vscode.commands.executeCommand("workbench.action.selectIconTheme");
        return;
      }
      if (go !== stillSwitchLabel) return;
    }
    await cfg.update("iconTheme", ICON_THEMES.combined, vscode.ConfigurationTarget.Global);
  } else if (pick === noMoreLabel) {
    await context.globalState.update(promptedKey, true);
  }
}

/// 「SML: 文件图标主题」——把「切错了想切回来 / 想主动选」这件事变成一条命令。
///
/// 为什么必须给：图标主题是**全局设置**，一旦被切到「仅 .sml」，用户看到的是「整个工作区的
/// 文件图标都没了」，却未必知道那是本扩展干的（更不知道该改哪个设置）。给一条能一键切回的路。
function initIconThemeCommand(context) {
  context.subscriptions.push(
    vscode.commands.registerCommand("sml.selectIconTheme", async () => {
      const cfg = vscode.workspace.getConfiguration("workbench");
      const cur = cfg.get("iconTheme", "");
      const pick = await vscode.window.showQuickPick(
        [
          { label: L("SML Icons + Seti"), description: L("推荐：.sml 用 SML 图标，其他文件沿用 Seti"), id: ICON_THEMES.combined },
          { label: L("SML Icons（仅 .sml）"), description: L("⚠️ 其他文件**不会**有图标（只在你只想看 .sml 时选）"), id: ICON_THEMES.smlOnly },
          { label: L("打开 VS Code 的图标主题选择器…"), description: L("当前：{0} —— 选回 Seti / Material 等你原来的主题", cur || L("（未设置）")), id: "" },
        ],
        { placeHolder: L("选择 .sml 文件图标方案") }
      );
      if (!pick) return;
      if (!pick.id) {
        await vscode.commands.executeCommand("workbench.action.selectIconTheme");
        return;
      }
      await cfg.update("iconTheme", pick.id, vscode.ConfigurationTarget.Global);
      vscode.window.showInformationMessage(L("文件图标主题已切换为「{0}」", pick.label));
    })
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
