// 模拟扩展的 ensureSml() 加载路径，确认补全/悬浮/跳转/特别高亮依赖的解析器函数都在，
// 并给纯函数（尤其 findOccurrences）上真断言。
//
// 两条纪律：
//  · **失败即退出码 1**（此前只打印 ✗ 却始终 exit 0，于是 `_prepublish.mjs` 里那一步
//    永远显示 ok —— 门槛形同虚设）。
//  · **不依赖当前工作目录**：从脚本自身位置推出扩展根目录再 chdir（此前用
//    `path.resolve("src/…")`，只有「恰好 cd 到扩展目录」时才跑得对）。
import { pathToFileURL, fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));   // scripts/ 的上级
process.chdir(ROOT);

let failed = 0;
const check = (ok, label, extra = "") => {
  if (!ok) failed++;
  console.log(`  ${ok ? "✓" : "✗ 失败"} ${label}${extra ? "  " + extra : ""}`);
};

const m = await import(pathToFileURL(path.resolve("src/sml-parse.mjs")).href);
console.log("sml-parse.mjs 加载成功 ✓");
console.log("导出:", Object.keys(m).join(", "));

// 补全 / 悬浮 / 跳转 / 特别高亮依赖的函数
for (const fn of [
  "collectContractNames", "collectFragmentNames", "collectKeys",
  "findDefinition", "contractDeclaration", "contractInstance", "contractHoverMarkdown",
  // @type 自定义类型（模式）：补全 / 跳转 / 悬浮依赖它
  "collectTypeNames", "typeDeclaration", "typeHoverMarkdown",
  "findOccurrences", "diagnose", "parseSafe", "stringify",
  // include / import 的编辑器导航（跳转 / 悬停 / 补全）依赖它取路径与**行内列区间**
  // ——行为验证在 `_verify_nav.mjs`，这里只钉"确实导出了"。
  "parseIncludeTargets",
  // `@weakdoc` 未找到 profile 的提示（`W-CLI-001`）依赖这两个：
  // `weakDocRefs` 给位置，`missingProfileRefs` 判「在不在已安装集合里」。
  "weakDocRefs", "missingProfileRefs",
]) {
  check(typeof m[fn] === "function", `${fn} 可导出`);
}

// —— `@weakdoc` 提示：位置要能精确到名字，且**不猜**（注释、多行写法都不算）——
if (typeof m.weakDocRefs === "function") {
  const refs = m.weakDocRefs(
    "@version v1\n@weakdoc api-docs\n  @weakdoc   other.one\n# @weakdoc in-comment-ok\n"
  );
  check(refs.length === 2, "@weakdoc 命中 2 处（含缩进；注释里的不算）", JSON.stringify(refs));
  check(!refs.some((r) => r.name === "in-comment-ok"),
    "注释里的 `@weakdoc` 不是引用", JSON.stringify(refs));
  check(
    refs[0] && refs[0].name === "api-docs" && refs[0].line === 1 && refs[0].col === 9,
    "@weakdoc 行列指向名字本身（`@weakdoc ` 正好 9 列）", JSON.stringify(refs[0])
  );
  const miss = m.missingProfileRefs("@weakdoc a\n@weakdoc b\n", new Set(["a"]));
  check(miss.length === 1 && miss[0].name === "b",
    "missingProfileRefs 只报不在集合里的", JSON.stringify(miss));
  check(m.missingProfileRefs("@weakdoc a\n", new Set(["a"])).length === 0,
    "已安装的 profile 不提示");
  check(m.missingProfileRefs("k: 1\n", new Set()).length === 0, "没有 @weakdoc 时零提示");
}

if (typeof m.parseSafe === "function") {
  const r = m.parseSafe('名称: 测试\n区划代码: "330106"');
  check(r.ok, "parseSafe 试用", r.ok ? "" : String(r.error));
}

