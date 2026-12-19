# SML — VSCode 扩展

为 [SML](../../README.md)（SNOWARE Markup Language）提供编辑支持。

## 功能

| 功能 | 说明 |
|---|---|
| **语法高亮** | 键、字符串、数字、布尔/null、注释、指令、片段、契约关键字、类型、修饰符 |
| **错误提示** | 实时解析并定位错误到精确行列（红色波浪线 + 问题面板），**含契约语义错误** |
| **补全** | 指令、契约关键字、类型、修饰符、字面量、契约名、片段名、本文档键名 |
| **悬浮说明** | ① 悬停 `@contract` / `@is` / `loose` / `include` 等关键字看解释；② **悬停契约名看「填入默认值后的结构」**（来自解析结果，不是抄一遍声明） |
| **跳转到定义** | `@is Server` → `@contract Server`；`&base` → `@base { }`（F12 / Ctrl+点击 / 右键「转到定义」，三者同一套 provider） |
| **悬浮（块名）** | 光标停在块名上（`primary {`，或**块级类型标注** `Server primary {`）：显示**路径**（`database.primary`）、它应用的契约、以及**契约填充后的实际结构**；没有契约的块也给结构。块级类型标注写法需 `@feature enable typed-block`（**五端都已实现**，`__type` / `__name` 元数据逐格相同；跨实现共享的文件建议统一用一种写法） |
| **悬浮（字段）** | 停在契约声明里的字段名上（`port: int default 5432 min 1 max 65535`），**或**停在数据区里属于某契约的键上 → 给类型 / 枚举 / 默认值 / 区间 / 必填可选 + **行尾 `#` 说明** + 当前值（并指出这个值是显式写的还是契约填的默认值） |
| **跳转到定义** | `@is Server` → `@contract Server`；`&base` → `@base { }`；`契约名 块名 {` → `@contract 契约名`；**数据区的键 → 契约里的字段声明**（F12 / Ctrl+点击） |
| **include / import 导航** | 光标停在 `include "conf.d/db.sml"` / `import "a.sml"` 的**路径**上：**F12 跳到被包含文件**；**悬停**显示解析到的路径（✓ 找到 / ✗ 未找到）+ 该文件的**顶层键**；在路径位置**补全**会列出工作区里的 `.sml`（按**相对当前文档**的写法插入）。相对路径按 `include` 的语义（相对被包含文件所在目录）解析 —— 与解析器同一条规则。**命名空间**（`as db`）：停在**别名**上，悬停给「该命名空间里**实际有哪些键**」（真跑一遍解析，不是抄一遍被包含文件的顶层键），F12 跳到被包含文件；停在 `db.host` 这类**引用**上，悬停告诉你它来自哪个文件的**什么定义**（片段 / 契约 / 键），F12 直接跳过去 |
| **特殊颜色** | 选中一个词 → 右键「应用特殊颜色」：选颜色后写进工作区的 **`HL-cfg.sml`**（随仓库走、可直接手写编辑）。默认**只对语法单元生效**（契约 / 片段 / 类型 / 键 / 指令）—— 这样不会把注释、字符串里的同名文字一起染掉；要整篇同词都染，可选「按普通词着色」（`unit: text`）。**也认命名空间前缀**：`@is ui.base.Service`、`ui.base.net.region:`、`&ui.base.base` 这些**引用处**照样着色（此前只在被包含文件里的定义处有颜色） |
| **特别高亮** | 选中一个词 → 右键「特别高亮选中词（当前工作区）」：把该词在**整个工作区**里点亮（状态栏显示 N 处 / M 文件；点状态栏或对同一个词再触发一次即清除） |
| **自检** | 悬浮 / 跳转 / 高亮「没反应」时，右键「SML: 自检」：把扩展版本、**包内解析器指纹**、命令注册、语言模式、文档校验结果、光标下的词能不能跳转 —— 逐条写进「输出 → SML」 |
| **格式化** | 按 SML 规范重排（解析 → 序列化），解析失败时不改动文件 |
| **最新标准** | Edition 版本集（`50 "camelia" dev` / 代号 / `v1`–`v4`）、20 个特性（含带域 `type.featag` / `lex.ident` / `type.weak`）、featag（`!name` / `name[值]` / `-> 落点` / `from-featag`）、weak\* 三兄弟与 `.smlex` profile：高亮、补全、悬停、profile 发现与 `hints` 词表。边界见下节 |
| **SMLite（`.smlite`）** | 独立纯数据语言模式：专属语法高亮、诊断与基础补全；不共用 SML 的契约 / 指令 / 文档特性。详见下节 |
| **SMLite 方块树视图（blockly）** | 只读树形方块视图，仅对 `.smlite` 开放：逐层下钻、两种横向模式、视图 fork、编辑器缓存级持久化、双击跳转源码、SVG / PNG 导出。详见下节 |

