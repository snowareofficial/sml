// SPDX-License-Identifier: MulanPSL-2.0
// 「同因同码」冒烟（JS 侧）：错误码挂没挂上 `e.code`。
//
//   node js/probe-error-codes.mjs
//
// 与 `rust/tests/error_codes.rs` 是同一组条件，**期望码必须一致** ——
// 这正是 W10 的意义：各端措辞可以不同，码相同就是同一件事。
//
// 注意 `want === null` 的两类含义：
//   1) 合法形态的**正对照**（应当解析成功）；
//   2) 仍在 JS 侧静默通过、且**尚未判定**的静默点 —— 那些是 W16 的对象，
//      判定之前不要在这里假装它们有码（用户已裁决「全做」，正在逐条落地）。
// W16 已把 LEX / PARSE 那一批（未闭合字符串与块注释、未知转义、\u 非法、
// 多余的结束符号、闭合符错配、未闭合数组、顶层标量）改成显式报码，见下面的用例。

import { parse, parseSafe, parseAll } from "./sml.mjs";

const CASES = [
  // [源码, 期望码或 null（null = 应当解析成功）, 可选 parse 选项]
  ["@version v9\nk: 1\n", "E-FEATURE-004"],
  // 未知名特性：此前 JS 静默加入集合（只有 Rust 报 E-FEATURE-003）—— 跨端差异，现已对齐
  ["@feature enable nosuch\nk: 1\n", "E-FEATURE-003"],
  // 但**注释里提到的** `@feature` 不是指令（旧实现按 /@feature…/g 裸扫，连注释也收 ——
  // 以前"任意名字静默入集"看不出来，一加校验就冒出假错误：advanced.sml:5 曾这么中过）
  ["# @feature enable nosuch\nk: 1\n", null],
  ["/* @feature enable nosuch */\nk: 1\n", null],
  ["@feature enable for  # 行尾注释不是特性名\nk: 1\n", null],
  ["server { @is Nope }\n", "E-CONTRACT-001"],
  // I-9：近名契约提示（码不变，只追加中文建议）
  ["@contract Server { port: int }\nserver { @is Servr }\n", "E-CONTRACT-001"],
  ["@contract S { port: int }\nserver { @is S }\n", "E-CONTRACT-003"],
  ["@contract S { port: int }\nserver {\n  @is S\n  port: oops\n}\n", "E-CONTRACT-002"],
  ["@contract S { port: int }\nserver {\n  @is S\n  port: 1\n  extra: 2\n}\n", "E-CONTRACT-004"],
  ["@contract S { ratio: num min 0 max 1 }\nserver {\n  @is S\n  ratio: 2\n}\n", "E-CONTRACT-005"],
  ["include \"nope.sml\"\n", "E-INCLUDE-001"],
  // 空键列表：解析目标列表在 parse() 作用域之外，曾抛宿主 ReferenceError
  // （fail is not defined）而不是带码错误 —— W14 修。
  ["include \"x.sml\" as w { }\n", "E-INCLUDE-005"],
  // W16 余额①：未定义片段引用原先被当普通键（静默退化成字符串），现与 Rust 同码
  ["k: &nope\n", "E-INCLUDE-006"],
  // —— W16 落地：LEX / PARSE 的静默点改为显式报码（与 Rust 同码） ——
  ["k: \"abc\n", "E-LEX-001"],          // 未闭合字符串（原先静默吃进文件剩余部分）
  // T21（2026-11-06）：转义符后**直接**遇 EOF 是 006（改前本端报 001）
  ["k: \"abc\\", "E-LEX-006"],
  ["k: 1\n/* 未闭合\n", "E-LEX-002"],   // 未闭合块注释
  ["k: 1\n_* 未闭合\n", "E-LEX-003"],   // 未闭合块注释（_* *_）
  ["k: \"a\\qb\"\n", "E-LEX-004"],       // 未知转义（原先原样保留 —— 静默改数据）
  ["k: \"\\u12\"\n", "E-LEX-005"],       // \u 位数不足（原先抛宿主 RangeError，无码）
  ["m: [ } ]\n", "E-PARSE-003"],         // 数组里多余的 }（原先静默得 {"m":[]}）
  ["a { ] }\n", "E-PARSE-002"],          // 闭合符错配（原先静默得 {"a":{}}）
  ["a: 1\n}\n", "E-PARSE-003"],          // 顶层多余的 }（原先静默忽略）
  ["a: [1, 2\n", "E-PARSE-001"],         // 未闭合数组
  // 未闭合**块**：此前 `parseBlock` 循环因 EOF 退出后直接 return（数组路径早有检查）⇒
  // `basic { a: 1`（缺 `}`）被**静默接受**，而 Rust / C / C++ / Lua 全报 E-PARSE-001。
  // 后果最重的是**编辑器诊断**（走 parseSafe）看不见这类错误。现补齐。
  ["basic { a: 1\n", "E-PARSE-001"],
  ["x { y { \n", "E-PARSE-001"],         // 嵌套块未闭合
  ["a { b: 1 }\n", null],                // 正对照：正常闭合的块（`}` 恰为末 token）不许误判
  ["42\n", "E-PARSE-008"],               // 顶层标量（原先造键 {"42":42}）
  // 收紧（T9）：裸标量后跟块/数组/键值 ⇒ 报（原本静默重解释成块类型名，序列化 ≠ 原文）
  ["42\na { b: 1 }\n", "E-PARSE-008"],
  ["42\nb: 1\n", "E-PARSE-008"],
  ["42\n[1, 2]\n", "E-PARSE-008"],
  ["@version v1\n42\n", null],          // 正对照：带指令的顶层标量（首结构是 @ 指令，非裸标量）不报
  ["server web { a: 1 }\n", null],      // T9 正对照：裸词标识符作块类型名不算值型标量，合法块不报
  // —— 键位置上的裸 `:`（P1 欠账，与 Rust / C 对齐 E-PARSE-006）——
  // `::` 被词法切成两个 `:` ⇒ 第二个 `:` 落到**键位置**。Rust 报 E-PARSE-006；
  // 此前的 JS 把裸 `:` 当键名 ⇒ `X { a: B::C }` 静默得 {"a":"B",":":"C"}
  // （键被改、值被拆、**还不报错** —— 典型静默数据损坏）。
  ["X { a: B::C }\n", "E-PARSE-006"],     // 块内：裸 `:` 落在键位置
  ["a: B::C\n", "E-PARSE-006"],           // 顶层：同一机制
  // 正对照：含 `:` 的标量**加引号**后合法；quoted key 含 `:` 也合法 —— 不许被误伤
  ["a: \"B::C\"\n", null],
  ["\"x:y\": 1\n", null],
  ["a: b\n", null],
  // —— W16 正对照：合法形态**不许被误伤**（null = 应当解析成功） ——
  ["k: \"a\\nb\\t\\\"c\\\\d\"\n", null],
  ["k: \"\\u4e2d\\u{1F680}\"\n", null],
  ["m: [ 1, [2, 3], 4 ]\n", null],
  ["a: 1\nb: 2\n", null],
  ["hello world\n", null],               // 两 token，值可往返 ⇒ 不算顶层标量
  ["42: x\n", null],
  // `@feature` 整行在词法前剥掉：此前靠「遇到 } 就停」猜边界，会把整份文档吞成 {}
  ["@feature enable for\nsvg {\n  w: 1\n}\n", null],
  // 特性名白名单的正对照：JS 别名（top-array / bareword-str / escape）与 Rust 的
  // 15 个注册名**并集**才算合法 —— 否则会把既有合法文档误报成"未知特性"
  ["@feature enable top-array\nk: 1\n", null],
  ["@feature enable bareword-str, escape\nk: 1\n", null],   // 逗号分隔也要认
  ["@feature disable env, contract\nk: 1\n", null],
  // —— W16 余额②：未注册指令（位置参数 / 无片段体）⇒ E-PARSE-005 ——
  ["@foo bar { x: 1 }\n", "E-PARSE-005"],
  ["@foo bar\n", "E-PARSE-005"],
  ["@f type: { x: 1 }\n", "E-PARSE-020"],       // 显式参数后缺取值
  ["@f type: A type: B { }\n", "E-PARSE-020"],  // 同一参数重复
  // 正对照：`@foo { }`（无参数带体）是**合法片段定义**，不许被一律判 005 误伤
  ["@foo { x: 1 }\n", null],
  ["@f { x: 1 }\ny: &f\n", null],
  ["@f type: Server name: prod { x: 1 }\ny: &f\n", null],
  // —— W16 余额③：特性门控（此前 env / contract / fragment 全无门控，
  //      只有 include 做了 —— 把 parser 当沙箱用时，「关掉」其实没关）——
  ["k: &f\n", "E-FEATURE-001", { features: ["include"] }],          // fragment 关闭
  ["@f { x: 1 }\n", "E-FEATURE-001", { features: ["include"] }],    // 片段定义需 fragment
  ["@contract C { x: int }\n", "E-FEATURE-001", { features: ["include"] }], // 契约未启用
  ["a { @is C }\n", "E-FEATURE-001", { features: ["include"] }],    // @is 同属 contract
  ["k: $env.NOPE_X\n", "E-FEATURE-002", { features: ["include"] }], // env 关闭（码是 002 不是 001）
  // 正对照：把特性开着就不许误伤
  ["k: $env.NOPE_X\n", null, { features: ["env"] }],
  // —— W16 余额④：模式匹配的预算。JS 是原生 RegExp，运行时插不进计数器，
  //      故预算落在**编译期**（最坏展开估算，见 sml.mjs 的 compilePatternToRe）——
  ["@type name: T { 序列: [ { 组: { 类: 数字, 次: \"+\" }, 次: \"+\" } ] }\n@contract C { x: T }\n",
   "E-LIMIT-002"],                                     // `(a*)*` 形状：1000 × 1000
  ["@type name: T { 序列: [ { 正则: \"^a+$\", 次: \"+\" } ] }\n@contract C { x: T }\n",
   "E-LIMIT-002"],                                     // 内联正则 + 无界量词（经典 ReDoS 形状）
  // 正对照：正常模式（有界量词 / 单独内联正则）必须照常编译
  ["@type name: T { 序列: [ { 类: 数字, 次: 3 } ] }\n@contract C { x: T }\n", null],
  ["@type name: T { 序列: [ { 正则: \"^a+$\", 次: 2 } ] }\n@contract C { x: T }\n", null],
  ["@type name: T { 序列: [ { 名: 段, 类: 数字, 次: 4 } { 类: 空白, 次: \"+\" } ] }\n@contract C { x: T }\n", null],

  // —— 版本矩阵（一）：JS 现支持 v1..v4（含无 v 前缀写法）——
  // 严格模式（v2/v3/v4）关闭 bareword-string：裸词字符串 ⇒ E-FEATURE-005。
  ["@version v1\nname: John\n", null],
  ["@version 1\nname: John\n", null],                       // 无 v 前缀与 v1 同义
  ["@version v2\nname: John\n", "E-FEATURE-005"],
  ["@version v3\nname: John\n", "E-FEATURE-005"],
  ["@version v4\nname: John\n", "E-FEATURE-005"],
  ["@version v2\nname: \"John\"\n", null],                   // 引号串不受严格模式影响
  ["@version v3\nk: 42\n", null],                           // 数字（非裸词字符串）不受影响
  ["@version v3\nflag: true\n", null],                      // 布尔同理
  ["@version v3\narr: [ \"a\" \"b\" ]\n", null],            // 引号串数组元素 OK
  ["@version v3\narr: [ a b c ]\n", "E-FEATURE-005"],       // 裸词数组元素同样被拒
  ["@version v0\nk: 1\n", "E-FEATURE-004"],                 // 非法版本（低于 v1）
  ["@version v5\nk: 1\n", "E-FEATURE-004"],                 // 超出 v4
  ["@version v9\nk: 1\n", "E-FEATURE-004"],                 // 既有非法版本用例（保持）
  // —— 版本矩阵（二）：`@feature base vN` 同 `@version vN` 设基集 ——
  ["@feature base v3\nname: John\n", "E-FEATURE-005"],
  ["@feature base v2\nk: 1\n", null],
  ["@feature base v9\nk: 1\n", "E-FEATURE-004"],            // 非法 base 参数
  // —— 调用方逐项控制 feature（opts.features = 允许集上限，Set / Array 皆可）——
  // 关：调用方不给 contract ⇒ 文档的契约语法被禁（E-FEATURE-001）
  ["@contract C { }\na { @is C }\n", "E-FEATURE-001",
    { features: ["include", "fragment", "env", "bareword-str", "namespace", "implicit-ns"] }],
  // 开：调用方给了 contract ⇒ 契约语法可用
  ["@contract C { }\na { @is C }\n", null,
    { features: ["contract", "include", "fragment", "env", "bareword-str", "namespace", "implicit-ns"] }],
  // 越权开启被拒：调用方允许集不含 typed-block，文档却 @feature enable typed-block ⇒ E-FEATURE-009
  ["@feature enable typed-block\nk: 1\n", "E-FEATURE-009",
    { features: ["include", "contract", "env", "fragment", "bareword-str", "namespace", "implicit-ns"] }],
  // 与文档内部 @feature 组合：文档 disable env（在调用方允许集内）⇒ 仍能解析
  ["@feature disable env\n@contract C { }\na { @is C }\n", null,
    { features: ["contract", "include", "fragment", "env", "bareword-str", "namespace", "implicit-ns"] }],
  // —— include 环检测（三）：互相 include ⇒ E-INCLUDE-002；菱形包含正对照 ——
  ["include \"a.sml\"\n", "E-INCLUDE-002",
    { files: { "a.sml": "include \"b.sml\"\n", "b.sml": "include \"a.sml\"\n" } }],
  ["include \"a.sml\"\n", null,
    { files: { "a.sml": "include \"b.sml\"\ninclude \"c.sml\"\n",
               "b.sml": "include \"d.sml\"\n", "c.sml": "include \"d.sml\"\n",
               "d.sml": "x: 1\n" } }],
];

