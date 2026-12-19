// 校验 grammar：JSON 合法性 + 声明/调用/指令分色 + @type 模式关键字 + 中文支持
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// 锚定到本脚本所在目录，避免被其它 cwd（如仓库根）调用时找不到 grammar 文件。
const HERE = dirname(fileURLToPath(import.meta.url));
const g = JSON.parse(readFileSync(join(HERE, "..", "syntaxes", "sml.tmLanguage.json"), "utf-8"));
const repo = g.repository;
console.log("JSON OK  scopeName =", g.scopeName, "\n");

const D = repo.directive.patterns;

// 按 comment 关键字定位规则 —— 此前用数组下标（D[0]/D[1]…），一旦在数组中间
// 插入新规则，下标就会整体错位，导致「grammar 其实没问题、脚本却全红」的假失败。
const pick = (pats, key) => {
  const r = pats.find((p) => (p.comment ?? "").includes(key));
  if (!r) throw new Error(`grammar 中找不到 comment 含「${key}」的规则`);
  return r;
};

const rules = {
  "契约声明 @contract": new RegExp(repo["contract-block"].begin),
  "类型声明 @type": new RegExp(repo["type-block"].begin),
  "契约调用 @is（类型标注）": new RegExp(pick(D, "类型标注形式").match),
  "契约调用 @is": new RegExp(pick(D, "调用契约：@is Name").match),
  "指令 @version": new RegExp(pick(D, "版本声明").match),
  "指令 @feature": new RegExp(pick(D, "特性开关").match),
  "指令 @when": new RegExp(pick(D, "条件：@when").begin),
  "指令 @for": new RegExp(pick(D, "循环：@for").match),
  "指令 include": new RegExp(pick(D, "import/include").begin),
  "片段声明 @name": new RegExp(pick(D, "片段声明 @name").match),
  "片段调用 &name": new RegExp(repo["fragment-ref"].match),
  "模式关键字": new RegExp(repo["pattern-keyword"].match),
  "字符类": new RegExp(repo["pattern-class"].match),
  "契约字段": new RegExp(repo["contract-field"].match),
  "枚举": new RegExp(repo["contract-enum"].match),
  "类型": new RegExp(repo["contract-type"].match),
  "修饰符": new RegExp(repo["contract-modifier"].match),
  // `#key` 是多分支（行首 / 紧跟 `{` 或 `,` / 空格分隔的后续键），JS 侧合并成
  // 一个**全局**联合体做镜像检查：只要该行里**任意一个**匹配的组含有期望词，就算命中。
  "数据键名": new RegExp(
    (repo.key.patterns ? repo.key.patterns.map((p) => "(?:" + p.match + ")") : [repo.key.match]).join("|"),
    "g"
  ),
  // 最新标准（Edition / 特性域 / featag / weak*）；规则本体仍从 grammar 动态读，
  // 断言写死的是**应被识别的写法**，不是正则副本 —— grammar 改了这里不会悄悄漂移。
  "版本声明（新写法）": new RegExp(pick(D, "版本声明").match),
  "特性开关（带域名）": new RegExp(pick(D, "特性开关").match),
  "弱声明族": new RegExp(pick(D, "弱声明族指令").match),
  "契约级依赖": new RegExp(pick(D, "契约级依赖声明").match),
  "featag 带参": new RegExp(repo.featag.patterns[0].match),
  "featag 无参": new RegExp(repo.featag.patterns[1].match),
  "featag 声明落点": new RegExp(repo["featag-decl"].patterns[0].match),
  "featag 声明": new RegExp(repo["featag-decl"].patterns[1].match),
  "保留元数据键": new RegExp(repo.key.patterns[0].match),
};

