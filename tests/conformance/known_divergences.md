# 跨实现一致性：已知分歧台账

本目录是 W5 的产出：**一份共享用例，五端（Rust / C / C++ / JS / Lua）各跑一遍，比较值树**。

## 2026-11-21 复核

实测 **AGREE 89 / DIVERGE 0**（`python tests/conformance/run_conformance.py --require-all`，
五端工具链齐全；`19` / `20` 仍以 `*` 放行）。新增 `84`–`89` 六条钉子，对应新特性
`lex.quotes`（单引号 / 三引号字符串族）：

| 用例 | 钉的是什么 | 端 |
|---|---|---|
| `84_quotes_off_bareword` | **关闭时**（默认）`'` 只是裸词字符：`a: 'x'` ⇒ `"'x'"` | 五端 AGREE（零行为变化的正证据）|
| `85_quotes_single` | `'…'`：只认 `\\` `\'`、**不插值**、可跨行、`''` 是空串 | rust（其余 SKIP）|
| `86_quotes_triple` | `"""…"""`（内部允许单个 `"`、会插值）/ `'''…'''`（完全原样）/ 六引号空串 | rust（其余 SKIP）|
| `87_quotes_four_error` | `""""` = 三段串开始 + 内容首字符 `"` ⇒ **未闭合** `E-LEX-001` | rust（其余 SKIP）|
| `88_quotes_unclosed_error` | 未闭合 `'` ⇒ `E-LEX-001`（不新造码） | rust（其余 SKIP）|
| `89_quotes_apostrophe_error` | 开启后 `a: it's` ⇒ `E-LEX-001`（**预期副作用**，要写进使用说明）| rust（其余 SKIP）|

**#21 跨端：`lex.quotes` 只有 Rust 实现（已知差异，非缺陷）。**
C / C++ / JS / Lua 未实现该特性 ⇒ `@feature enable lex.quotes` 报 `E-FEATURE-003`（未知特性名）。
为让用例仍然可执行且**不伪造一致**，driver 新增用例级跳过协议：

```
# conformance: skip-endpoints c, cpp, js, lua
```

被列出的端记 `skip`（表格里显式打印，另有「用例级跳过」一节逐条列出），
其余端照常比较；`--require-all` 仍只要求**工具链**齐全，与用例级跳过无关。
**边界**：只有「某端根本没有这个特性」才能用它；两端都实现了但结果不同 ⇒ 那必须
登记到本台账，不许拿 skip 盖住。端名写错会当场报错并退出 1。

同时收敛了一条 **Rust 端内部**判据打架（原 F-07，见文末「顺带发现」）：
`compute_string_spans` 与词法器现在共用同一个 `scan_string_at`
（`rust/sml-lex/src/lib.rs`），`'…'` / `'''…'''` / `"""…"""` / `"…"` 的识别在「剥指令」与「正式解析」
两趟里**完全一致**；顺带修了「注释里的引号会开启字符串区间」这处更宽的漂移。
默认套件（`lex.quotes` 关）里 `a: it's` 的行为**不变**（仍是一个裸词），
变的是「它后面那行 `@feature` 会不会被吞」—— 现在不会。

## 2026-11-17 复核

默认套件仍 **AGREE 83 / DIVERGE 0**。本轮补了外置修饰符（`E-CONTRACT-011`）的 Rust 缺口与四端接线：
`Modifier{apply,check,check_group}` 五端同形、注册冲突统一 `E-EXT-002`、校验失败统一 `E-CONTRACT-011`。
Rust 另修了四类曾**静默漏跑**的分支：组合 / 模式 / 外置类型字段的 `check`、默认值回填值的 `check`、
数组元素契约的 `check_group`、多契约叠加时同名字段修饰符被丢弃（后者改报 `E-CONTRACT-016`）。

⚠️ **外置修饰符不进 conformance 默认套件**：五端 dumper（`tools/gen/dump_c.c`、`dump_cpp.cpp`、
`dump_js.mjs`、`dump_lua.lua` 与 Rust `smltools`）都没有注入扩展的通道，而「零扩展 = 零影响」要求
未注册修饰符保持各端既有路径（码并不统一：Rust `E-PARSE-006`，C++ 回落成契约引用，JS / Lua
把词当成下一个字段）。**已注册的** `apply` / `check` / `check_group` 由各端同形单测钉住：
`rust/tests/ext_modifier.rs`、`c/tests/test_codes.c`、`cpp/tests/test_codes.cpp`、
`js/test_ext.mjs`、`lua/test_codes.lua`（同一份 SML 源、同一码 `E-CONTRACT-011`）。
要让修饰符进共享套件，需先给五端 dumper 加统一的测试修饰符注入通道（另立一片）。

## 2026-11-16 复核

实测 **AGREE 83 / DIVERGE 0**（`python tests/conformance/run_conformance.py --require-all`；
`19` / `20` 以 `*` 放行）。新增 `71`–`75` 五条 weak* 钉子：**`@weakbind` 悬空 / 连续 /
目标标量 / 目标数组 ⇒ `E-PARSE-029`**，**文档级重复 `@weakdoc` ⇒ `E-PARSE-030`**，
五端同码（此前四端把悬空当"静默丢弃"、重复不判）。新增 `70_fragment_overwrite`：**片段撞父块同名键 ⇒ 直接覆盖**
（父值丢失，不提升数组）—— C++/Lua 此前提升为数组、值树与 Rust 分歧，已按权威改成原位覆盖；
告警 `W-PARSE-002` 由各端诊断单测钉住（conformance 只比值树）。新增 `66`–`69` 四条 featag 歧义码钉子：**B1 空名/连续 `!` ⇒
`E-PARSE-026`**（契约体声明处 + 块头 featag 区）、**B3 块名/首词位置 `!` 开头 ⇒
`E-PARSE-028`**，五端同码（此前只有 Rust 判，四端会退化成 021/027 或静默）。新增 `64_type_regex`：**`@type` 的 `正则:` 逃生舱五端同树**
（纯正则 + 与结构化写法混用）—— Rust 原生受限 IR，C / C++ / Lua 移植同构子集，JS 走 RegExp；
各端钉子见 `c/` `cpp/` `lua/` 的 `test_codes` 里 `[PATTERN-REGEX]`。
新增 `65_featag_dup`：**同一契约里重复声明同名 featag ⇒ `E-CONTRACT-019`**，五端同码
（此前只有 Rust 查重，四端只收集不校验）。

**契约数组的元素（`81`–`83`，2026-11-16 收口）**：`peers: [Endpoint]` 的元素按被引用契约
**逐个校验**。此前**三端没人校验**：C / C++ 的数组元素类型解析**没回落成契约引用**
（`[Endpoint]` 的元素类型留在「任意」，元素一律放行 ⇒ 契约约束被静默跳过）；
Lua 则走 `apply_contract`（**回填**默认值）⇒ 值树被改了。现已五端同口径：

| 场景 | 判据 | 用例 |
|---|---|---|
| 元素缺必填字段 | ⇒ `E-CONTRACT-003` | `81_contract_array_elem` |
| 元素里有契约未声明的键（strict） | ⇒ `E-CONTRACT-004` | `82_contract_strict_extra` |
| 元素缺一个**带 `default`** 的字段 | **不报错**（`default` 自动视为可选），且**不回填** | `83_contract_array_default` |