let bad = 0;
for (const [src, want, opts] of CASES) {
  let got = null;
  try {
    parse(src, opts);
  } catch (e) {
    got = e.code || null;
  }
  const ok = got === want;
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"}  期望=${want} 实得=${got}  ${JSON.stringify(src)}`);
}

// 深度闸门（E-LIMIT-001）
let deep = "";
for (let i = 0; i < 200; i++) deep += "a { ";
let deepCode = null;
try {
  parse(deep);
} catch (e) {
  deepCode = e.code;
}
if (deepCode !== "E-LIMIT-001") {
  bad++;
  console.log(`FAIL  深度闸门 期望=E-LIMIT-001 实得=${deepCode}`);
} else {
  console.log("ok    深度闸门 E-LIMIT-001");
}

// 报错走的是宿主异常还是带码错误，用 parseSafe 看一眼
const r = parseSafe("server { @is Nope }\n");
if (r.ok || r.code !== "E-CONTRACT-001") {
  bad++;
  console.log(`FAIL  parseSafe 未把码交出来（code=${r.code}）`);
} else {
  console.log("ok    parseSafe 交出了 code");
}

// I-9：`@is` 的近名契约必须给出建议；没有候选时文案不得变化。
{
  let hintMsg = "", plainMsg = "";
  try {
    parse("@contract Server { port: int }\nserver { @is Servr }\n");
  } catch (e) { hintMsg = e.message || ""; }
  try {
    parse("server { @is Zzzzzz }\n");
  } catch (e) { plainMsg = e.message || ""; }
  if (hintMsg.includes("你是不是想写 `Server`？")) {
    console.log("ok    I-9 近名契约提示");
  } else {
    bad++;
    console.log(`FAIL  I-9 近名契约提示缺失：${hintMsg}`);
  }
  if (!plainMsg.includes("你是不是想写")) {
    console.log("ok    I-9 无候选时文案不变");
  } else {
    bad++;
    console.log(`FAIL  I-9 无候选却给了建议：${plainMsg}`);
  }
}