## SMLite（`.smlite`）支持

`.smlite` 是**独立于 SML 的语言模式**（`languageId = smlite`），对应 Rust 的
`smlite` crate（纯数据子集）。它不复用 `js/sml.mjs`，也不复用 SML 的 provider /
诊断集合 / 命令；两套语言在同一扩展里互不干扰。

- **支持**：隐式顶层对象（`key: value`、顶层 `key { ... }`）、显式 `{ }`、数组、
  裸词、引号串（`\\ " \n \t \r \0 \uXXXX`）、`#` 行注释、可选逗号；
  `true` / `false` / `null`、i64 整数（精确取值）、浮点数；深度上限 128。
- **编辑器能力**：独立 TextMate 语法（注释 / 字符串 / 数字 / 关键字 / 键 / 裸词 / 标点）、
  独立诊断集合（`smlite.diagnostics.enabled`，默认开启）、基础补全
  （`true` / `false` / `null` + 本文档出现过的键 + `key:` / `{ }` / `[ ]` 简单片段）。
- **与 SML 的差异**：没有 `@` 指令、契约、片段、`include`、featag、weak、`.smlex` 文档特性；
  重复键是**后者覆盖前者并保留首次位置**（SML 会提升为数组）；显式 `{ }` 内必须写 `key: value`，
  只有顶层隐式对象允许 `key { ... }` 无冒号。
- **已知限制**：不提供悬浮说明、跳转、格式化、特殊颜色或自检；诊断只报第一条错误，
  消息为稳定 `kind` + 字节位置；报错行列按 UTF-8 字节偏移换算成 VS Code 的 UTF-16 列，
  中文 / emoji 文档与 Rust 的 `ParseError::pos` 口径一致。
- **对拍**：`rust/smlite/tests/fixtures/smlite-cases.json`（41 例）由 Rust 集成测试与
  `scripts/_verify_smlite.mjs` 共同读取，逐例比对值、错误 `kind`、字节位置与行列。

## SMLite 方块树视图（blockly）

只读的树形方块视图，仅对 `.smlite` 开放。右键「SMLite: 打开方块树视图」（`editorLangId == smlite`）或命令面板同名命令打开；在非 smlite 文档上调用只给提示，不创建 panel。

- **文档绑定**：打开时绑定当前 `.smlite` 文档，切换活动编辑器**不会**自动换文档；同一文档重复执行命令是 reveal 已有 panel，不同文档各开各的 panel。
- **布局与交互**：第 0 列是根对象的直接子项，第 n 列只显示第 n-1 列选中节点的直接子节点；列宽 `180 × 0.8^n` px、间距 10px，列内方块高度均分填满。单击选中：本列高亮、同列其余变暗（只改状态，不移除节点），更深层清空；双击跳到源码对应位置（对象键跳键起点，数组元素 / 根跳值起点）。无子节点的项不产生新列。
- **两种模式**：`LrScroll`（默认）固定尺寸、超出部分横向滚动；`FullScreen` 整树等比缩放到刚好装进 panel 宽度（`k = panelWidth / 内容总宽`，基础布局高度取 `panelHeight / k` 再施加 `scale(k)`），**不设最小宽度兜底**。
- **视图 fork**：从当前视图状态复制一个新 tab，新视图独立继续下钻，原视图不变。
- **持久化**：会话内由 Webview 的 `getState` / `setState` 保存每个视图状态；跨 VS Code 重启由 `registerWebviewPanelSerializer` + `onWebviewPanel:smlite.blockly` 重建。**panel 关闭后状态丢弃**；不做对话式检查点 / 历史。
- **导出**：工具栏「导出 SVG」「导出 PNG」只导出当前活动 tab 的树，固定 **2×**、不询问。SVG 只含 `<defs>` 与树 `<g>`，用内联样式 + 系统字体回退，保留 `data-path` / `data-depth`，不含工具栏、tab、状态栏；PNG 经 canvas 生成，受 8192px 上限保护。无树时两个按钮禁用。
- **覆盖范围**：仅 smlite 纯数据树。根标量为单个根方块（`path=[]`，无子列）；空对象 / 空数组不画方块。解析失败清空树并显示 `kind` + 字节偏移，文档恢复合法后自动重渲染。