**口径（2026-11-16 裁决，写进教科书 `ch05-contract` §5.4.3）**：元素位置**只校验、不回填** ——
元素不是字段，回填会改用户的树；校验不需要改树。`default` 在教科书里本就"自动视为可选"，
故元素少写它**不算缺失**（Rust / C 的 `check_contract_only` 此前按 `required` 判 ⇒ 报 003，
与该口径相冲，已改；JS 原本就符合）。**码一致、文案不同**：C 端没有 path 概念（只报字段名），
Rust / JS / Lua 带路径（如 `peers[1].host`）—— 码表约定文案不是契约。

**include 部分引用（不做 conformance，逐端单测钉住）**：只有 **Rust 与 JS** 支持
`{ keys } … in "path"`；C / C++ / Lua 在识别到 `include/import { keys }` 或
`include "x" { keys }` 时**显式拒绝 `E-FEATURE-001`**（2026-11-16 统一）。改前 C 会把
`{ keys }` **静默丢掉**（只展开整个文件）、C++ 遗留 `{` 报 `E-PARSE-006`、Lua 的
`import { … }` 落进词法报 `E-PARSE-007` —— 都是错树或错码。因此该场景五端码不同
（Rust/JS = `E-INCLUDE-008`，其余 = `001`），**不能**做 conformance 用例。`E-INCLUDE-007`
（片段展开结果不是对象）是**防御分支**：片段体恒为块 ⇒ 展开恒为对象，当前不可达，
五端同构但构造不出用例。

**同轮附带（诊断对齐）**：C 端 `@feature mode <合法参数>` 误报 `E-FEATURE-008` —— 漏消费 `mode`
本身，`peek` 拿到的仍是 `"mode"`，于是永远落「参数非法」分支；已改回 `E-FEATURE-006`
（参数合法但本端未实现该子命令），与 JS / Lua / Rust 同码。C / C++ 的「未知特性名」断言从
`E-FEATURE-002` 改回 `E-FEATURE-003`（实现早已改对，是断言没跟上）。C 端的 include 越界用例
**改写**：原目标 `../README.md` 在测试 cwd 下并不存在 ⇒ 先落 `E-INCLUDE-001`，永远走不到越界判定；
改成「入口放子目录、目标放父目录」后才真正钉住 `E-INCLUDE-003`。至此 C 端 3 条、C++ 端 1 条
既存红灯清零。另按**源码实况**回填码表 `impls` 共 **11 条**（`E-PARSE-006` / `019` / `020` /
`021` / `023`、`E-FEATURE-001` / `002` / `005`、`E-CONTRACT-009` / `012`、`E-IO-001`）——
这些码在 C / C++ / Lua 早有产出点，码表却没登记；`E-CONTRACT-012` 的文案随触发点收窄同步更新
（标题从「未知数组元素类型」改为「数组元素位置不支持 enum」，因为非内置元素名在五端都已回落成
契约引用，本码只剩「元素位置写了 `enum`」一类触发）。

**新增 `76_at_no_name`：`@` 紧跟非名字记号 ⇒ `E-PARSE-011`**（判据照 Rust 的「`@` 后必须是
名字」）。此前五端分三处：C **静默丢弃整行**（`@{` 甚至能「解析成功」—— 静默丢数据），
C++ / JS / Lua 落 `E-PARSE-005`（码指错了地方：缺的是**名字**，不是「指令名不合法」），
Rust 报 011。注意与**孤立 `@`** 区分：其后是空白 / 行尾时属 `E-PARSE-004`（用例 `42` 已钉）。

**新增 `77_type_quant_over`：模式里的量词超上限 ⇒ `E-CONTRACT-013`**（四端口径）。此前**只有
JS** 用细分码：量词超上限报 `E-LIMIT-009`、量词取值非法报 `E-CONTRACT-015`、规则引用未定义 /
循环引用报 `E-CONTRACT-014`；其余四端（Rust / C / C++ / Lua）一律落 `E-CONTRACT-013`
（模式定义非法）—— 同一条件两个码会让编辑器与调用方判错类别。按「四端同码」归并：JS 改报 013，
那三个码随之**无端产出**（标 deprecated，码保留以便旧脚本识别）。判据（量词上限 1000）本就
与 JS 的 `QUANT_MAX` 对齐，改的是**码**，不是阈值。

**E-LEX-007（标识符白名单，门控 `lex.ident`）：五端齐备**（用例 `78_ident_reserved` /
`79_ident_mixed_script` 负例 + `80_ident_ok` 正对照）。判据照 Rust 的
`sml-lex/src/identifiers.rs`：白名单（ASCII 字母数字 + `_` `-` + 汉字 U+4E00–U+9FFF + 假名
U+3040–U+30FF + 谚文 U+AC00–U+D7AF）、六类拒绝共用一个码靠 detail 区分（路径保留字符 /
空白与控制 / 零宽与双向控制 Cf / 组合标记 Mn·Mc / 同形字母 / 全角兼容区），位置是**字符序号**。
接入三处：**键名**（跳过片段合并键 `&name`）、**契约字段名**、**featag 名**；外加契约级的
「每契约单一语种」（同一契约的字段名 + featag 名必须同属一种文字系统）。⚠️ 两端的**实现坑**：
C 是字节串、需自己解 UTF-8 码点；C++ 的引号串存成**带引号的** Word ⇒ 校验前先去引号；
两端的「单一语种」检查都放在契约体**收齐之后**（字段名 + featag 名一起比）。

**实现落点（各端）**：Rust 侧 `sml-contract` 新增 `check_contract_only`（只读路径：严格性 + 必填 +
类型 + 组合递归，**不**回填、**不**产契约告警），数组分支对 `ContractRef` 元素调用它；
C 端数组元素类型解析**回落成契约引用**（`[Endpoint]` 的元素类型从「任意」改成契约引用 +
`cfield.arr_ref_name`），数组分支加元素逐个**只校验**，并补齐 strict（004）那格
（本端补了对象键遍历 API `sml_obj_len` / `sml_obj_key_at`）；C++ 端在 `check_value` 的数组分支
接一条 `check_contract_only` 链（类型规格本就是递归结构，无需 C 端那套 `arr_ref_name`）；
Lua 端新增 `check_contract_only`，数组元素走它而**不再**走 `apply_contract`（那是回填）。

## 2026-11-15 复核

实测 **AGREE 63 / DIVERGE 0**（`python tests/conformance/run_conformance.py --require-all`
五端全部可用；`19` 以 `*` 放行）。

新增 `61_array_bare_block`：**数组位置的裸块**。`[ A B item { … } ]` 在 Rust 里是**一个**
块元素（多契约 + 块名 + 元数据），此前 JS 把它拆成四个标量（静默错树）、C / C++ / Lua 各
写各的；现在五端共用各自键位置的那一份实现（见 `docs/swsml/ref/grammar-divergences.md`
§4.5e）。用例同时钉住反面判据：词序列后没有 `{` ⇒ `[ plain word ]` 仍是两个标量元素。

新增 `62_type_array_elem`：**`[D]` 的数组元素**按 D 的模式校验、错误带下标 `v[1]`。
JS 早先只判「元素是个字符串」，`"abc"` 直接放行（与 Rust / C / C++ / Lua 的 `009` 不一致）；
现在 JS 的字段级与元素级共用 `checkValueType`，五端同码 `E-CONTRACT-009`。

新增 `63_featag_target`：**featag 落点 / `auto` / `from-featag` / 契约默认值** —— 判据是**值树**
（码看不出「落点有没有真写进树」），所以是正例：`Menu !density[auto]` 必须造出
`layout.density = compact`、`Seal !mark[x]` 必须把 `x` 填进 `from-featag` 字段。五端逐格同树，
即 S6–S8 四端不再「只校验参数、忽略落点」。