const cases = [
  ["@contract 事项 strict {", "契约声明 @contract", "事项"],
  ["@type name: 手机号 {", "类型声明 @type", "手机号"],
  ["@type name: date {", "类型声明 @type", "date"],
  ["@is 事项", "契约调用 @is", "事项"],
  ["@is type(事项)", "契约调用 @is（类型标注）", "事项"],
  ["@version v4", "指令 @version", "v4"],
  ["@feature enable for", "指令 @feature", "for"],
  ["@when $env.DEBUG == \"1\"", "指令 @when", "@when"],
  ["@for h in a b {", "指令 @for", "in"],
  ["include \"ui.sml\" as ui", "指令 include", "include"],
  ["@base {", "片段声明 @name", "base"],
  ["  &base", "片段调用 &name", "base"],
  // 邮箱中的 @ 不应被当作片段声明（这些串不应命中 @ 片段声明规则）
  ["to: a@b.c", "片段声明 @name", "@b", true],
  ["cc: ops@example.com", "片段声明 @name", "@example", true],
  // 模式关键字（中文）
  ["    序列: [", "模式关键字", "序列"],
  ["    类: 数字", "模式关键字", "类"],
  ["    次: 4", "模式关键字", "次"],
  ["    直到: 行尾", "模式关键字", "直到"],
  ["    可选: true", "模式关键字", "可选"],
  // 模式关键字（英文）
  ["    seq: [", "模式关键字", "seq"],
  ["    class: digit", "模式关键字", "class"],
  ["    times: 4", "模式关键字", "times"],
  ["    any-of: [", "模式关键字", "any-of"],
  // 字符类（中英）
  ["    类: 数字", "字符类", "数字"],
  ["    类: 字母", "字符类", "字母"],
  ["    class: digit", "字符类", "digit"],
  ["    class: alpha", "字符类", "alpha"],
  // 契约
  ["名称: str", "契约字段", "名称"],
  ["密级: enum [ 公开 内部 秘密 机密 绝密 ] default 公开", "枚举", "公开 内部 秘密 机密 绝密"],
  ["承诺时限: int min 1 max 90", "类型", "int"],
  ["承诺时限: int min 1 max 90", "修饰符", "min"],
  ["区划代码: \"330106\"", "数据键名", "区划代码"],
  // 同一行多个字段（「字段组合」）：非行首的键也要命中
  ["web { host: a, port: 8080 }", "数据键名", "port"],
  ['address { city: Shanghai  zip: "200120" }', "数据键名", "zip"],
  ["m: [ { a: 1, b: 2 } ]", "数据键名", "b"],
  // —— 最新标准：版本号 = 功能集、带域特性名、featag、weak* ——
  ["@version 50 \"camelia\" dev", "版本声明（新写法）", "50"],
  ["@version \"camelia\"", "版本声明（新写法）", "\"camelia\""],
  ["@feature enable type.featag", "特性开关（带域名）", "type.featag"],
  ["@feature base v4", "特性开关（带域名）", "v4"],
  ["@weakbind tls", "弱声明族", "tls"],
  ["@weakdata highlight", "弱声明族", "highlight"],
  ["@weakdoc api-docs", "弱声明族", "api-docs"],
  ["@requires Endpoint", "契约级依赖", "Endpoint"],
  ["wea !critical !obey[1, 2], name { }", "featag 带参", "obey"],
  ["wea !critical, name { }", "featag 无参", "critical"],
  ["!cert: str -> tls.cert", "featag 声明落点", "tls.cert"],
  ["!strict-paths", "featag 声明", "strict-paths"],
  ["cert: str from-featag", "修饰符", "from-featag"],
  ["__featags: [ { name: critical } ]", "保留元数据键", "__featags"],
  ["@contract 事项 warn {", "契约声明 @contract", "warn"],
];