已知限制：只读；仅 smlite；深层列可能极窄且无最小宽度兜底；PNG 受 8192px 上限；解析失败清空树；serializer 恢复时若文档已删，只在视图内报错；无对话式检查点 / 历史。

## 最新标准的适配边界

扩展**只提供编辑期提示**，不替解析器做决定：

| 写法 | 编辑器侧 | 解析器侧 |
|---|---|---|
| `@version 50 "camelia" dev` / `"camelia"` / `v1`–`v4` | 高亮 + 补全 + 悬停（Dev 项带警告） | `v1`–`v4` 可直接写；`50 "camelia"` 仍是 Dev 且**功能集尚未启用**，五端写入即报 `E-FEATURE-004` |
| `@feature enable type.featag` / `lex.ident` / `type.weak` 及 17 个平铺老名 | 全量补全，与 `rust/sml-feature/src/lib.rs::FEATURES` 逐项同序核对 | 20 位特性表；新增位一律 opt-in |
| `@weakbind` / `@weakdata` / `@weakdoc` | 高亮 + 补全 + 悬停 + 排除出片段名 | 五端；需 `@feature enable type.weak` |
| `@requires` | 高亮 + 补全 + 悬停 | 五端同码同义：所列特性未开 ⇒ `E-CONTRACT-018`，已开则契约照常生效 |
| featag `!name` / `name[值]` / `-> 落点` / `from-featag` / `__featags` | 高亮 + 声明名补全 + 修饰符 | 五端（S2–S8：区 / 声明 / 使用处校验 / 落点 / `from-featag` / `!any`）；需 `type.featag` |
| `.smlex` profile（`.smlex/profiles/*.smlex`） | 文件关联 + 顶层字段补全 + 三命名空间发现 + `hints` 候选 + `@weakdoc` 悬停 | 工具侧 `--lint` / `--resolve-profiles`；库不参与 |

**5.0 别写进正式文档**：规范里 `@version 50 "camelia" dev` 是合法的开发期写法，但 5.0 的功能集
尚未启用，五端都报 `E-FEATURE-004`「版本集仍在开发中，本实现尚未启用」。
补全保留 `50` / `"camelia"` 只为登记语法，候选项与悬停都写明会报错，`@version` 默认片段只给 `v1`–`v4`。

**不自动挂 profile**：`applies_to` 命中只作提示，`hints` 只对显式写了 `@weakdoc` 的文档生效
（`docs/swsml/spec/smlex.md` §3.1）；`checks` / `emit` 归工具侧，扩展不解释。

**语法面五端已对齐**：featag（S2–S8）、weak\* 三兄弟、`typed-block` / `block-name`、`@when` / `@for`、
多契约叠加、数组位置的裸块都在五端落地，逐条实测见 `docs/swsml/ref/grammar-divergences.md`。
唯一不能照抄的写法是 `@type` 里的 `正则:` 逃生舱 —— 只有 Rust 带那台受限正则解析器，
四端对它**响亮拒绝**（`E-CONTRACT-013`），不会静默放行。

## 颜色标记能干什么（写 DSL / 做分析时）

「特殊颜色」不是"换个颜色好看"，它是**把语法角色变成可见的视觉约定**。`HL-cfg.sml` 的每组
可以限定 `unit`，于是着色按**语法位置**判，而不是按字面匹配：

```sml
契约色 { words: [ Service Endpoint ]  color: "#4ec9b0"  unit: contract }
片段色 { words: [ net timeout_policy ] color: "#c586c0"  unit: fragment }
键名色 { words: [ host port ratio ]   color: "#9cdcfe"  unit: key }
密级词 { words: [ 公开 内部 秘密 机密 绝密 ] color: "#ff9f43" bold: true }  # 不限 unit ⇒ 按普通词
```

为什么这比「关键词高亮」有用：TextMate 语法只能按**词法**分色 —— `Service` 在
`@contract Service {` 和 `value: Service` 里长得一模一样；`unit` 是按**语法单元**判的，所以

- 写 **DSL**（拿 SML 当自己的规则 / 配置语言）时，一眼分清**定义**（`@contract` / `@frag`）、
  **引用**（`@is X` / `&x`）与**数据**（`键: 值`）：读一份别人的方言文件不必先跑一遍解析；
- 做**分析 / 评审**时，把"要盯的词"配色就等于生成检查视图：给契约字段名上色 ⇒ 扫一眼就知道
  哪块数据受哪份契约约束；给片段名上色 ⇒ 依赖从哪来一目了然；给密级 / 风险词上色 ⇒
  与「特别高亮」交叉核对（一个静态、一个临时跟词走）；