// —— findOccurrences 断言（行列从 0 起；字面匹配；wholeWord / 大小写 / 上限）——
if (typeof m.findOccurrences === "function") {
  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const f = m.findOccurrences;
  check(eq(f("x\nyx", "x"), [{ line: 0, col: 0, length: 1 }, { line: 1, col: 1, length: 1 }]),
    "跨行定位", JSON.stringify(f("x\nyx", "x")));
  check(eq(f("a b a\nba", "a", { wholeWord: true }),
    [{ line: 0, col: 0, length: 1 }, { line: 0, col: 4, length: 1 }]),
    "wholeWord 排掉 `ba` 里的 a", JSON.stringify(f("a b a\nba", "a", { wholeWord: true })));
  check(f("Ab ab", "ab", { caseSensitive: true }).length === 1, "默认区分大小写");
  check(f("Ab ab", "ab", { caseSensitive: false }).length === 2, "可选不区分大小写");
  check(f("a(b a(b", "a(b").length === 2, "特殊字符按字面（不当正则）");
  check(f("a a a", "a", { max: 2 }).length === 2, "max 上限生效");
  check(f("abc", "").length === 0, "空词返回空");
}

// —— 命令「声明 ↔ 实现」双向闸门 + 无效贡献点回归闸门 ——
//   ① 声明了却没实现（`contributes.commands` 或菜单里出现、代码却没 registerCommand）
//      ⇒ 用户点下去才炸「command not found」；
//   ② 实现了却没声明（代码 registerCommand、`contributes.commands` 里没有）
//      ⇒ 命令**不会出现在命令面板**（右键菜单仍可能可用，因为菜单不要求声明）；
//   ③ 顶层 `commands` 这个**无效贡献点**必须不存在 —— 本仓库真踩过：6 条命令全写在
//      顶层，VS Code 静默忽略 ⇒ 命令面板里搜不到任何 SML 命令；而旧闸门恰好也在读
//      顶层 `pkg.commands`，等于「校验了一个没人看的键」，于是一路绿灯。
try {
  const pkg = JSON.parse(readFileSync("package.json", "utf-8"));
  check(!("commands" in pkg), "命令声明在 contributes.commands（顶层 commands 是无效键）");
  const declared = (pkg.contributes?.commands || []).map((c) => c.command);
  const menuCmds = Object.values(pkg.contributes?.menus || {}).flat().map((x) => x.command);
  const jsFiles = readdirSync("src").filter((f) => f.endsWith(".js"));
  const src = jsFiles.map((f) => readFileSync(path.join("src", f), "utf-8")).join("\n");
  for (const id of [...new Set([...declared, ...menuCmds].filter(Boolean))]) {
    check(src.includes(`registerCommand("${id}"`), `命令已实现：${id}`);
  }
  for (const id of [...new Set([...src.matchAll(/registerCommand\(\s*"([^"]+)"/g)].map((m) => m[1]))]) {
    check(declared.includes(id), `命令已声明（命令面板可见）：${id}`);
  }
  const whens = Object.values(pkg.contributes?.menus || {})
    .flat()
    .map((x) => x.when || "")
    .join(" ");
  for (const key of new Set(
    (whens.match(/[a-z][A-Za-z0-9]*\.[A-Za-z0-9.]+/g) || []).filter((k) => k.startsWith("sml."))
  )) {
    check(src.includes(`"${key}"`), `上下文键被设置：${key}`);
  }
} catch (e) {
  check(false, "package.json 命令 / 菜单一致性检查", String(e && e.message));
}

// —— 悬浮「块名」与「特殊颜色」所依赖的桥接函数 ——
// 这两条都是用户直接反馈过的：① 悬停块名什么都不显示；② 特殊颜色要能只对语法单元生效。
try {
  const m = await import(pathToFileURL(path.join(ROOT, "src", "sml-parse.mjs")).href);
  const doc = [
    "@contract Server {",
    "  host: str",
    "  port: int default 5432",
    "}",
    "",
    "database {",
    "  primary {",
    "    @is Server",
    "    host: db1.internal",
    "  }",
    "}",
    "# 注释里的 Server 不该被算作契约单元",
  ].join("\n");
  // ① 块名悬停：能给出路径 + 契约 + 契约应用后的结构
  const md = m.blockHoverMarkdown(doc, 6, m.collectContractNames(doc));   // 第 7 行 `primary {`
  check(!!md && md.includes("database.primary"), "块名悬停给出完整路径", md ? md.split("\n")[0] : "返回 null");
  check(!!md && md.includes("Server"), "块名悬停给出它应用的契约");
  check(!!md && md.includes("5432"), "块名悬停给出契约填充后的结构（默认值 5432）");
  // ② 嵌套块也能取到实例（此前只认顶层）
  const inst = m.contractInstance(doc, "Server");
  check(!!inst && inst.path.join(".") === "database.primary", "契约实例支持嵌套块", inst ? inst.path.join(".") : "null");
  // ③ 单元识别
  check(m.detectUnitKind(doc, "Server") === "contract", "识别契约名", String(m.detectUnitKind(doc, "Server")));
  check(m.detectUnitKind(doc, "host") === "key", "识别键名", String(m.detectUnitKind(doc, "host")));
  check(m.detectUnitKind(doc, "没这个词") === null, "普通词不识别为单元");
  // ④ 单元级定位：注释里的同名文字**不得**被算进去
  const occ = m.findUnitOccurrences(doc, "Server", "contract");
  check(occ.length === 2, "契约单元定位只认语法位置（@contract + @is，注释不算）", `命中 ${occ.length} 处`);
  const occText = m.findUnitOccurrences(doc, "Server", "text");
  check(occText.length === 3, "普通词定位把注释里的也算上", `命中 ${occText.length} 处`);
  // ⑤ 字段级：解析 / 悬浮 / 跳转（用户点名「各个字段能不能也有类似支持」）
  // 契约里除 `host` 外都给默认值 / 可选：这样每个块都能通过校验，才取得到「契约填充后的值」。
  // （缺必填字段时契约校验会失败，取不到值 —— 那是设计，不是 bug：宁可少显示也不显示错。）
  const crlf = [
    "@contract Address { city: str }",
    "",
    "@contract Server {",
    "    host: str                              # 必填（默认 required）",
    "    port: int default 5432                 # 缺失时填 5432",
    "    tags: [str] optional",
    "    status: enum [ active standby ] default active",
    "    weight: num min 0 max 100 default 10",
    "    mode: enum(active, off) default active",
    "    address: Address",
    "}",
    "",
    "database {",
    "    primary {",
    "        @is Server",
    "        host: db1.internal",
    "        address { city: Beijing }",   // 行内块：必须**不**影响外层路径（曾多弹一层）
    "    }",
    "    replica {",
    "        @is Server",
    "        host: db2.internal",
    "        port: 5433",
    "        address { city: Shanghai }",
    "    }",
    "}",
  ].join("\r\n");   // ⚠️ 故意用 CRLF：`. ` 不匹配 `\r`，注释剥离曾因此整条失配
  const flds = m.contractFields(crlf, "Server");
  check(flds.length === 7, "CRLF 下契约字段全部解析出来", `解析出 ${flds.length} 个`);
  const port = flds.find((f) => f.name === "port");
  check(!!port && port.type === "int" && port.default === "5432", "字段类型/默认值解析正确",
    port ? `${port.type} default ${port.default}` : "无 port");
  check(!!port && port.comment === "缺失时填 5432", "行尾 `#` 注释解析为字段说明", port ? String(port.comment) : "");
  const status = flds.find((f) => f.name === "status");
  check(!!status && Array.isArray(status.enum) && status.enum.length === 2, "enum [ ... ] 解析为枚举值",
    status ? JSON.stringify(status.enum) : "");
  const weight = flds.find((f) => f.name === "weight");
  check(!!weight && weight.min === "0" && weight.max === "100", "min/max 区间解析正确");
  const mode = flds.find((f) => f.name === "mode");
  check(!!mode && Array.isArray(mode.enum) && mode.enum.join(",") === "active,off", "enum(...) 内联括号形式也解析",
    mode ? JSON.stringify(mode.enum) : "");
  // 声明处悬浮：给规格 + 行尾说明
  const mdDecl = m.fieldHoverMarkdown(crlf, "port", port.line);
  check(!!mdDecl && mdDecl.includes("`int`") && mdDecl.includes("5432") && mdDecl.includes("> 缺失时填 5432"),
    "契约声明处悬浮给出类型/默认值/说明");
  // 数据区悬浮：给规格 + 当前值（replica 里写的是 5433，与默认值不同）
  const keyLine = crlf.split("\r\n").findIndex((l) => /^\s*port:\s*5433\s*$/.test(l));
  const mdUse = m.fieldHoverMarkdown(crlf, "port", keyLine);
  check(!!mdUse && mdUse.includes("5433") && mdUse.includes("显式写的"), "数据区悬浮给出当前值", mdUse ? mdUse.split("\n").pop() : "null");
  // 行内块不得破坏“所在块”的定位（曾把 database 弹掉 ⇒ 路径只剩 ["replica"]、值取不到）
  const rep = m.enclosingBlock(crlf, keyLine);
  const bpi = m.blockPath(crlf, rep.line);
  check(!!bpi && bpi.path.join(".") === "database.replica", "行内块之后路径仍完整", bpi ? bpi.path.join(".") : "null");
  check(m.contractOfBlock(crlf, rep.line, m.collectContractNames(crlf)) === "Server", "找到块应用的契约");
  // 跳转：数据区的键 → 契约里的字段声明
  const fd = m.findFieldDefinition(crlf, "port", keyLine);
  check(!!fd && fd.line === port.line, "数据区的键可跳到契约字段声明", fd ? `第 ${fd.line + 1} 行` : "null");

  // ⑥ HL-cfg 分组能往返（特殊颜色写文件靠它）
  const g = { contract_Server: { words: ["Server"], color: "#ff9f43", unit: "contract" } };
  const back = m.parseSafe(m.stringify(g));
  check(
    back.ok && back.value.contract_Server && back.value.contract_Server.color === "#ff9f43" &&
      back.value.contract_Server.unit === "contract",
    "HL-cfg 分组 stringify→parse 往返一致"
  );
} catch (e) {
  check(false, "块名悬停 / 特殊颜色桥接函数", String(e && e.message));
}

// —— 任务 F：契约映射驱动悬浮 / 跳转；多契约仍「响亮拒绝」E-CONTRACT-017 ——
// 映射只记录**已成功应用的单契约**；JS 对多契约写法绝不静默给树（与任务 D 一致）。
try {
  // ① 单契约 `@is A`：块悬浮含契约名 A（主源已改读契约映射）
  const one = [
    "@contract A loose { host: str }",
    "server {",
    "  @is A",
    "  host: h1",
    "}",
  ].join("\n");
  const md1 = m.blockHoverMarkdown(one, 1, m.collectContractNames(one));
  check(!!md1 && md1.includes("A"), "任务F @is 单契约：块悬浮含契约名 A", md1 ? "" : "返回 null");
  // ② 映射主源：contractNamesAtBlock 返回 [A]（数组形态，供悬浮列全部）
  const names1 = m.contractNamesAtBlock(one, 1, m.collectContractNames(one));
  check(Array.isArray(names1) && names1.length === 1 && names1[0] === "A",
    "任务F contractNamesAtBlock 单契约返回 [A]", JSON.stringify(names1));
  // ③ 多契约 `@is A, B`：五端都支持（合并视图），悬浮要列出**两份**契约名。
  //    逗号是规定写法；省略逗号的连续词写法仍按「连续契约词」解析（兼容）。
  const multi = [
    "@contract A loose { x: int }",
    "@contract B loose { y: int }",
    "s {",
    "  @is A, B",
    "  x: 1",
    "  y: 2",
    "}",
  ].join("\n");
  const rs = m.parseSafe(multi);
  check(rs.ok, "任务F @is 多契约（逗号）解析成功", rs.ok ? "" : String(rs.code));
  const names2 = m.contractNamesAtBlock(multi, 2, m.collectContractNames(multi));
  check(Array.isArray(names2) && names2.length === 2 && names2.includes("A") && names2.includes("B"),
    "任务F contractNamesAtBlock 多契约返回 [A,B]", JSON.stringify(names2));
  const legacy = multi.replace("@is A, B", "@is A B");
  const rs2 = m.parseSafe(legacy);
  check(rs2.ok, "任务F @is A B（省略逗号的兼容写法）仍解析成功", rs2.ok ? "" : String(rs2.code));
} catch (e) {
  check(false, "任务 F：契约映射悬浮 / 多契约 017", String(e && e.message));
}

// —— @type 自定义类型：跳转（契约字段类型位 → @type 声明）与悬浮（匹配签名）——
//
// 为什么补这一段：补全与语法高亮早就支持 @type（`collectTypeNames` / `type-block` 规则，
// `_verify_grammar.mjs` / `_verify_tokenize.mjs` 已断言），但**跳转与悬浮一直缺** ——
// 停在 `编号: 规则编号` 上按 F12 没反应、悬浮只有「类型 `规则编号`」。
// 只断言「源码里有这个函数」拦不住「跳错行 / 签名渲染错」，故这里用真文档上真断言。
try {
  const doc = [
    "@type name: 时刻 {",
    "    序列: [",
    "        { 名: 时, 类: 数字, 次: 2 }",
    "        { 字面: \":\" }",
    "        { 名: 分, 类: 数字, 次: 2 }",
    "    ]",
    "}",
    "@type name: 时间窗 {",
    "    序列: [",
    "        { 名: 起, 用: 时刻 }",
    "        { 字面: \"~\" }",
    "        { 名: 止, 用: 时刻 }",
    "    ]",
    "}",
    "@contract 值班 strict {",
    "    时段: 时间窗",
    "    起: 时刻",
    "}",
  ].join("\n");
  const lines = doc.split("\n");
  // ① 收集：两个类型都要收进来，且**不能**把 `name` 关键字当类型名
  const names = m.collectTypeNames(doc);
  check(names.length === 2 && names.includes("时刻") && names.includes("时间窗"),
    "@type collectTypeNames 收全", JSON.stringify(names));
  // ② 跳转：类型名 → `@type name: X` 的声明行（契约字段类型位就是靠这一跳）
  const d1 = m.findDefinition(doc, "时刻", "type");
  const d2 = m.findDefinition(doc, "时间窗", "type");
  check(!!d1 && lines[d1.line].includes("@type name: 时刻"), "@type 跳转到定义：时刻",
    d1 ? `第 ${d1.line + 1} 行` : "null");
  check(!!d2 && lines[d2.line].includes("@type name: 时间窗"), "@type 跳转到定义：时间窗",
    d2 ? `第 ${d2.line + 1} 行` : "null");
  // 跳转列位：col 应正好落在类型名上（此前 fragment 分支用 name.length，type 分支须用捕获组长度）
  check(!!d1 && lines[d1.line].slice(d1.col, d1.col + d1.length) === "时刻",
    "@type 跳转列位落在类型名上", d1 ? JSON.stringify(lines[d1.line].slice(d1.col, d1.col + d1.length)) : "null");
  // ③ 类型名**不该**被当片段 / 契约跳走（`type` 在保留指令名单里）
  check(m.findDefinition(doc, "时刻", "fragment") === null, "@type 类型名不会误跳到片段");
  check(m.findDefinition(doc, "时刻", "contract") === null, "@type 类型名不会误跳到契约");
  // ④ 悬浮签名：`用` 引用另一条规则时显示被引用的类型名
  const md = m.typeHoverMarkdown(doc, "时间窗");
  const sig = (md || "").split("\n").find((l) => l.startsWith("**匹配签名**")) || "";
  check(sig.includes("时刻") && sig.includes("~"), "@type 悬浮给出匹配签名（含 用: 引用）", sig);
  check(!!md && md.includes("@type name: 时间窗 {"), "@type 悬浮含模式原文");
  check(m.typeHoverMarkdown(doc, "不存在的类型") === null, "@type 悬浮：不存在的类型返回 null");
  // ⑤ 契约字段悬浮带出类型签名（用户停在字段上就能看到这条规则长什么样）
  const fLine = lines.findIndex((l) => /^\s*时段:\s*时间窗/.test(l));
  const fmd = m.fieldHoverMarkdown(doc, "时段", fLine);
  check(!!fmd && fmd.includes("匹配签名") && fmd.includes("自定义模式"),
    "契约字段悬浮带出 @type 签名", fmd ? (fmd.split("\n").find((l) => l.includes("匹配签名")) || "") : "null");
  // ⑥ 签名渲染不出来时**退回原文**而不是给一条错签名（组 / 序列 嵌套即走这条）
  const nested = [
    "@type name: 嵌套 {",
    "    序列: [ { 组: [ { 类: 数字 } ] } ]",
    "}",
  ].join("\n");
  const nmd = m.typeHoverMarkdown(nested, "嵌套");
  check(!!nmd && !nmd.includes("匹配签名") && nmd.includes("组"),
    "@type 嵌套结构：不给签名，退回原文", nmd ? "" : "null");
} catch (e) {
  check(false, "@type 跳转 / 悬浮", String(e && e.message));
}

// —— 「已被新版 VS Code 移除的 API」闸门 ——
// 为什么必须有：顶层读一个**已不存在**的枚举成员，会让**整个扩展模块加载失败** ——
// `activate` 从不执行、provider / 命令 / 输出面板全都不注册，而报错只落在「扩展主机」日志里。
// 界面上表现就是「悬停 / 右键菜单 / 特别高亮全都没反应」，与「扩展坏了」无法区分（极难自查）。
// 本仓库真栽过：VS Code **1.138** 的扩展宿主里没有 `vscode.InsertTextFormat`
// （宿主 bundle 里 0 次出现、自带 vscode.d.ts 里无 `enum InsertTextFormat`），而
// `insertTextFormat: vscode.InsertTextFormat.Snippet` 写在模块顶层 ⇒ 从 0.4.1 起
// **一次都没激活成功**（HANDOFF §22.12）。
{
  const banned = [
    ["InsertTextFormat", "1.138 起宿主里已无此枚举；顶层读它会炸掉整个模块 ⇒ 改用数值 2 / 1（见 extension.js 的 INSERT_SNIPPET / INSERT_PLAIN）"],
  ];
  // 先剥掉注释，免得注释里提到被禁名字就误报
  const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
  const files = readdirSync("src").filter((f) => f.endsWith(".js") || f.endsWith(".mjs"));
  for (const [name, why] of banned) {
    const hit = files.filter((f) => new RegExp(`vscode\\.${name}\\b`).test(strip(readFileSync(path.join("src", f), "utf-8"))));
    check(hit.length === 0, `未使用已被移除的 API：vscode.${name}`, hit.length ? `出现在 ${hit.join("、")} —— ${why}` : "");
  }
}

// —— 新增模块的语法闸门（node --check：不执行、只解析）——
for (const f of ["src/special-highlight.js", "src/highlight.js", "src/extension.js", "src/smlite.js", "src/blockly.js"]) {
  const r = spawnSync(process.execPath, ["--check", f], { encoding: "utf-8" });
  check(r.status === 0, `语法检查 ${f}`, r.status === 0 ? "" : (r.stderr || "").split("\n")[0]);
}

// —— 最新标准：编辑器侧清单 vs Rust 单一事实来源 ——
// 这类漂移最阴险：grammar / 补全都还在，只是「认的名字」停在旧一代，
// 用户写 `type.featag` 时补全空空如也。故直接读 Rust 表逐项核对，不靠人肉记忆。
try {
  const REPO = path.resolve(ROOT, "..", "..");
  const extJs = readFileSync(path.join(ROOT, "src", "extension.js"), "utf-8");
  const parseMjs = readFileSync(path.join(ROOT, "src", "sml-parse.mjs"), "utf-8");
  const featRs = readFileSync(path.join(REPO, "rust", "sml-feature", "src", "lib.rs"), "utf-8");
  const extRs = readFileSync(path.join(REPO, "rust", "sml-parse", "src", "ext.rs"), "utf-8");

  const featureBlock = /pub static FEATURES:[\s\S]*?\n\];/.exec(featRs)?.[0] || "";
  const rustFeatures = [...featureBlock.matchAll(/^\s*\("([^"]+)",\s*Feature::/gm)].map((x) => x[1]);
  const jsFeatureBlock = /const FEATURE_NAMES = \[[\s\S]*?\]\.map/.exec(extJs)?.[0] || "";
  const jsFeatures = [...jsFeatureBlock.matchAll(/\{\s*n:\s*"([^"]+)"/g)].map((x) => x[1]);
  check(rustFeatures.length === 21, "Rust FEATURES 表读出 21 项", `读出 ${rustFeatures.length}`);
  check(
    JSON.stringify(rustFeatures) === JSON.stringify(jsFeatures),
    "补全特性名与 Rust FEATURES 逐项同序一致（C-ABI 位序）",
    `差异 ${rustFeatures.filter((n, i) => jsFeatures[i] !== n).join(",") || "无"}`
  );

  const dirBlock = /pub const BUILTIN_DIRECTIVES:[\s\S]*?\n\];/.exec(extRs)?.[0] || "";
  const rustDirs = [...dirBlock.matchAll(/"([a-z]+)"/g)].map((x) => x[1]);
  const resBlock = /const RESERVED_DIRECTIVES = new Set\(\[[\s\S]*?\]\)/.exec(parseMjs)?.[0] || "";
  const jsDirs = [...resBlock.matchAll(/"([a-z]+)"/g)].map((x) => x[1]);
  check(
    rustDirs.length === 10 && rustDirs.every((d) => jsDirs.includes(d)),
    "10 条内置指令都在 RESERVED_DIRECTIVES 里（不会被当片段名）",
    `漏了 ${rustDirs.filter((d) => !jsDirs.includes(d)).join(",") || "无"}`
  );

  const editionBlock = /pub static EDITIONS:[\s\S]*?\n\];/.exec(featRs)?.[0] || "";
  check(
    /codename:\s*Some\("camelia"\)/.test(editionBlock) &&
      editionBlock.includes("Edition::new(5, 0)") &&
      editionBlock.includes("EditionStatus::Dev"),
    "Rust EDITIONS 里 5.0 / camelia 仍是 Dev"
  );
  check(extJs.includes('@version 50 "camelia" dev'), "补全仍登记 50 \"camelia\" dev 的开发期写法");
  // 登记 ≠ 可用：5.0 功能集未启用，Rust 与 JS 写入都报 E-FEATURE-004。
  // 补全若不带这条警告，就是教用户写一保存就报错的文档（外置修饰符那次踩过）。
  check(extJs.includes("E-FEATURE-004") && extJs.includes("未启用"),
    "Dev 版本集候选明确标注未启用与 E-FEATURE-004");
  check(!extJs.includes("${1|v1,v2,v3,v4,50|}"),
    "@version 默认片段不把 50 放进可选项");

  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf-8"));
  const grammar = JSON.parse(readFileSync(path.join(ROOT, "syntaxes", "sml.tmLanguage.json"), "utf-8"));
  const langExt = pkg.contributes.languages[0].extensions;
  check([".sml", ".swl", ".smlex"].every((e) => langExt.includes(e)), "package.json 关联 .smlex");
  check(["sml", "swl", "smlex"].every((f) => grammar.fileTypes.includes(f)), "grammar.fileTypes 覆盖 .smlex");
  const baseline = readFileSync(path.join(REPO, "rust", "smltools", "assets", "baseline.tmLanguage.json"), "utf-8");
  const auth = readFileSync(path.join(ROOT, "syntaxes", "sml.tmLanguage.json"), "utf-8");
  check(baseline === auth, "smltools 内嵌高亮基线与权威 grammar 逐字一致");
} catch (e) {
  check(false, "最新标准清单核对", String(e && e.message));
}

// —— 新增桥接纯函数：featag 名 / weakdoc 引用 / .smlex profile 字段 ——
try {
  for (const fn of ["collectFeatagNames", "collectWeakDocs", "parseProfileFields"]) {
    check(typeof m[fn] === "function", `${fn} 可导出`);
  }
  const tags = m.collectFeatagNames("!critical obey[1, 2]\na != b\n!!x");
  check(tags.includes("critical") && !tags.includes("b") && !tags.includes("x"),
    "collectFeatagNames 排除 != 与 !!", JSON.stringify(tags));
  const refs = m.collectWeakDocs("@weakdoc api-docs\n@weakdoc changelog");
  check(refs.length === 2 && refs.includes("api-docs"),
    "collectWeakDocs 收全 profile 引用", JSON.stringify(refs));
  const profile = m.parseProfileFields([
    "name: api-docs",
    "version: 1",
    'description: "API docs"',
    "applies_to {",
    '    glob: ["docs/api/**/*.sml"]',
    "}",
    "checks {",
    "    require_top_level: [title version]",
    "}",
    "hints {",
    "    keys: [title version authors]",
    "    values { layout: [post, page] }",
    "}",
    "emit { html { toc_depth: 3 } }",
  ].join("\n"));
  check(profile.name === "api-docs" && profile.version === "1",
    "profile 必填字段读出", `${profile.name} / ${profile.version}`);
  check(profile.keys.join(",") === "title,version,authors",
    "hints.keys 读出", JSON.stringify(profile.keys));
  check((profile.values.layout || []).join(",") === "post,page",
    "嵌套 hints.values 读出", JSON.stringify(profile.values));
  check((profile.globs || []).includes("docs/api/**/*.sml"),
    "applies_to.glob 读出", JSON.stringify(profile.globs));
} catch (e) {
  check(false, "新桥接纯函数", String(e && e.message));
}

// —— 语义高亮：块头里**每一个**契约词都要涂 ——
// 只涂首词时 `A B C item { }` 的 B / C 只剩 TextMate 的成员色，看起来就是「没上色」。
// 判据与解析器同一条：从首词起连续命中契约表的词都是契约词，第一个未命中的是块名；
// featag 项（`!t`）穿插其间时跳过、不中断。断言必须同时判「含」与「不含」（I-33）。
try {
  const HL = [
    "@contract A { }",
    "@contract B { }",
    "@contract C { }",
    "xs: [",
    "    A B C item { }",
    "    A !t B, named { }",
    "    A { }",
    "    server web prod { }",
    "]",
    "A { }",
  ].join("\n");
  const hit = m.findAnnotatedBlocks(HL, ["A", "B", "C"]);
  const got = hit.map((h) => `${h.line + 1}:${h.col}:${h.name}`);
  check(
    got.join(" ") === "5:4:A 5:6:B 5:8:C 6:4:A 6:9:B 7:4:A",
    "块头契约词逐个上色（A B C item → A/B/C；A !t B, named → A/B；数组里的无名 A { 也涂）",
    got.join(" ")
  );
  check(!got.includes("10:"), "键位置的 `A { }` 不上契约色（那里 A 只是键，契约没应用）", got.join(" "));
  check(
    !hit.some((h) => ["item", "named", "server", "web", "prod"].includes(h.name)),
    "块名 / 参数 / 非契约词一律不上契约色",
    JSON.stringify(hit.map((h) => h.name))
  );
  check(
    hit.every((h) => HL.split("\n")[h.line].slice(h.col, h.col + h.length) === h.name),
    "每处列位落在契约词自身（不是整行 / 不是块名）"
  );
} catch (e) {
  check(false, "语义高亮：块头契约词", String(e && e.message));
}

// —— 类型位 vs 值位：`declBodyKind` 要能分清三种声明体（且不被嵌套 `{ }` 骗） ——
// 补全据此分流：声明体的 `字段: X` 是类型位（可写组合契约 / @type 类型），
// 数据块的是值位（只能字面量 / 片段）。判错一边就会在数据块里冒出契约名。
try {
  const D = [
    "@contract A { x: int }",
    "@type name: T { 序列: [ { 名: a } ] }",
    "@weakbind tls { host: str }",
    "s {",
    "  k: 1",
    "}",
  ].join("\n");
  const at = (needle) => D.indexOf(needle);
  check(m.declBodyKind(D, at("x: int")) === "contract", "声明体：@contract 体内", String(m.declBodyKind(D, at("x: int"))));
  check(m.declBodyKind(D, at("名: a")) === "type", "@type 体内（嵌套 { } 里也算）", String(m.declBodyKind(D, at("名: a"))));
  check(m.declBodyKind(D, at("host: str")) === "weakbind", "@weakbind 字段体", String(m.declBodyKind(D, at("host: str"))));
  check(m.declBodyKind(D, at("k: 1")) === null, "数据块里不是声明体", String(m.declBodyKind(D, at("k: 1"))));
  check(m.declBodyKind(D, D.length) === null, "全部闭合之后不是声明体", String(m.declBodyKind(D, D.length)));
} catch (e) {
  check(false, "declBodyKind：类型位 / 值位", String(e && e.message));
}

// —— 诊断定位：`parseSafe` 不给位置时，不许把错误画到首行注释 ——
// 实测踩过：v5 版本声明报「版本声明非法」但 position/pos 都为 null，旧兜底 0,0 +
// 范围拉到行尾 ⇒ 用户看到「第一行注释整行标红」，完全指错地方。
try {
  const withVersion = [
    "# 这是注释，不该被标红",
    "# 另一行注释",
    '@version 50 "camelia" dev',
    "a: 1",
  ].join("\n");
  const ds = m.diagnose(withVersion, { files: {} });
  check(ds.length === 1 && ds[0].line === 2 && ds[0].col === 0,
    "解析无位置时诊断落到触发指令行（不是首行注释）", JSON.stringify(ds));

  const noHint = ["# 注释行一", "# 注释行二", "wea { a: 1"].join("\n");
  const ds2 = m.diagnose(noHint, { files: {} });
  check(ds2.length === 0 || ds2[0].line >= 2,
    "错误里没有 @指令线索时也不落在注释行", JSON.stringify(ds2));
} catch (e) {
  check(false, "诊断定位回归", String(e && e.message));
}

console.log(failed === 0 ? "\nEXT VERIFY ALL PASS" : `\n${failed} 项失败`);
process.exit(failed ? 1 : 0);