let fail = 0;
for (const [src, rule, expect, negated] of cases) {
  const re = rules[rule];
  re.lastIndex = 0;
  const hits = [];
  if (re.global) {
    let x;
    while ((x = re.exec(src)) !== null) {
      hits.push(x);
      if (x[0].length === 0) re.lastIndex++;   // 防零宽匹配死循环
    }
  } else {
    const x = src.match(re);
    if (x) hits.push(x);
  }
  // 全局规则下「任意一个匹配的任意一组含期望词」即算命中（同一行多字段就靠这个）
  let got = "";
  for (const x of hits) {
    for (let i = 0; i < x.length; i++) if ((x[i] || "").includes(expect)) got = x[i];
    if (!got && x[0].includes(expect)) got = x[0];
  }
  const ok = negated ? hits.length === 0 : hits.length > 0 && got.includes(expect);
  if (!ok) fail++;
  const tag = negated ? " (期望不匹配)" : "";
  console.log(`${ok ? "ok  " : "FAIL"}  ${rule.padEnd(18)} ${src.padEnd(52)} -> ${got || (hits[0] ? hits[0][0] : "(none)")}${ok && negated ? " ✓未命中" : ""}`);
}

// 分色断言：声明与调用必须不同 scope
const declScope = repo["contract-block"].beginCaptures["2"].name;
// `@is` 规则是「整行尾部 + 内层 patterns」：契约名的 scope 在内层，不能按位置下标取
const isRule = pick(D, "调用契约：@is Name");
const callScope = (isRule.captures["3"].patterns || [])
  .find((p) => (p.name || "").startsWith("variable."))?.name;
const fragDecl = pick(D, "片段声明 @name").captures["2"].name;
const fragCall = repo["fragment-ref"].captures["2"].name;
// `@type` 的 begin 现在是 `(@type)(name)(:)(类型名)({)`：类型名在组 4
const typeDecl = repo["type-block"].beginCaptures["4"].name;
console.log("\nscope 检查:");
console.log(`  契约名 声明=${declScope} 调用=${callScope} ${declScope !== callScope ? "OK" : "FAIL"}`);
console.log(`  片段名 声明=${fragDecl} 调用=${fragCall} ${fragDecl !== fragCall ? "OK" : "FAIL"}`);
console.log(`  类型名 声明=${typeDecl} ${typeDecl === declScope ? "OK(与契约名同类)" : "WARN"}`);
if (declScope === callScope || fragDecl === fragCall) fail++;