- **命名空间也认**：`@is ui.base.Service`、`ui.base.net.region:`、`&ui.base.base` 这些经
  `as ns` 引入的**引用处**同样着色 —— 否则"分色"在文档一模块化之后就整片失效。

`HL-cfg.sml` 就在工作区里、可以入库 ⇒ **视觉约定跟着仓库走**，同事与 CI 看到同一套颜色
（扩展只负责把它读出来）。

## 安装（从源码）

扩展未上架市场（**上架暂缓**，见 [TODO.md](../../TODO.md) §六），需本地打包安装。
用 **npx** 调用 `vsce`，无需全局安装：

```bash
cd editors/vscode

npm run package          # 同步解析器 + 打包（推荐，等价于下面两步）
# 或手动：
#   python scripts/sync-parser.py
#   npx --yes @vscode/vsce package

code --install-extension sml-lang-0.4.3.vsix
```

一条命令打包并安装（覆盖旧版）：

```bash
npm run install-local
```

或手动安装：VSCode → `扩展` → `...` → `从 VSIX 安装`，选择生成的 `.vsix`。

> **这个 `.vsix` 只有 VS Code 能用**：VSIX 是 VS Code 专用的打包格式，**Zed 装不了它** ——
> Zed 用 `extension.toml` + Tree-sitter grammar，是另一套技术栈（`editors/zed/`）。
> Zed 用户请看 [Zed 扩展说明](../zed/README.md)。

> **为什么必须 `npm run package` 而不是直接 `vsce package`**：
> 打包前需运行 `scripts/sync-parser.py`，把仓库的 `js/sml.mjs` 复制到
> `src/vendor/`。VSIX 只包含扩展目录内的文件，若桥接层直接 import
> 目录外的 `../../../js/sml.mjs`，该模块**不会被打进包**，
> 装到别的机器上会因找不到模块而完全失效。

开发时无需打包：在 VSCode 中打开 `editors/vscode` 目录，按 `F5` 启动扩展宿主即可调试 ——
`.vscode/launch.json` 已配好 `extensionHost`（另有一份「禁用其它扩展」的配置，用于排查
「别的扩展也在改 SML 文件」这类冲突）。直接在**仓库根**打开时也一样：仓库根的
`.vscode/launch.json` 指向 `editors/vscode`，F5 起的是同一个扩展。

## 为什么不用 LSP

SML 语法小、解析器（`js/sml.mjs`）零依赖且可直接 import，进程内调用更轻，
免安装、免端口协调。代价是能力局限于 VSCode。

若将来需支持其他编辑器，可把 `src/sml-parse.mjs` 包一层 LSP server 复用，
扩展主体逻辑无需重写（见 [TODO.md](../../TODO.md)）。

## 特别高亮（临时探照灯）

把光标放到一个词上（或选中一段**同一行**内的文字）→ 右键 →
「**SML: 特别高亮选中词（当前工作区）**」：

- 该词在**整个工作区**内的所有出现处都会被点亮；搜索范围由 `sml.specialHighlight.include`
  控制（默认 `**/*.sml`，遵循 `files.exclude`）。
- 状态栏显示 `N 处 / M 文件`；触到上限会标注**已截断**（不假装搜全了）。
  清除方式有三个：**点状态栏**、对**同一个词再触发一次**命令、右键「SML: 清除特别高亮」
  （后者仅在有高亮时出现）。
- 编辑正在高亮的文件时会**就地重扫该文件**（快），不会整工作区重搜。

⚠️ 三点是刻意为之，别「优化」掉：① **字面**匹配 —— 选中 `(`、`*`、`[` 也按字面找，
不当正则（否则轻则少命中、重则抛异常）；② **不做语义判断** —— 注释、字符串里的同名文字
同样点亮（文本级探照灯的价值在**可预期**，「聪明」在这里是负资产：用户没法预测哪处会亮）；
③ 只给**可见编辑器**上色（VSCode 的 decorations 只能作用于可见编辑器），其余文件仍计入
统计，打开时按缓存补上。

> 与「自定义高亮」的区别：`HL-cfg.sml` 那套（`sml.reloadHighlight` / `sml.setHighlightMode`）
> 是**静态配置**关键词配色；「特别高亮」是**临时**的、跟着你当前选中的词走。

## 没反应时先跑自检

悬浮不出展开、跳转没动静、特别高亮没反应 —— 先别怀疑编辑器：**右键 →「SML: 自检」**
（或命令面板搜 `SML: 自检`），结果写在「**输出 → SML**」面板。它逐条报告：