## 2026-11-14 判据盲区复核（兼容套件**检不出**的差异）

`python tools/check/probe_matrix.py` 四组探针（错误码 43 / 门控 11 / 值身份 20 / 警告 6）
查出 24 行套件结构上看不见的差异，逐条见 **`docs/swsml/ref/silent-divergences.md`**。
本轮收敛到 **80 行里 5 行不一致**，全部是数字载体：

- **数字载体**：JS 的 `Number` 与 LuaJIT 的 `double` 表示不了 i64 精确值（`9007199254740993`
  回退成**字符串**）与浮点身份（`1.0` / `1`、`-0.0`）。dump 现在**如实写出** `"3301…"`，
  于是 `20_num_bigint` 从「假 AGREE」变成真 DIVERGE —— 按 19 号用例同样的方式放行：
  `WAIVERS` 里写明理由，`WAIVER_SIG` 只抹平「十进制数字串 ↔ 整数」。
- `num-sci` 的 C / C++ 两格写 `1000.0`、Rust 写 `1e3`：同值同类型，纯写法差。

已全部修掉：码选择（值位置 `:` / `@`、`@is` 第二名字、C 的 `E-LEX-006`）、C 的 NUL 截断
（`sml_value.slen` + `token.len`，按字节长度存取）、Lua 超 i64 转 float、警告层无对照
（`--suite warnings` 6 条五端同码），以及上一轮记录的崩溃 / 静默接受 / 门控 / dump 丢类型。

已修（不再复现）：C 的 `default` 缺值段错误（现 `E-PARSE-021`）、Lua 丢对象字段 `null`、
四端 dump 把 `"42"` 写成裸词、未加引号的 `include`（C++ 当字段 / JS 造键）、BOM 影响 C 的
行首指令判定、`@feature disable env` 对裸词 `$env` 不生效、`@feature` 子命令错误的三种静默、
契约定义形态错误的码漂移。留了一类**码选择**差异（C / C++ 对值位置孤立 `@` 与游离 `:` 报
更具体的 004 / 006，Rust 报兜底 012）—— 那是码表该拍板的事。

## 2026-11-14 featag S2–S4 四端落地

featag 不再「四端统一不支持」（原 S9 策略作废）：C / C++ / JS / Lua 各补两处 ——
块头 `!tag [args]` 区 + `__featags` 保序数组、契约体 `!name[: 类型][-> 落点]` 整行收集。
`probe_grammar.py` 的 `featag` / `featag-decl` 两个切片五端 **AGREE**。

顺带补了三处前置缺陷（都在探针里钉住了）：

- **typed-block 不应用契约**：C / C++ / Lua 原本只认显式 `@is`，`Service { … }` 这种块头写法
  下契约的 default / 必填 / 类型校验全部失效。旧切片看不出（契约没有默认值），
  新增 `typed-block-default`（契约带 `default`）才暴露。
- **元数据键的校验范围**：统一为「跳过 `__type` / `__featags`，`__name` / `__args` 参与」，
  且块头契约校验发生在 `__name` 落位之前 —— 两条都是 Rust 实测行为
  （`S !t { }` 在严格契约下通过；`x { @is A addr Sub { } }` 报 `addr.__name`）。
- **JS dump 的 `[..]` 占位**：嵌套容器原样写 `[..]` / `{..}`，回读变成字符串 `..`
  （`!obey[4]` 的 args 从 `[4]` 变成 `[".."]`）。改为递归展开。

未做：featag **S5 使用处校验 / S6 落点 / S7 `from-featag` / S8 `!any`** —— 四端当前对未声明
featag 放行、对落点忽略，`grammar.sml` 里 `Deploy !tls replicas[3] …` 的 `spec.*` 不会写入。

## 2026-11-14 语法特性探针复核（语法特性维度）

用例级仍是 **AGREE 60 / DIVERGE 0**（`--require-all`，`19` 以 `*` 放行）。本节的增量不是用例数，
而是**按语法特性切片**的探针：`python tools/check/probe_grammar.py grammar.sml`。

`grammar.sml` 整份的第一处拒绝：C `E-CONTRACT-008`、C++ `E-CONTRACT-001`（两者都因 `@type` 未实现，
`时刻` 回落成契约名）、JS `E-CONTRACT-017`（多契约）、Lua `E-CONTRACT-008`（同 C）。
逐特性矩阵与归因见 **`docs/swsml/ref/grammar-divergences.md`**。⚠️ 契约嵌套本身四端**全 OK**，
别把 C / Lua 的 008 归到它头上。

本轮两条**待修**（此前未登记）：

- **G-01 `@type` 被 C / C++ / Lua 静默丢弃**：只写 `@type` 声明时五端同树（三端接受后丢弃），
  直到有字段用它才报错，且报的是契约码（C / Lua `E-CONTRACT-008`、C++ `E-CONTRACT-001`）而不是
  类型码 `E-CONTRACT-009`。属**静默差异**：文档声明的格式约束在这三端不生效。
- **G-02 未知特性名两个码**：~~Rust / JS 报 `E-FEATURE-003`，C / C++ / Lua 报 `E-FEATURE-002`~~
  **✅ 已收敛（2026-11-16）**：五端一律 `E-FEATURE-003`（`E-FEATURE-002` 的定义是「环境变量被禁用」，
  拿它报未知名会让编辑器与调用方判错类别）。三端的**实现**早已改报 003，是**测试断言**还钉在 002
  （`c/tests/test_codes.c`、`cpp/tests/test_codes.cpp`）—— 表现为两端各挂一条红灯，与实现无关。

另两条**同码不同因**，不判红但判据要分开写：`E-CONTRACT-018`（Rust = 要求未满足；四端 = 指令不支持，
即使所列特性已开仍报）、featag 的拒绝码随**位置**漂移（C 的 `E-CONTRACT-003` 会把「不识 featag」
误报成「契约缺字段」）。

## 2026-11-13 复核（用例级；语法特性维度的当前口径见上节）

实测 **AGREE 60 / DIVERGE 0**（`python tests/conformance/run_conformance.py --require-all`；
`19` 以 `*` 放行，见文末「放行项」）。`cases/pending/` 为空。
本批新增两组成例：`50`–`54`（三端预处理门控 + `@when/@for` 收尾 + weak* 门控）与
`55`–`60`（P5：`@version` 连写 / 点号 / `vN` / `50` / 代号 / v2 严格串）。

## 2026-11-07 复核（**历史**，计数已被上方取代）

实测 **AGREE 43 / DIVERGE 0**（`python tests/conformance/run_conformance.py`；
`19` 以 `*` 放行，见文末「放行项」）。计数以脚本输出为准。
自 2026-11-03 的 34/7 起，本轮修好七条**已登记为缺陷**的用例：

- `23_escape_unicode`：C++ 的固定四位 `\uXXXX` 用**贪婪扫描**，`\u0041b` 会把 `b` 当成
  第 5 位十六进制 ⇒ 误报 `E-LEX-005`。改为恰好取四位。
- `25_env_quoted_exact`：C 的引号串不做整串 `$env.NAME` 替换（得到空串）。已补三档口径的第 2 档。
- `11_fragment_splice`（Lua + C++ 两半）：块内独占一行的 `&base` 被当成键。
  Lua 还落进「标量」分支、把结束符 `}` 当值吃掉 ⇒ 整块未闭合；
  C++ 则多出一个 `&base` 键。两端都改为**片段展开**（字段并进当前块）。