// —— W7：一次返回多条错误；旧 parse/parseSafe 仍是首错 ——
{
  const src = 'a: "a\\qb"\nb: [ }\n}\nc: 42\n';
  const all = parseAll(src);
  let first = null;
  try { parse(src); } catch (e) { first = e.code; }
  if (!all.ok && all.errors.length >= 2 && all.errors[0].code === "E-LEX-004"
      && first === "E-LEX-004") {
    console.log(`ok    parseAll 收集 ${all.errors.length} 条，parse 仍首错`);
  } else {
    bad++;
    console.log(`FAIL  parseAll 多错误：got=${JSON.stringify(all)} first=${first}`);
  }
  const good = parseAll("x: 1\ny: [1, 2]\n");
  if (good.ok && good.value.y[1] === 2 && good.errors.length === 0) {
    console.log("ok    parseAll 正常文档带 value");
  } else {
    bad++;
    console.log(`FAIL  parseAll 正常文档：${JSON.stringify(good)}`);
  }
}

// —— 文件级规范化：开头的 UTF-8 BOM（U+FEFF）必须被忽略 ——
// 为什么值得一条断言：BOM **不是**本词法器的分隔符，不去掉会被吞进第一个单词 ⇒
// 键名**静默**变成 "\uFEFFx"（**解析照样"成功"** —— 所以只测"能不能解析"抓不到它）。
// 来源很常见：Windows 记事本「另存为 UTF-8」。Rust / C / C++ / Lua 同轮对齐。
{
  const bomDoc = parse("\uFEFFx: 1\n");
  const keys = bomDoc && typeof bomDoc === "object" ? Object.keys(bomDoc) : [];
  if (keys.length === 1 && keys[0] === "x" && bomDoc.x === 1) {
    console.log("ok    BOM 开头被忽略（键名仍是 x）");
  } else {
    bad++;
    console.log(`FAIL  BOM 开头未被忽略：keys=${JSON.stringify(keys)}`);
  }
}

console.log(bad === 0 ? "ALL OK" : `${bad} FAILED`);
process.exit(bad === 0 ? 0 : 1);