- 扩展版本与**包内解析器指纹**（`vendor/sml.mjs` 的字节数 + sha256 前缀）—— 与仓库当前版本
  对不上就说明**装的是旧包**，重打重装即可；
- 命令是否注册（缺 `sml.specialHighlight` 同样说明装的是旧包）；
- 当前文件的**语言模式**（不是 `sml` 时，所有 provider 都不生效 —— 右下角可改）；
- **文档校验结果** —— 这是「悬浮只显示声明、没有展开」的**第一大原因**：展开那半段要求
  整份文档全绿（语法 **和** 契约）；
- 光标下的词是不是契约名、有没有实例可展开、能不能跳到定义。

面板里同时记录扩展激活与解析器加载的结果 —— 那是「静默失效」的最后一环。
（悬浮自己遇到「取不到实例」时也会把原因写进该面板，同一文档版本只解释一次。）

**另一个高频真身：文件没被当成 SML。** 语言模式不是 `sml` 时，provider（按语言选择器注册）
不会被调用、右键菜单项（`when: editorLangId == sml`）不显示、TextMate 语法也不生效 ⇒
**悬浮 / 诊断 / 补全 / 右键菜单一起失效**，看起来就像"扩展坏了"。扩展现在会在启动时检查：
只要工作区里有 `.sml` 文件就会激活（`workspaceContains:**/*.sml`），发现某个 `.sml` 的语言模式
不是 SML 时**弹一个警告并提供「设为 SML」按钮**；自检面板也会报告
`SML 语言已注册：✓/✗`（✗ 就说明扩展根本没被加载：被禁用 / 受限模式 / 未安装）。

## 已知限制

- ~~**契约校验不生效**~~：此说明**已过时**（2026-09-18 更正）。JS 实现的契约
  （`@contract` / `@is` / 默认值填充 / 严格与 loose / `[T]` 数组类型）**已经支持**，
  因此字段类型不符、枚举越界、未声明字段等**语义**错误会随解析一起报出。
  历史缺口是 `[T]` 数组类型简写曾未实现（照文档写 `tags: [str] optional` 会假报错），
  已修（见 [CHANGELOG](../../CHANGELOG.md)）。
- 解析失败时只报**第一条**错误（解析器遇错即停），后续错误需修正后再次触发。
- 补全基于文本扫描（正则），非完整语义分析。
- 「悬浮显示契约展开结果」只覆盖**顶层**标注块：嵌在别的块里的标注块取不到实例时，
  悬浮会明说「未找到可展开的实例」，只显示契约声明 —— 不猜、不编。
  ⚠️ **前置条件（最常见的「怎么没有展开」）**：展开那一半要**整份文档都能通过校验**
  （语法 **和** 契约 —— 桥接层的 `contractInstance` 内部就是 `parseSafe(text)`）。
  文档里只要有**任何**错误，悬浮就只显示契约声明、并在下面注明「未找到可展开的实例」。
  **先看问题面板有没有红字，再看悬浮**。
  ⚠️ 也要注意写法：契约标注写在**块内**（`web {` 的下一行写 `@is Server`）；
  写成 `web @is Server { }`（块名后紧跟）**不是合法语法** —— Rust 报 `E-PARSE-012`、
  JS 报「多余的结束符号 }」。
- 「跳转到定义」同理只做**同名定义**（文档级名字），不做作用域分析。
- ⚠️ **本轮新增的解析告警不会在编辑器里出现**：编辑器诊断走 `js/sml.mjs` 的 `parseSafe`
  （不是 Rust 库），所以 Rust 库 `parse_with_warnings` 新增的 `W-PARSE-001`（重复键已提升为
  数组，值不丢）与 `W-PARSE-002`（片段展开覆盖父块键，父块原值丢失）**本轮回不同步、不会标黄**；
  需要带行号的这类提示，请用 `smltools --lint`（输出形如 `路径:行号: 级别: 说明 [码]`）。

## 文件结构