- `30_typed_block_meta`：Lua / JS 的 dump 直接跳过 `__type` / `__name`，元数据丢失。
  改为输出块头 `Type name { … }`，并还原 `{ Type = { __type = Type } }` 的单键包装。
- `41_contract_array`：Lua 的数组元素位置只认内置类型名，非内置名一律报 `E-CONTRACT-012`。
  改为回落成契约引用（与 Rust 2026-11-03 的修法同族）；`[nope]` 的失败点随之移到校验期 008。

- `26_env_quoted_embed`：引号串内的 `$env.NAME` 原来只有 Rust 做内插，其余四端只认
  「整串恰为」的形式。四端统一为**内插**（与 Rust `interp_str` 同语义：NAME 取
  `[字母数字_ .]`，取到第一个其它字符为止）。

剩余 1 条，是**载体限制而非缺陷**：
`19`（`1.0` 的浮点身份）——JS 的 `Number` 与 LuaJIT 的 double 都无法区分 `1` 与 `1.0`。
要清零只能让五端都放弃浮点身份（改 Rust/C/C++/Lua 的 dump），那是信息损失；或者给
conformance 的 JSON 协议加 float 标记（五端全改）。建议登记为永久取舍。

## P1 先行用例（2026-11-12 · `cases/pending/`，DIVERGE 为预期）

`tests/conformance/cases/pending/` 下的先行用例**不进默认套件**：用
`python tests/conformance/run_conformance.py --pending --require-all` 跑，DIVERGE 是预期结果，
明细照常打印但不判红（退出码 0）；用例本身写坏（PARSE_FAIL）仍判红。修好后把用例移入
`cases/` 才算收敛。当时默认套件为 **52 例 AGREE 52 / DIVERGE 0**（`42`–`49` 全部收敛移入），
`cases/pending/` 已清空 —— E 组 `@when` / `@for` 四端同码，P1 先行用例全部收口。

## `@weakbind` 门控（2026-11-13 裁决，已收敛）

未开 `type.weak` 时 `@weakbind` / `@weakdata` / `@weakdoc` **五端一律报 `E-FEATURE-001`**
（用例 `53_weakbind_gate`，已进默认套件）。曾考虑过「默认忽略」，裁决为**不做**：
少一个静默路径，也少一处四端与 Rust 的对照缺口。

⚠️ #42 已按「孤立 `@` 紧邻下一行键」这一种收敛（四端词法层改为区分 `At` / `BareAt`）。
但它与 `errors/codes.sml` 里 `E-PARSE-004` 的 note 不完全一致：note 写「JS 报
`E-PARSE-011`、C 是第三种映射」，本条实测四端同报 `E-PARSE-005`。两者触发条件不同，
note 描述的那一种仍要单独钉用例，不能把本条当成全部收口。

⚠️ E 组 #44–#49 的差异根因**不是**「各端报错映射不同」，而是四端根本没有 `@when` / `@for`：
C 端已识别 `@feature enable/disable`（只识别、不门控），C++ / Lua 仍不认 `@feature`；
JS 认 `@feature` 但不认 `@when` / `@for`。所以 P3 的顺序是
**先补三端 `@feature` 门控 → 再补 `@when` / `@for`（JS 只需后者）**；
否则这 6 条永远到不了目标语义，改码映射也没用。

## 2026-11-03 复核（历史，计数已被上段取代）

- **用例 41 个**（新增 `37`~`41`：未注册指令 / 未闭合块 / 空文档 / 只有注释 / 契约数组），基线
  **AGREE 34 / DIVERGE 7**（2026-11-03 第二棒：`08`/`09`/`19` 一半各修好一处，32–9 → 34–7）。
  （旧记录 36 用例 / 17–16。）
- **`41_contract_array` 的意义**：Rust 侧 2026-11-03 才补上契约数组（此前把**所有**非内置的
  数组元素名都判成 `E-CONTRACT-012`，误杀合法的 `peers: [Endpoint]`）。补完 Rust / C / C++ / JS
  四端一致，**只剩 Lua 报 012** ⇒ 本用例把「契约数组」这个能力从「JS 独有」变成「Lua 独缺」。
- **新增用例一次抓到两个真缺陷**：
  1. **JS 空文档 / 只有注释直接抛 `TypeError`**（`toks[0].t` 在空 token 流上崩，且**不带错误码**），
     其余四端都返回空对象 ⇒ 已修（`js/sml.mjs` 的顶层标量判据加空守卫），`39`/`40` 现五端 AGREE。
  2. **C++ 把裸 `include` 静默当键**（台账 #4/#5）⇒ 2026-11-03 先改为**明确拒绝**
     （`E-FEATURE-001`），**同日补齐**真正的展开（行首裸形式，与另四端同判据）⇒
     `08`/`09` 现在五端 **AGREE**。判据用 `Token::line` 还原「行首指令」语义，
     `k: include "x.sml"`（带冒号）仍是普通字段。
- **已不再成立的两条旧结论**：`37` 证明「未注册指令 Rust 报错 / JS 静默」**早已收敛**
  （五端一律 `E-PARSE-005`）；`05`~`07` 的 Lua 嵌套数组现在也 **AGREE**。
- ⚠️ 剩下 7 条 DIVERGE 类：`10`/`11`（C++ 行级 `&frag`）、`19`（`1.0` 的浮点身份，**只剩 JS/Lua**）、
  `20`（大整数分端漂移）、`23`（`\uXXXX` C++ 位数）、`25`/`26`（引号内 `$env` 三档）、
  `30`（JS/Lua 缺 `__type`/`__name`）。逐条见下。
- 📌 **`19` 的剩余差异是结构性的，不要再当 bug 修**：C / C++ 有独立的 Float 标签（2026-11-03 起
  `1.0` 也写成 `1.0`，与 Rust 同口径），而 **JS / Lua 的数字模型里 `1` 与 `1.0` 是同一个值**，
  除非给值模型加标记（那是 `docs/swsml/spec/value-layout.md` / I-18 的量级），否则无从区分。

## 用法

```bat
python tests/conformance/run_conformance.py
python tests/conformance/run_conformance.py --case 05 --end lua
python tests/conformance/run_conformance.py --show 3
python tests/conformance/run_conformance.py --no-build      :: 不自动构建 smltools
```

- 缺工具链的端标 `SKIP` 并说明缺什么（**不会**悄悄当成通过）。
- 退出码：`0` = 无 DIVERGE / PARSE_FAIL；`1` = 有。当前 **60 例全 AGREE**（`19` 经
  `WAIVERS` 以 `*` 放行，不算 DIVERGE），故为 `0`。若差异复现，退出码回到 `1`，
  须逐条登记进本台账，不许静默忽略。
- 环境变量：`SMLTOOLS`（指定 Rust 侧可执行文件）、`SML_REPO`（覆盖仓库根）。
  用例 `24~26` 依赖 `SML_CONF_TOKEN=conf-token-1`，driver 自己会设，无需手工准备。

## 判据：怎么比（先看这段，否则会误读 AGREE）

每一端**只用本端的解析器**解析，再 dump 成本端的 SML 文本（这些能力本来就有）：
Rust `to_sml` ／ C `sml_dump` ／ C++ `to_sml` ／ JS `stringify` ／ Lua `Sml.dump`。

**归一化只有一份实现**：把该文本再喂回 `smltools`，得到 ① JSON 值树 ② 规范的 SML 文本。比较两层：