// ---------------------------------------------------------------------------
// smlite：独立语言 / 语法 / 贡献点检查。原有 SML 断言全部保留，下面只新增。
// ---------------------------------------------------------------------------
const ck = (ok, label, extra = "") => {
  if (!ok) fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${label}${extra ? "  " + extra : ""}`);
};
console.log("\n--- smlite ---");

const sg = JSON.parse(readFileSync(join(HERE, "..", "syntaxes", "smlite.tmLanguage.json"), "utf-8"));
const sr = sg.repository;
ck(sg.scopeName === "source.smlite", "scopeName = source.smlite", sg.scopeName);
ck(Array.isArray(sg.fileTypes) && sg.fileTypes.includes("smlite"), "fileTypes 含 smlite");

// 只检查正则本体：注释里出现「weak 等文档特性」这类说明文字不算违规。
const regexTexts = [];
const collectRegexes = (node) => {
  if (!node || typeof node !== "object") return;
  for (const [k, v] of Object.entries(node)) {
    if (["match", "begin", "end"].includes(k) && typeof v === "string") regexTexts.push(v);
    else if (k !== "comment") collectRegexes(v);
  }
};
collectRegexes(sg);
const allRegex = regexTexts.join("\n");
for (const banned of ["@", "&", "/\\*", "\\\\*", "_\\*"]) {
  ck(!allRegex.includes(banned), `smlite 正则不含 SML 特性 ${banned}`);
}
for (const key of ["contract-block", "directive", "fragment-ref", "featag", "weakdoc", "envvar"]) {
  ck(!(key in sr), `smlite 无 SML 规则 ${key}`);
}

ck(sr.comment.name === "comment.line.number-sign.smlite", "# 行注释 scope", sr.comment.name);
ck(sr.string.name === "string.quoted.double.smlite", "引号串 scope", sr.string.name);
ck(sr.string.patterns[0].name === "constant.character.escape.smlite", "转义 scope", sr.string.patterns[0].name);
ck(sr.constant.match.includes("true|false|null"), "true/false/null 常量规则");
ck(sr.number.match.includes("[eE]"), "数字规则含科学计数");
ck(sr.key.patterns.every((p) => p.name === "variable.other.member.smlite"), "key: / 顶层 key { / 引号键同为键 scope");
ck(sr.bare.name === "string.unquoted.smlite", "裸词 scope", sr.bare.name);
const pn = sr.punctuation.patterns.map((p) => p.name).join(" ");
ck(pn.includes("key-value") && pn.includes("comma") && pn.includes("block") && pn.includes("array"),
  "标点 scope 覆盖 : , { } [ ]");

const re = (s) => new RegExp(s);
const hit = (r, s) => r.exec(s);
ck(!!hit(re(sr.comment.match), "# note: 1"), "# 注释命中");
ck(!!hit(re(sr.key.patterns[0].match), '"名字": 1'), "引号键命中");
ck(!!hit(re(sr.key.patterns[1].match), "名称: 1"), "中文裸键命中");
ck(!!hit(re(sr.key.patterns[2].match), "  group {"), "顶层 key { 命中");
ck(!!hit(re(sr.constant.match), "v: true"), "true 命中常量");
ck(!hit(re(sr.constant.match), "v: maybe"), "maybe 不命中常量");
ck(!!hit(re(sr.number.match), "x: 1.5") && !!hit(re(sr.number.match), "x: 1e10"), "浮点与科学计数命中数字");
ck(!hit(re(sr.number.match), "x: cn-north-1"), "裸词里的 -1 不切数字");
ck(!!hit(re(sr.string.patterns[0].match), '"a\\u0041"'), "\\uXXXX 命中转义");
ck(!!hit(re(sr.bare.match), "hello-world"), "裸词命中");
ck(!hit(re(sr.bare.match), "123"), "纯数字不落裸词规则");

const pkg = JSON.parse(readFileSync(join(HERE, "..", "package.json"), "utf-8"));
const lang = pkg.contributes.languages.find((l) => l.id === "smlite");
ck(!!lang && lang.aliases.includes("SMLite") && JSON.stringify(lang.extensions) === '[".smlite"]',
  "languages 注册 smlite / .smlite");
ck(lang && lang.configuration === "./language-configuration.smlite.json", "smlite 独立语言配置");
const gr = pkg.contributes.grammars.find((g) => g.language === "smlite");
ck(!!gr && gr.scopeName === "source.smlite" && gr.path === "./syntaxes/smlite.tmLanguage.json",
  "grammars 注册 source.smlite");
for (const ev of ["onLanguage:smlite", "workspaceContains:**/*.smlite"]) {
  ck(pkg.activationEvents.includes(ev), `activationEvents 含 ${ev}`);
}
const defs = pkg.contributes.configurationDefaults["[smlite]"];
ck(!!defs && !("editor.tabCompletion" in defs) && !JSON.stringify(defs).includes("@"),
  "[smlite] 默认项不套用 SML 契约补全设置");
const prop = pkg.contributes.configuration.properties["smlite.diagnostics.enabled"];
ck(!!prop && prop.type === "boolean" && prop.default === true, "smlite.diagnostics.enabled 配置存在");
const lc = JSON.parse(readFileSync(join(HERE, "..", "language-configuration.smlite.json"), "utf-8"));
ck(lc.comments.lineComment === "#" && !("blockComment" in lc.comments), "语言配置只有 # 行注释");
ck(JSON.stringify(lc.brackets) === JSON.stringify([["{", "}"], ["[", "]"]]),
  "括号配对仅 {} / []");

console.log(fail === 0 ? "\nALL PASS" : `\n${fail} FAILED`);
process.exit(fail ? 1 : 0);