```
editors/vscode/
├── package.json                      # 扩展清单（语言/语法/配置贡献点）
├── language-configuration.json       # SML 注释、括号、缩进、折叠
├── language-configuration.smlite.json # SMLite 独立语言配置（仅 # 与 {} / []）
├── syntaxes/
│   ├── sml.tmLanguage.json           # SML TextMate 语法（高亮，声明式）
│   └── smlite.tmLanguage.json        # SMLite TextMate 语法
├── media/
│   ├── blockly-layout.mjs            # 方块树纯布局 / 列派生 / 导出几何
│   ├── blockly.js                    # Webview 渲染与交互（ESM）
│   └── blockly.html                  # Webview 模板（CSP nonce + 文案占位符）
└── src/
    ├── extension.js                  # SML 诊断 / 补全 / 悬浮 / 格式化 + SMLite / blockly 接入
    ├── sml-parse.mjs                 # SML 桥接层：复用 ../../../js/sml.mjs
    ├── smlite.js                     # SMLite 独立诊断 / 补全
    ├── smlite-parse.mjs              # SMLite JS 端口（对齐 rust/smlite/src/parse.rs）
    ├── blockly-core.mjs              # 方块树视图状态机（纯函数）
    └── blockly.js                    # 方块树 panel 管理 / 消息路由 / 导出写盘
```

桥接层直接复用仓库的 JS 实现，保证**插件与语言实现行为一致**：
同一份文本，插件报错的位置就是解析器真正报错的位置。

## 国际化（i18n）

运行时 UI 文案走 VS Code 自带的多语言机制：

- **源语言是中文**。所有面向用户的字符串都用 `L(...)` 包一层：

  ```javascript
  const L = vscode.l10n && typeof vscode.l10n.t === "function"
    ? vscode.l10n.t.bind(vscode.l10n)
    : (message, ...args) => /* 回退：用 {0}/{1}… 占位符做插值 */;
  ```

  `vscode.l10n.t` 会按当前 locale 自动加载 `./l10n/bundle.l10n.<locale>.json`；
  拿不到时回退到中文源码文本（保证中文永远有显示）。

- **英文翻译**放在 `l10n/bundle.l10n.en.json`：键 = 运行时的中文字符串
  （**含真实换行**，不是源码里的 `\n` 字面量），值 = 英文译文。带 `{0}`/`{1}` 的
  位置占位符与源码保持一致。

- **`vendor/sml.mjs`（打包生成的解析器）不在翻译范围内** —— 它内部的报错文案保持原样。

加新语言 / 改文案时：

0. `package.json` 顶层必须有 `"l10n": "./l10n"` —— 没有这个字段，扩展宿主根本不去加载
   bundle，`vscode.l10n.t()` 永远返回原文（英文界面上全是中文），且不报任何错。
   `.vscodeignore` 也不许排除 `l10n/`。
1. 源码里用 `L("中文")` 包住用户可见字符串；需要插值时写 `L("已切换为「{0}」", name)`。
2. 在对应 `l10n/bundle.l10n.<locale>.json` 里加一条 `键 = 译文`。
3. 键必须**逐字符等于运行时的字符串**（源码字面量里的 `\n` 在运行时会变成真实换行，
   直接复制源码文本当键会匹配不上 —— 这也是漏翻的头号原因）。校验方法：跑
   `node scripts/_check_l10n.mjs`，应输出 `MISSING in bundle: 0` 与
   `bundle keys not in source (unused): 0`。

---

## English

An English version of this document is available at
[README.en.md](./README.en.md).

# SML — VSCode Extension

Provides editing support for [SML](../../README.md) (SNOWARE Markup Language).

## Features