- **JSON 层** —— 结构与类型。键序由 Rust 侧统一，所以「C 保源序、Rust 排序」这类纯粹渲染差异不会误报。
- **token 层** —— 把规范文本切成 token，**数字按「整数 / 浮点 + 数值」归一**
  （`1` → int 1、`1.0` → float 1.0、`1e10` 与 `10000000000` → 同一个 float），字符串比解码后的内容。

两层都必要：

- 只比 JSON 会漏 —— `smltools --to json` 把 `1.0` 写成 `1`，「浮点身份」这条**点名要钉的**差异会被载体静默吃掉。
- 逐字节更不行 —— `1e10` / `1e+10` / `10000000000`、`3.14` / `3.1400000000000001` 是**同一个值**的
  不同写法（`docs/swsml/ref/capability-matrix.md` §3 #7/#8 已定性为渲染差异）。
  逐字节比对只对 C↔Rust 成立，那是 W4 `tools/check_dump_parity.py` 的职责，两者分工不同。

## 基线（2026-10-28 全量跑 —— ⚠️ **已过期**，新基线见文首 2026-11-03 复核）

工具链五端全可用（rust / c / cpp / js / lua）。用例 33 个：

| 端 | AGREE | DIVERGE | PARSE_FAIL | SKIP |
|---|---|---|---|---|
| rust（参考实现） | 32 | 0 | 1 | 0 |
| c | 28 | 4 | 1 | 0 |
| cpp | 24 | 5 | 4 | 0 |
| js | 26 | 5 | 2 | 0 |
| lua | 23 | 4 | 6 | 0 |

合计：**AGREE 17 / DIVERGE 16**（W24 修 C 单词修饰符前为 AGREE 15 / DIVERGE 18：
`c` 的 AGREE 25→28、PARSE_FAIL 4→1；`13/14` 整体转 AGREE、`16` 的 C 格转 A、`33` 仍 DIVERGE 属预期）。

口径三条（照这个读表，否则会读错）：

- `PARSE_FAIL` = 该端**没产出值树**（解析失败 `ERR`，或 dump 不能被 Rust 回读 `NC`），本来就没有树可比。
  它和 `DIVERGE` 都算「不一致」，都不许静默。
- **「两端都失败」不算一致**：判分先判「有没有产出值树」，再比分组。
  所以 rust 那 1 个 `PARSE_FAIL` 来自 `33_contract_modifier_alt` —— 参考实现自己也不认那套记号。
- **空用例是假绿**：0 字节的用例会让五端一起产出空树、一起 AGREE。
  driver 现在把 0 字节用例当**硬错误**拦下（`[!] 以下用例是 0 字节`），本目录也确实被并发写入清空过一次
  （`03` / `31`），已补回内容。

## 分歧清单（20 条，逐条登记，不许静默忽略）

| # | 用例 | 分歧 | 类别 | 备注 / 关联 |
|---|---|---|---|---|
| 20 | `41_contract_array` | **Lua 不支持契约数组**：`peers: [Endpoint]` 报 `E-CONTRACT-012`（数组元素类型名未知）；Rust / C / C++ / JS 四端一致通过 | **缺陷（Lua 侧）** | Rust 侧 2026-11-03 已补（此前同样报 012，属误杀）；Lua 的 `[T]` 分支只认内置类型，改法与 Rust 同族：非内置名回落成契约引用。⚠️ 2026-11-12 裁决：本批五端全做，纳入 `docs/swsml/plan/crossend-sync.md` P2 |

「类别」三档：**缺陷** = 实现与既定口径不符，应修；**已知取舍** = 仓库已有定论、不接受修改或用例本身在钉既有口径；
**待定性** = 还没查到根因，先不判。**本轮已无「待定性」条目**（#12 / #17 / #18 都已查到根因）。