| Feature | Description |
|---|---|
| **Syntax highlighting** | keys, strings, numbers, bool/null, comments, directives, fragments, contract keywords, types, modifiers |
| **Diagnostics** | real-time parse with errors located to exact line/column (red squiggles + Problems panel) |
| **Completion** | directives, contract keywords, types, modifiers, literals, contract names, fragment names, in-document keys |
| **Hover** | ① hover `@contract` / `@is` / `loose` / `include` for explanations and examples; ② **hover a contract name to see the instance after the contract is applied** — defaults really filled in by the parser, not a copy of the declaration |
| **Go to definition** | `@is Server` → `@contract Server`; `&base` → `@base { }` (F12 / Ctrl+click / right-click "Go to Definition" — all three use the same provider) |
| **Hover on block names** | put the cursor on a block name (`primary {` / `Server primary {`): shows the **path** (`database.primary`), the contract it applies, and the **structure after the contract filled in defaults**; blocks without a contract still show their structure |
| **Go to definition** | `@is Server` → `@contract Server`; `&base` → `@base { }`; `Contract block {` → `@contract Contract` (F12 / Ctrl+click) |
| **include / import navigation** | put the cursor on the **path** in `include "conf.d/db.sml"` / `import "a.sml"`: **F12 jumps to the included file**; **hover** shows the resolved path (✓ found / ✗ not found) plus that file's **top-level keys**; **completion** at a path position lists the workspace `.sml` files (inserted as paths **relative to the current document**). Relative paths resolve exactly the way `include` does (relative to the including file). **Namespaces** (`as db`): hover the **alias** to see **which keys that namespace actually holds** (a real parse, not a copy of the included file's top-level keys) and F12 to jump to the included file; hover a **reference** such as `db.host` to learn which file it comes from and **what kind of definition** it is (fragment / contract / key) — F12 jumps straight there |
| **Special colors** | select a word → right-click "应用特殊颜色" (apply special color): pick a color and it is written into the workspace **`HL-cfg.sml`** (travels with the repo, hand-editable). By default it applies **only to syntax units** (contract / fragment / type / key / directive) so comments and strings with the same text are not recolored; choose "按普通词着色" (`unit: text`) to color every occurrence. **Namespace prefixes are recognised too**: references like `@is ui.base.Service`, `ui.base.net.region:` and `&ui.base.base` are coloured as well (previously only definitions inside the included file were) |
| **Spotlight highlight** | select a word → right-click "SML: 特别高亮选中词（当前工作区）": lights up **every occurrence in the workspace** (status bar shows N matches / M files; click it or re-run on the same word to clear) |
| **Self-check** | hover / go-to-definition / highlight "not working"? right-click "SML: 自检": reports extension version, **bundled parser fingerprint**, registered commands, language mode, document validation and whether the word under the cursor is navigable — all into the "Output → SML" panel |
| **Formatting** | reformat per SML spec (parse → serialize); no change if parse fails |

## What the colour marking is for (writing DSLs / doing analysis)

"Special colors" is not cosmetic — it turns **syntactic roles into a visible convention**.
Groups in `HL-cfg.sml` can be scoped with `unit`, so colouring is decided by **syntactic position**
rather than by literal text match:

```sml
contracts { words: [ Service Endpoint ]  color: "#4ec9b0"  unit: contract }
fragments { words: [ net timeout_policy ] color: "#c586c0"  unit: fragment }
keys      { words: [ host port ratio ]   color: "#9cdcfe"  unit: key }
sensitive { words: [ public internal secret ] color: "#ff9f43" bold: true }  # no unit ⇒ plain word match
```

Why this beats keyword highlighting: a TextMate grammar can only colour by **lexical** shape —
`Service` looks identical in `@contract Service {` and in `value: Service`. `unit` keys off the
**syntactic slot**, so:

- when you write a **DSL** (using SML as your own rules/config language) you can tell
  **definitions** (`@contract` / `@frag`), **references** (`@is X` / `&x`) and **data**
  (`key: value`) apart at a glance — no need to parse someone else's dialect file first;
- for **analysis / review** it turns "the words you care about" into a review view: colour contract
  field names to see which contract governs a block, colour fragment names to see where
  dependencies come from, colour sensitive/risk terms and cross-check them with the spotlight
  highlight (one is static, the other is temporary and follows the word you select);
- **namespace prefixes count**: references introduced through `as ns`
  (`@is ui.base.Service`, `ui.base.net.region:`, `&ui.base.base`) are coloured too — otherwise the
  marking would silently stop working as soon as a document is split into modules.

`HL-cfg.sml` lives in the workspace and can be committed, so the **visual convention travels with
the repository** — colleagues and CI see the same colours (the extension only reads the file).

## Install (from source)

The extension is not on the Marketplace; build and install locally. Use **npx**
to call `vsce` without a global install:

```bash
cd editors/vscode
npm run package          # sync parser + package (recommended)
code --install-extension sml-lang-0.4.3.vsix
```

One command to package and install (overwrites the old version): `npm run install-local`.
Or install manually: VSCode → `Extensions` → `...` → `Install from VSIX`.

> **This `.vsix` is VS Code only**: VSIX is a VS Code-specific package format — **Zed
> cannot install it** (Zed uses `extension.toml` + a Tree-sitter grammar, a different
> stack, under `editors/zed/`). Zed users: see the [Zed extension README](../zed/README.md).

> **Why `npm run package` and not just `vsce package`**: before packaging,
> `scripts/sync-parser.py` copies the repo's `js/sml.mjs` into `src/vendor/`.
> The VSIX only contains files inside the extension directory; if the bridge
> imported the out-of-tree `../../../js/sml.mjs` directly, that module **would
> not be bundled**, and the extension would fail on other machines.

## Why not LSP

SML has a small grammar and a zero-dependency parser (`js/sml.mjs`) that can be
imported directly, so in-process calls are lighter — no install, no port
coordination. The cost is being limited to VSCode.

## Spotlight highlight (temporary searchlight)

Put the cursor on a word (or select text **within one line**) → right-click →
"**SML: 特别高亮选中词（当前工作区）**":

- Every occurrence of that word **across the workspace** is highlighted. The search scope is
  `sml.specialHighlight.include` (default `**/*.sml`, honouring `files.exclude`).
- The status bar shows `N matches / M files`; hitting a cap is reported as **truncated**
  (it never pretends the search was exhaustive). Clear it by **clicking the status bar**,
  **re-running the command on the same word**, or right-click → "SML: 清除特别高亮"
  (the last one only appears while a highlight is active).
- Editing a highlighted file re-scans **that file only** (fast) — no workspace-wide re-search.

⚠️ Three deliberate choices, do not "optimise" them away: ① **literal** matching — selecting
`(`, `*` or `[` searches for those characters, not a regex (a regex would under-match or throw);
② **no semantic filtering** — the same text inside comments or strings is highlighted too (a
text-level searchlight is valuable because it is *predictable*; cleverness here is a liability
because users cannot predict what lights up); ③ only **visible editors** can be decorated
(VSCode API), so other files still count towards the totals and get painted from the cache when
opened.

> Difference from "custom highlighting": the `HL-cfg.sml` mechanism
> (`sml.reloadHighlight` / `sml.setHighlightMode`) is **static** keyword colouring;
> the spotlight is **temporary** and follows whatever word you select.

## When nothing happens, run the self-check first

Hover shows no expansion, go-to-definition does nothing, the spotlight does not react — before
blaming the editor: **right-click → "SML: 自检"** (or run `SML: 自检` from the command palette).
The report goes to the "**Output → SML**" panel:

- extension version and the **bundled parser fingerprint** (`vendor/sml.mjs` size + sha256 prefix) —
  a mismatch means you are running an **old package** (rebuild + reinstall);
- whether the commands are registered (a missing `sml.specialHighlight` also means an old package);
- the **language mode** of the current file (anything but `sml` and no provider fires — the language
  picker in the status bar changes it);
- **document validation** — the number-one reason for "hover shows the declaration only, no
  expansion": the expansion half requires the whole document to validate (syntax **and** contracts);
- whether the word under the cursor is a contract name, whether an instance exists, whether it is
  navigable.

The panel also records activation and parser-load results — the last link in a silent failure chain.
(The hover itself logs *why* when it cannot find an instance; once per document version.)

**The other common root cause: the file is not treated as SML.** When the language mode is not `sml`,
the providers (registered per language selector) are never called, the context-menu items
(`when: editorLangId == sml`) are hidden, and the TextMate grammar does not apply either — so
**hover, diagnostics, completion and the context menu all die together**, looking like a broken
extension. The extension now activates whenever the workspace contains any `.sml` file
(`workspaceContains:**/*.sml`) and, on finding a `.sml` file with a non-SML language mode, shows a
warning with a **"设为 SML"** (set to SML) button; the self-check also reports
`SML 语言已注册：✓/✗` (a ✗ means the extension was never loaded: disabled / restricted mode /
not installed).

## Known limitations

- ~~**Contract validation does not run**~~: this note is **outdated** (corrected
  2026-09-18). The JS implementation **does support** contracts (`@contract` /
  `@is` / default fill-in / strict vs `loose` / `[T]` array types), so semantic
  errors such as type mismatch or enum out-of-range **are reported** in the editor;
  the historic gap was that the `[T]` shorthand was unimplemented — see
  [CHANGELOG](../../CHANGELOG.md).
- On parse failure only the **first** error is reported.
- Completion is based on text scanning (regex), not full semantic analysis.
- "Hover shows the expanded contract result" covers **top-level** annotated blocks only; when no
  instance can be found the hover says so explicitly ("no expandable instance found") and shows the
  declaration alone — it never guesses.
  ⚠️ **Precondition (the usual reason people think it is broken)**: the expansion half requires the
  **whole document** to validate (syntax **and** contracts — `contractInstance` calls
  `parseSafe(text)` internally). If the document has *any* error, the hover shows the declaration
  only, plus the "no expandable instance found" note. **Check the Problems panel first.**
  ⚠️ Also mind the syntax: put `@is` **inside** the block (on the line after `web {`).
  Writing `web @is Server { }` is **not valid SML** (Rust: `E-PARSE-012`; JS: "stray closing brace").
- "Go to definition" also only resolves **same-name definitions** (document-level names) — no scope
  analysis.