| # | 用例 | 分歧 | 类别 | 备注 / 关联 |
|---|---|---|---|---|
| 1 | `05_nest_array` | Lua 解析失败 `E-PARSE-006`（键位置遇到 `[`） | **缺陷** | Lua 侧嵌套数组不支持。C 侧同类问题已由 W17 修（`c/sml.c` 的 `parse_array` 加 `[` 递归 + 深度守卫），Lua 未同步 |
| 2 | `06_nest_array_mixed` | 同上（键位置遇到 `{`） | **缺陷** | 同 #1 |
| 3 | `07_nest_array_deep` | Lua 解析失败 `E-PARSE-003`（未匹配的 `]`） | **缺陷** | 同 #1 |
| 4 | `08_include_basic` | C++ 把裸 `include "..."` 当键值，不展开 | **已改为明确拒绝（2026-11-03）** | 决策：先**拒绝**（`E-FEATURE-001`），不再静默错树；补齐（让 C++ 认裸 `include`，与另四端同形式）记进 IDEAS I-16 的正式版门槛。注：C++ 的 `@include "x"` 形式**本来就支持**（有 `expand_includes`），缺的只是裸形式识别 |
| 5 | `09_include_chain` | 同 #4（链式 include 的 `lib` / `chain` 全部缺失） | **已改为明确拒绝（2026-11-03）** | 同 #4 |
| 6 | `11_fragment_splice` | C++ 行级 `&frag` 未展开（多出 `&base` 键）；Lua 解析失败 `E-PARSE-001` | 已知取舍 + **缺陷** | C++ 那半是 TODO §五「W4-片段行级展开」（✋ 待裁决），**实测只剩 C++ 一格**（C 已实现，该行措辞需更新）；Lua 那半是新缺陷 |
| 7 | `13_contract_default` | ~~C 报 `E-CONTRACT-003`~~ **C 半 W24 已修**：C 现认 `optional`/`default`，该格转 A，用例整体 AGREE | **已修复（W24）** | 见下方「#7–#9 + #18 是同一件事」 |
| 8 | `14_contract_enum_range` | ~~C 报 `字段 default 必填但缺失`~~ **C 半 W24 已修**：转 A，用例整体 AGREE | **已修复（W24）** | 同 #7 |
| 9 | `16_contract_compose` | ~~C 半报必填缺失~~ **C 半 W24 已修**；~~JS 丢 `o.inner.tag`~~ **JS 半已修（2026-11-03 复核）**：`applyDefaults` 现在对 `sp.type === "contract"` 的字段递归调用自身，实测 JS 输出 `inner: { x: 1, tag: t }`。本用例现已 **AGREE** | **已修复** | 下方「#9 的 JS 半」一节保留作历史；`site/content/*/book/ch05-contract.md` 的「JS 不递归回填」提示已同步改为「五端一致」 |
| 10 | `19_num_one_dot_zero` | Rust 保 `1.0` 为 float，其余四端当 int | **载体限制（不修）** | JS 的 `Number` 与 LuaJIT 的 double 只有一种数字类型，`1.0` 与 `1` **不可区分**。要清零只能：① 五端都放弃浮点身份（会改 `canonical_bytes` 的 int/float tag，破坏 `.ambr` 字节兼容）② 给 conformance 的 JSON 加 float 标记（五端全改 dump）。两条都是「为一个用例改架构」，故登记为永久取舍。已在 `js/sml.mjs` 的 `coerceWord` 处标注。能力矩阵同条目见 `docs/swsml/ref/capability-matrix.md`。 |
| 11 | `20_num_bigint` | Lua 丢精度：`330106201503071234` → `...070000`，`i64::MAX` → `...8000000` | 已知取舍 | 能力矩阵已登记「大整数 >2^53 分裂；Lua 转 float 丢精度」；雷 6 #1。⚠️ 属**数据保真**级，但 LuaJIT 值模型只有 double，改不了。**JS 那格的 AGREE 是载体盲区**，见 §载体盲区 B-01 |
| 12 | `22_escape_basic` | C++ 的 dump 不能被 Rust 回读 | **已修复（fix/needs-quote-escaping）** | 根因：C++ 的 dump 只对「含空格」加引号（`v->s.find(' ')`），**含换行/制表/回车的串原样写出**，`b` 被读成新键 ⇒ `E-PARSE-006`。本任务（fix/needs-quote-escaping）在 `cpp/sml.cpp` 新增 `dump_needs_quote`（空白/`#{}`/`"`/`\` 均判为需引号，**换行一并纳入**）+ `dump_escape_str`（转义串内 `"`/`\`），`dump_value`/`dump_inline` 的 Str 分支改用之。现状：该用例五端全 AGREE |
| 13 | `23_escape_unicode` | ~~JS 的 `\uXXXX` 多出数字~~ **JS 半已修（2026-10-30，`!16`）**：`i += 4` → `i += 5`，2026-11-03 复核源码确认（行号 131→133）。~~C++ 只认 `\u{...}`~~ **C++ 半已修（2026-11-07）**：非 brace 形式改为**恰好取四位**（原为贪婪扫描，`\u0041b` 把 `b` 算成第 5 位） | **已修复（双端）** | 用例现为 AGREE |
| 14 | `25_env_quoted_exact` | ~~C 在引号内不替换 `$env`（得到空串）~~ **已修复（2026-11-07）**：C 的引号串在**整串恰为** `$env.NAME` 时按环境变量替换（三档口径第 2 档；内嵌形式仍保持字面，见 #15） | **已修复** | 用例现为 AGREE |
| 15 | `26_env_quoted_embed` | 只有 Rust 做真插值，其余四端原样保留 `$env.SML_CONF_TOKEN` | 已知取舍 | 同 #14（三档口径的中段）。三档要不要收敛、收敛到哪一档，属 ✋ |
| 16 | `30_typed_block_meta` | ~~JS / Lua 缺 `__type` / `__name` 元数据~~ **JS 半已修（2026-11-03 复核）**：实测 JS 输出带 `__type: "User"` / `__name: "u1"` | 已知取舍（Lua）／ **已修复（JS）** | Lua 已登记（能力矩阵 三·十「Lua 连元数据都丢」）；JS 那半此前**未登记**，现已闭合 |
| 17 | `32_escape_quote` | 除 Rust 外四端 dump 都无法被回读（`E-LEX-001` 字符串未闭合） | **已修复（fix/needs-quote-escaping）** | 根因：四端的 `needs_quote` / `quoteIfNeeded` 只判空白与 `:#{}`，**不判 `"` 与 `\`** ⇒ `quote"in` 原样写出、非法 SML。本任务（fix/needs-quote-escaping）四端同修：`c/sml.c` `needs_quote`、`cpp/sml.cpp` `dump_needs_quote`、`js/sml.mjs` `quoteIfNeeded`（正则加 `"\\`）、`lua/lib/sml.soup` `sml_needs_quote` 均纳入 `"`/`\`；**转义两端也一并补**：C 与 Lua 此前加引号却漏转义串内 `"`/`\`（已补 `escape`/`sml_escape_str`），JS 原已有转义。现状：该用例五端全 AGREE |
| 19 | `35_contract_modifier_question_only` | ~~Rust / Lua 对**粘连式** `x: str?` 仍报 `E-CONTRACT-003`（把 `str?` 当类型名吞掉）~~ **已修复（2026-10-30）**：五端一律 `E-PARSE-006` | **已修复** | 先修 C++ 与 JS 两半（`fix/legacy-modifier-reject`：`cpp/sml.cpp` 新增 `tokenize_field`，在空白之外额外把 `?` / `=` 切成独立 token、引号串当原子；`js/sml.mjs` 词法把 `=` 列入分隔符 —— 此前 `=` 并入 word ⇒ 拒绝分支是死代码）。再按「Rust 先行、五端统一同步」补齐 Rust（`592a0a0`）与 Lua（`b23a81a`）：**两端都不在词法层切开 `?`**（它是 `@pattern` 的量词，切开会拆坏 `a?` 这类合法模式），改在契约字段的**类型位置**定点拦截（含数组元素类型位置）。⚠️ 用例本身的价值：撕开 `33` 的「用例掩盖」—— `33` 同时写了 `country: str = CN`，Rust/Lua 先撞上 `=` 就已报 `E-PARSE-006`，根本没走到 `str?`，于是五端 AGREE 是**假**的；本例只含 `?` 一种形式，专测这一格。修完 `35` 转 AGREE（AGREE 26/10 → **27/9**） |
| 18 | `33_contract_modifier_legacy_rejected` | ~~只有 C 接受 `?` / `=` 记号~~ **已废弃（2026-10-30）**：原 C 与 JS 支持符号式，现五端统一按 `E-PARSE-006` 拒绝 | **已修复** | 裁决：废弃符号形式、统一到单词式 `optional` / `default`。C 删 T_QMARK/T_EQ 分支；JS 删 `?` 分支；C++/JS 对 `?`/`=` 的报错从 `E-CONTRACT-003` 对齐到 `E-PARSE-006`（C++ 还修了「`parse_field` 失败被 `st.err` 吞掉」——现在失败即中断解析）。用例已改名并改判为 `expect-error E-PARSE-006`，五端全 AGREE |

### #7–#9 + #18 是同一件事：契约修饰符有**两套不兼容的记号**

| 修饰符 | Rust | C++ | JS | Lua | **C** |
|---|---|---|---|---|---|
| 可选 | 单词 `optional` | 同 | 同 | 同 | **`?` / `optional`**（W24 起 `optional` 也认） |
| 默认值 | 单词 `default <v>` | 同 | 同 | 同 | **`= <v>` / `default <v>`**（W24 起 `default <v>` 也认） |
| 区间 | `min` / `max` | 同 | 同 | 同 | 同 ✅ |
| 放宽 | `loose` | 同 | 同 | 同 | 同 ✅ |

- **实跑证据（修复前）**：`zip: str optional` 在 C 里被读成「字段 `zip`」+「字段 `optional`」⇒
  `E-CONTRACT-003 字段 'optional' 必填但缺失`；`port: int default 5432` 同理。
  反方向：`country: str = CN` 在 Rust 里 ⇒ `E-PARSE-006 契约字段 '=' 后须有冒号`。
- **根因（修复前）**：`c/sml.c` 的 `parse_contract_body` 只认 `?`（`T_QMARK`）/ `=`（`T_EQ`）/ `min` / `max` / `loose`；
  `optional` / `default` 这两个单词那里**没有分支**（全文零命中）。
  而 README / `showcase_contract.sml`、教科书里的契约示例写的都是**单词形式** ⇒
  **照文档写的契约在 C 上必然失败**。
- **W24 修复（C 半）**：`c/sml.c` 的 `parse_contract_body` 已补 `optional`（置 `required=0`）/
  `default <v>`（复用 `coerce_word`/`sml_new_str` 回填，与 `=` 同路径）两个分支。纯增量：
  C 原不认这两个词，新增分支不让任何原本成功解析的文档变失败；`?`/`=` 符号形式**保留未动**。
  修复后 `13/14` 整体 AGREE、`16` 的 C 格转 A（余 JS 半仍 DIVERGE，见 #9 的 JS 半）。
- ⚠️ 别和 IDEAS I-8 混起来：I-8 说的是**数据行**的 TOML 风格 `x = 1`（`=` 还不是 token，需要 opt-in）。
  这里是**契约体内**的 `=`，C 有独立的 `T_EQ` token —— 两件事。
- **✅ 已裁决并落地（2026-10-30）**：废弃符号形式，统一到单词式 `optional` / `default`。
  W24 先补了 C 的单词形式（零风险的一半）；随后本棒废弃了符号形式：
  C 删 `?`/`=`、JS 删 `?`，C++/JS 报错码对齐到 `E-PARSE-006`，`33` 转 AGREE。
  ⚠️ 这是**破坏性变更**（下游若用 `?` / `=` 写过契约会报错）；迁移：`x: str?` → `x: str optional`、
  `p: int = v` → `p: int default v`。

### #9 的 JS 半：组合契约的**子契约默认值不回填**

- 期望 `o.inner = { x: 1, tag: t }`（`tag` 由子契约 `default t` 回填），JS 只给 `{ x: 1 }`。
- 根因方向：`js/sml.mjs` 的 `applyDefaults` 只在**当前层**按契约表补字段，
  字段类型是另一个契约（组合）时没有递归下去。父契约自己的字段没问题。
- 能力矩阵只说「契约五端都实现」，没细分「组合 + 默认值回填」的交叉 ⇒ 未登记。

## 载体的已知盲区（**重要**：这几格 AGREE 不能当成「已对齐」）

本套件用**文本载体**（各端 dump → Rust 归一化）还原值树，有两处表达不了：

### B-01 「数字样子的字符串」回读会变成数字

- **格子**：`20_num_bigint` 的 **JS**
- **实情**：JS 解析 `id: 330106201503071234` 得到的是**字符串**（`typeof === "string"`），
  但 `stringify` **不加引号** ⇒ 归一化回读成 int ⇒ 与 Rust 的 int 一模一样 ⇒ 判 **AGREE**。
- **结论**：AGREE ≠ 对齐。真相同能力矩阵 §1.3（JS 升为字符串）；
  同时它暴露了 JS dump 的另一个缺陷：**数字形状的字符串写成裸词 ⇒ 类型信息丢失**（与 #17 同族）。
- **现状（2026-11-14）**：四端 dump 的引号判据已照 Rust `text_rules` 重写，数字样字符串一律带引号
  ⇒ 这个盲区不再存在，`20_num_bigint` 如实判 DIVERGE，再按 `WAIVERS` 放行（理由写在表里）。
- **直接取证**（不经套件）：
  ```
  node -e "import('./js/sml.mjs').then(m=>{const v=m.parse('id: 330106201503071234\n');console.log(typeof v.id, m.stringify(v));})"
  ```
- **根治方向**：让每端交出「带类型标注」的值树（而不是 SML 文本）。
  那要 C / C++ / Lua 各写一个 JSON 发射器，会引入另一批写法差异 ⇒ 本轮刻意不做，记在这里。
- **范围（2026-11-14 实测）**：这条不是 JS 独有 —— Lua 同样把 (2^53, i64] 的整数回退成**字符串**，
  两端 dump 都写裸数字，于是「文本载体 + Rust 回读」的判据对两端一起失效。
  取证与逐端对照见 `docs/swsml/ref/silent-divergences.md` §4 / S-04。

### B-02 `\0`（NUL）这一格无法承载

- `s_nul: "nul\0end"` 解码出真正的 0x00 字节。实测：
  - **Rust** 的 `to_sml` 把 NUL **原样写出**（不转义成 `\0`）⇒ 写进文件后自己读不回来；
  - **C** 的 `sml_dump` 走 C 字符串 ⇒ 在 NUL 处**截断**。
- ⇒ 该格**未覆盖**，已从 `22_escape_basic.sml` 移出并在用例注释里写明原因。
- 顺带结论（该单独修，不属「两端不一致」）：**Rust 的 dump 不转义 NUL**、**C 的 dump 在 NUL 处截断**。
- **四端已对齐（2026-11-14）**：C++ / JS / Lua 的 dump 把 NUL 写成 `\0` 转义；C 侧补上
  `sml_value.slen` 与 `token.len`，引号串按**字节长度**入队、存值、序列化，`"a\0b"` 现在
  五端都输出 `"a\0b"`。B-02 的「该格无法承载」已解除，建议把 NUL 往返补成正式用例。
- ✅ **Rust 半已修（2026-11-03）**：问题比记录里更宽 —— `quote_if_needed` 只转义 `\` 与 `"`，
  于是 `\n` / `\t` / `\0` **全部**以真实字节落进引号串（`"u` + 0x00 + `v"`）。
  现按词法转义集输出 `\n` / `\t` / `\r` / `\0`，其余控制字符走 `\u00XX`；
  回归用例 `rust/tests/dump_escapes.rs`（三条：不出现真实控制字节 / 往返一致 / C0 走 `\u00XX`）。
  **C 半未动**（`sml_dump` 仍走 C 字符串，在 NUL 处截断）。

## 顺带发现（不是两端分歧，但该记账）

- **F-01 README 的顶层数组示例本身解析不过。**
  `README.md` 那段 `[ { ts: 2026-08-30T10:00:00Z to: a@b.c status: ok } … ]` 里，
  裸写的 `2026-08-30T10:00:00Z` **含 `:`** ⇒ 五端一律 `E-PARSE-006`（实测）。
  文档要么给时间戳加引号，要么换值。（`02_top_array_object.sml` 因此刻意不用时间戳。）
  **✅ 已失效（2026-11-21 复核）**：`README.md:85` 与 `README.en.md:90` 的时间戳都已加引号。
  把 `README.md` 第 84–87 行原样存成 `.sml` 跑
  `cargo run -q -p smltools -- -i <f>.sml --to json` ⇒ rc=0，
  得到 `[{"status":"ok","to":"a@b.c","ts":"2026-08-30T10:00:00Z"}, …]`。
  条目保留：它是 `02` 刻意不用裸时间戳的原因。
- **F-02 能力矩阵 §1.1「`top-level-array` 只有 Rust + C」已过时。**
  `02` / `03` 五端**全部 AGREE**（C++ / JS / Lua 现在都支持顶层数组）。
- **F-03 同矩阵 三·十「`fragment` 的 `&base` 展开：C 不展开」已过时。**
  `11_fragment_splice` 里 **C 与 Rust 同组**，只剩 C++。
- **F-04 矩阵缺一格**：Lua 的嵌套数组缺陷（#1–#3）在能力矩阵里没有对应行。
- **F-05 `31_dup_key` 五端一致**（同名键提升为 `k: [1, 2]`）——
  TODO P2「同名键冲突（Rust 提升为数组）」这条待核实项，就「提升」行为本身**已一致**；
  各端**是否给告警**不在本套件判据内，仍待单独核对。
- **F-06 T9 收紧：顶层值型标量后跟容器，五端统一报 `E-PARSE-008`（`34_top_scalar_then_block`，AGREE）。**
  改判据前 `42\na { b: 1 }` 在五端**静默成功**（`42` 被重解释成块类型名，凭空造键 `"42"`，
  重新序列化 ≠ 原文）——那是「全员一致的静默错」，本套件抓不到，由单端错误码回归钉住。
  现判据（五端逐字同，Rust 唯一事实来源）：首个顶层结构是**值型标量**（数字/引号串/bool/null）
  且其后紧跟块/数组/键值 ⇒ 报；裸词标识符作块类型名/块名**不算**值型
  （`server web { }` 合法，见 `30_typed_block_meta`），`hello world`、`@version v1`+`42`、
  `42 { a: 1 }` 均不报。用例登记在 `errors/codes.sml` 的 E-PARSE-008 注记。
- **F-07（2026-11-21，✅ 已于同日收敛）Rust 端内部判据不一致：`'` 在 `compute_string_spans` 里是字符串起点，在词法器里不是。**
  > **收敛方式**：实现 `lex.quotes` 时按「两趟必须同判据」的硬要求抽出了唯一的
  > `scan_string_at`，`tokenize_spans_with` 与 `compute_string_spans_with` 都调它
  > （并让注释先于引号处理）。下面的原始记录保留作历史与最小复现。
  这是**同一端两条判据打架**，不是五端分歧 —— 其余四端的值树与 Rust 相同（`it's` 都是普通裸词），
  所以**不进 conformance 套件**，套件也永远不会把它判成 DIVERGE。
  - 最小复现（单个文件，放 `%TEMP%`）：
    ```
    a: it's
    @feature disable env
    ```
    `cargo run -q -p smltools -- -i f.sml --to json` ⇒ rc=1，
    `E-PARSE-005`：`不是合法指令且缺少片段体：@feature 缺少片段体 { ... } … 若是指令请检查拼写`
    （指被吞掉的那一行，**不是**撇号那一行）。
  - 对照：`@feature disable env` + `a: $env.X`（无撇号）⇒ `E-FEATURE-002`，
    证明该指令**本该**被剥离并生效。另 `a: it's` + `b: don't` + 同一指令行 ⇒ rc=0，两值都在
    （第二个撇号提前闭合区间）⇒ 症状取决于撇号个数的奇偶。
  - 机制：剥行首指令前用 `compute_string_spans`（`rust/sml-lex/src/lib.rs:566`）判断该行是否在字符串内，
    它对 `'` 与 `"` **一视同仁**（`lib.rs:572`）；而词法器只认 `"`（`lib.rs:302`）。
    落单撇号 ⇒ 字符串区延伸到下一个 `'` 或 EOF ⇒ 中间的 `@feature` / `@version` 行不剥离
    （调用点 `rust/sml-parse/src/scan.rs:314`、`:611`）。
  - ~~裁决（2026-11-21，用户）：**只记账，不改行为**~~ ⇒ **已被同日第二裁决取代**
    （实现 `lex.quotes` 时要求「两趟判据必须一致」，故抽出了唯一的 `scan_string_at`）。
    当时的顾虑①（值里有撇号就该加引号）作为**写法建议**保留；顾虑②（`compute_string_spans`
    还被 include 展开与块注释判定复用）已由「三处都调同一个函数」正面解决。
  - 已写进规范：`docs/swsml/spec/value-layout.md` 附录 A.5（修复前后的对照表）与 A.6（引号族）。

## 后续动作（按建议顺序）

1. **修 #1–#3**（Lua 嵌套数组）：与 W17 的 C 修复同族，可照抄做法（加 `[` 递归分支 + 与块共用深度闸）。
2. **定契约修饰符的规范**（#7–#9 + #18）：先裁决记号，再改一侧 + 同步全部文档。这是 ✋ 级。
3. ~~**修 #12 / #17**（dump 的引号策略）~~ **已修（fix/needs-quote-escaping）**：判据是「自己 dump 出来的东西必须能自己读回去」，
   四端已让 `needs_quote` / `quoteIfNeeded` 把 `"`、`\` 与换行也算作「需要引号」，并补上串内 `"`/`\` 转义。
4. **修 #13 的 JS 半**（`i += 4` → `i += 5`）。
5. **修 #9 的 JS 半**（组合契约递归回填默认值）。
6. #4/#5/#6 的 C++ 半属 ✋ 待裁决（雷 6 / W4-片段行级展开），不在自动化范围。
7. #10/#11/#14/#15/#16（Lua 半）是**已知取舍**，建议保持现状，只在规范文档里写清
   「这几格跨端不一致是有意的」。
8. **B-01 的载体盲区**：等有 JSON 直发通道后再补判据；在那之前别忘了这几格 AGREE 的含义。

## 待清理的临时探针（本轮**刻意不删**）

理由：套件刚立起来，这些探针还是唯一的对照物；**等套件稳定（全 AGREE + 台账收敛）后单独一棒清理**，
否则中途删了就没有对照物。清单（均被 `.gitignore` 的 `**/_*` 覆盖、未跟踪）：

- 仓库根：`_probe_js.mjs`、`_probe_js_cover.mjs`、`_test_gov_demo.mjs`、`_audit_gov.mjs`、
  `_probe2.sml`、`_probe3.sml`、`_for_probe.sml`、`_probe_for.sml`、`_rust_test.bat`、`_scratch/`
- `c/`：`_audit_c_probe.c`、`_audit_num.c`、`_audit_rs_bridge.c`、`_minload.c`、`_probe_c.c`(+`.exe`)、
  `_w10_probe{1..4}.c`、`_w4_dump.c`(+`.exe`)、`_w16_dump.c`、`_w16_head_sml.c`、`_w16_one.c`、
  `_w16_probe.c`、`_w16_scan.c`、`_w16_sml_before.c`
- `cpp/`：`_mine_probe.cpp`、`_probe_cpp.cpp`(+`.exe`)、`_smlcpp_before.cpp`、`_w10_cycle_probe.cpp`、
  `_w10_errno_probe.cpp`、`_w10_head_sml.cpp`、`_w10_include_probe.cpp`、`_w10_inc_chain.cpp`、
  `_w10_min_probe.cpp`、`_w10_probe.cpp`、`_w16_probe.cpp`、`_w16_scan.cpp`
- `js/`：`_probe_against_head.mjs`、`_probe_contract_types.mjs`、`_probe_inc_line.mjs`、`_probe_regex_inc.mjs`、
  `_test_*.mjs`、`_typed_check*.mjs`、`_w16_*.mjs`、`_head_sml.mjs`
- `lua/`：`_probe_lua.lua`、`_w16_probe.lua`、`_w16_scan.lua`、`_w16_uchk.lua`、`_sml_before.soup`
- 其它运维脚本（未必该删，逐个判）：`_build_wasm.py`、`_sync_wasm.py`、`_sync_playground.py`、
  `_du.py`、`_dump_ascii.py`

- ⚠️ TODO §三 提到的 `_verify_showcase.*` 现在**已经不在仓库里**（实测未找到），无需处理。
- 删之前先确认它们**不再被任何脚本引用**（`grep -r`），且对应能力已被本套件覆盖
  （`_probe_contract_types.mjs` 的 19 个用例里，契约/类型相关的格子已被 `13~16` / `33` 覆盖）。

## 新增用例的约定

1. 放进 `tests/conformance/cases/`，文件名 `<两位序号>_<语义>.sml`。
2. 文件头用 `#` 注释写清「这个用例钉的是什么」；若是已知分歧，指向本台账的编号。
3. 负向用例（必须以某个码失败）在头部加一行：`# conformance: expect-error E-PARSE-008`。
   若该能力**只有部分端实现**，再加一行 `# conformance: skip-endpoints c, cpp, js, lua`
   （见文首 2026-11-21 一节；端名写错会当场退出 1）。**不许**用它掩盖「两端都实现了但结果不同」。
4. 辅助文件放 `cases/inc/`（driver 只扫 `cases/` **顶层**，子目录不会被当成用例）。
5. **不许留 0 字节用例**（会让五端一起 AGREE，属假绿）；driver 会直接拦下。
6. 跑出来是 DIVERGE ⇒ **先判真假**：是「某端实现不同」还是「用例写错了 / 载体承载不了」？
   前者登记进本台账；后者改用例并在注释里写明原因。
