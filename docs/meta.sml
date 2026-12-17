# docs/meta.sml —— 全部文档的元数据单一清单
#
# 读者入口不是这个文件，而是由它生成的 docs/index.md（索引）与 docs/report.md（体检报告）。
# 工具：`cargo run -p smldocs -- --index` / `--report` / `--check` / `--fix`
#       （仓库治理内部 crate，publish = false；`smltools` 是给 SML 用户用的产品 CLI）
#
# 字段（一个都不能少）：
#   title      相对仓库根的路径（唯一键）
#   date       写于（首次入库日期）
#   updated    最后核对日期（不是最后修改日期）
#   owner      swsml | amberice | swml | repo | smlite | eclog
#   status     current | draft | stale | archive | keep
#   scope      一句话职责
#   supersedes      被本文取代的旧文档（没有就 null）
#   superseded_by   取代本文的文档（status = stale 时**必填**）
#
# status 口径：
#   current  权威，可直接引用
#   draft    未定稿：能看，但不是结论
#   stale    已被取代：必须写 superseded_by，正文不再维护
#   archive  一次性记录 / 已完成方案：只作历史
#   keep     例外：被 CI 或构建硬引用、不能按常规生命周期处理
#
# 新增文档必须先在这里登记，否则 `docs --check` 直接红。

docs {
  doc: [
    { title: "docs/amberice/archive/design-origin.md" date: "2026-11-06" updated: "2026-11-06" owner: "amberice" status: "archive" scope: ".ambr 设计起点与用户原话汇编（A/B/C 三级，逐条带出处）" supersedes: null superseded_by: null }
    { title: "docs/amberice/decisions.md" date: "2026-11-02" updated: "2026-11-11" owner: "amberice" status: "current" scope: ".ambr 决策记录：D1–D55 已裁决、P12 待定、§12 草案、§15 键序、§16.3 已定（D53）、§16.4 孪生格式、§16.5 写路径已裁（D55）/ 其余待裁" supersedes: null superseded_by: null }
    { title: "docs/amberice/plan/interrupt-path-layers.md" date: "2026-11-12" updated: "2026-11-12" owner: "amberice" status: "draft" scope: "随时中断 / 操作路径 / 分层与 trait 的创新讨论纪要（支点 8 条、未收口 U1–U9、用户原话、示例代码形态）；不作结论" supersedes: null superseded_by: null }
    { title: "docs/amberice/plan/multi-writer.md" date: "2026-11-12" updated: "2026-11-12" owner: "amberice" status: "draft" scope: "多写者 / 数据属性 / 写路径讨论记录（判据 / 设计空间 / 排除项 / 未实测，附录为用户原话）；不作结论" supersedes: null superseded_by: null }
    { title: "docs/amberice/plan/plan.md" date: "2026-11-06" updated: "2026-11-10" owner: "amberice" status: "current" scope: "amberice 改名范围 + 第一批优化（A1）与里程碑" supersedes: null superseded_by: null }
    { title: "docs/amberice/plan/nostd-subset-eval.md" date: "2026-11-17" updated: "2026-12-17" owner: "amberice" status: "current" scope: "P16/P17 no_std 落地：sml-value 与 amberice 的 std / no_std 两档、逐模块 std 占用取证、可裁与必留清单、两处能力降级（Lazy 退 OnceCell 失 Sync、KeyMap 退 BTreeMap）、thumbv7em 实目标验收与 sign-pqc 后量子签名的无熵/裸机编译" supersedes: null superseded_by: null }
    { title: "docs/amberice/ref/ports.md" date: "2026-11-06" updated: "2026-11-13" owner: "amberice" status: "current" scope: "多端 .ambr 解码器进度台账（全端 22/22 已复测并进 CI；AMBR 错误码域；摘要仅 SHA-256）" supersedes: null superseded_by: null }
    { title: "docs/amberice/ref/swsml-alignment.md" date: "2026-11-13" updated: "2026-12-16" owner: "amberice" status: "current" scope: "amberice 与 swsml 的对齐面（edition / 特性位 / 码表 / C-ABI 刻意差异 / 支持平台 / AMBR 码）；守护 tools/check/check_amberice_align.py" supersedes: null superseded_by: null }
    { title: "docs/amberice/ref/claims-audit.md" date: "2026-11-10" updated: "2026-11-10" owner: "amberice" status: "draft" scope: "45 条论断逐条核实（成立 / 需修正 / 未实测 / 判断）；draft 不作结论，去留待用户裁决" supersedes: null superseded_by: null }
    { title: "docs/amberice/spec/format.md" date: "2026-11-02" updated: "2026-12-17" owner: "amberice" status: "current" scope: ".ambr 格式规范：信封 / canonical / VALUE 段 / 算法表（含 0x60 ML-DSA-65）/ 默认值 / 侧信道 / AMBR 错误码域" supersedes: null superseded_by: null }
    { title: "docs/amberice/spec/overview.md" date: "2026-11-10" updated: "2026-11-17" owner: "amberice" status: "current" scope: "amberice 是什么：以源码为唯一事实来源的产品线定义（边界 / 格式 / 能力面 / 多端 / 实现状态）" supersedes: null superseded_by: null }
    { title: "docs/amberice/spec/smldb.md" date: "2026-11-02" updated: "2026-11-18" owner: "amberice" status: "draft" scope: "smldb 数据库层：表结构 / 后端选型 / 选择器 / 四层 API（L1 已落：Turso + Backend + path CRUD；§14.4 L0 SML 原生体验层已定方向；blob/集群/加密/yug 后置）" supersedes: null superseded_by: null }
    { title: "docs/amberice/spec/tools.md" date: "2026-11-02" updated: "2026-11-10" owner: "amberice" status: "current" scope: ".ambr 配套工具面：子命令清单以 amberice --help 为准，另含五端解码器" supersedes: null superseded_by: null }
    { title: "docs/smlite/plan/api.md" date: "2026-11-17" updated: "2026-11-17" owner: "smlite" status: "current" scope: "smlite crate 骨架与公开 API 设计：自建精简值模型（Float 无 raw / 插入序 Object）、解析器边界、feature 旗帜（swsml-compat / no_std 接力点）与 swsml 值层互转契约；本步只出设计不动代码" supersedes: null superseded_by: null }
    { title: "docs/smlite/ref/perf.md" date: "2026-11-17" updated: "2026-11-17" owner: "smlite" status: "current" scope: "smlite 性能基线：与 serde_json 对拍的口径/三形状数字/分配归因；批量建对象+借用 token 后从落后 2.5-12x 翻转为快 12-29%，不并入 swsml 正式口径" supersedes: null superseded_by: null }
    { title: "docs/eclog/plan/api.md" date: "2026-11-17" updated: "2026-11-17" owner: "eclog" status: "current" scope: "eclog-rs 设计与 3a/3b/3c 落地：Eclog-CPP 全量语法对齐、独立不依赖 smlite、自建带 raw 的 Number 与带记法/定界符的 Str、解析器状态机移植与树/事件双出口、双 scheme 渲染器与 RFC 7396 merge、amberice 对接契约（零依赖、未接线）、C++ oracle 逐字节对拍（23 个解析事件 + 46 份渲染期望 + 2 份构造边界）与可复跑工具 tools/regen_render_golden.py；amberice 实依赖待 P16/P17" supersedes: null superseded_by: null }
    { title: "docs/repo/archive/doc-defects.md" date: "2026-11-04" updated: "2026-11-04" owner: "repo" status: "archive" scope: "P1 文档盘点结果（2026-11-04 快照）" supersedes: null superseded_by: null }
    { title: "docs/repo/archive/doc-reconcile-2026-10-28.md" date: "2026-10-28" updated: "2026-11-03" owner: "repo" status: "archive" scope: "2026-10-28 文档对账的一次性记录" supersedes: null superseded_by: null }
    { title: "docs/repo/archive/handoff/HANDOFF-2026-10-26.md" date: "2026-10-26" updated: "2026-10-26" owner: "repo" status: "archive" scope: "会话交接（2026-10-26）" supersedes: null superseded_by: null }
    { title: "docs/repo/archive/handoff/HANDOFF-2026-10-27.md" date: "2026-10-27" updated: "2026-10-27" owner: "repo" status: "archive" scope: "会话交接（2026-10-27）" supersedes: null superseded_by: null }
    { title: "docs/repo/archive/handoff/HANDOFF-2026-10-28-2.md" date: "2026-10-28" updated: "2026-10-28" owner: "repo" status: "archive" scope: "会话交接（2026-10-28 第二份）" supersedes: null superseded_by: null }
    { title: "docs/repo/archive/handoff/HANDOFF-2026-10-28.md" date: "2026-10-28" updated: "2026-10-28" owner: "repo" status: "archive" scope: "会话交接（2026-10-28）" supersedes: null superseded_by: null }
    { title: "docs/repo/archive/handoff/HANDOFF-2026-10-30-2.md" date: "2026-10-30" updated: "2026-10-30" owner: "repo" status: "archive" scope: "会话交接（2026-10-30 第二份）" supersedes: null superseded_by: null }
    { title: "docs/repo/archive/handoff/HANDOFF-2026-10-30-3.md" date: "2026-10-30" updated: "2026-10-30" owner: "repo" status: "archive" scope: "会话交接（2026-10-30 第三份）" supersedes: null superseded_by: null }
    { title: "docs/repo/archive/handoff/HANDOFF-2026-10-30.md" date: "2026-10-30" updated: "2026-10-30" owner: "repo" status: "archive" scope: "会话交接（2026-10-30）" supersedes: null superseded_by: null }
    { title: "docs/repo/archive/handoff/HANDOFF-2026-11-02.md" date: "2026-11-02" updated: "2026-11-02" owner: "repo" status: "archive" scope: "会话交接（2026-11-02，含待议清单 §4.5）" supersedes: null superseded_by: null }
    { title: "docs/repo/archive/handoff/HANDOFF-2026-11-15.md" date: "2026-11-15" updated: "2026-11-16" owner: "repo" status: "archive" scope: "会话交接（2026-11-15）：五端语法收敛 —— 多契约合并视图 / featag 的 `!` 唯一标记与区位置 / `@type` 模式匹配器四端 / 数组位置裸块 / dump 值位置；probe_grammar 4/20 → 1/20；含 I-30 的卡点与下一步" supersedes: null superseded_by: null }
    { title: "docs/repo/archive/handoff/HANDOFF-2026-11-05.md" date: "2026-11-05" updated: "2026-11-05" owner: "repo" status: "archive" scope: "会话交接（2026-11-05，.ambr T0–T6 交接）" supersedes: null superseded_by: null }
    { title: "docs/repo/archive/handoff/HANDOFF-W24.md" date: "2026-10-12" updated: "2026-10-12" owner: "repo" status: "archive" scope: "会话交接（W24）" supersedes: null superseded_by: null }
    { title: "docs/repo/archive/handoff/HANDOFF.md" date: "2026-09-18" updated: "2026-11-15" owner: "repo" status: "archive" scope: "主交接文档（2026-09-18 起的长期记录；顶部索引已指向 HANDOFF-2026-11-15.md）" supersedes: null superseded_by: null }
    { title: "docs/repo/archive/open-work.md" date: "2026-11-04" updated: "2026-11-04" owner: "repo" status: "archive" scope: "三次扫描叠加的旧待办清单（已被取代）" supersedes: null superseded_by: "docs/repo/ref/unfinished.md" }
    { title: "docs/repo/archive/task/TASK-agent-w19.md" date: "2026-09-19" updated: "2026-10-10" owner: "repo" status: "archive" scope: "VSCode 扩展验收任务书（W19）" supersedes: null superseded_by: null }
    { title: "docs/repo/archive/task/TASK-agent-w24.md" date: "2026-10-12" updated: "2026-10-12" owner: "repo" status: "archive" scope: "任务书（W24）" supersedes: null superseded_by: null }
    { title: "docs/repo/archive/task/TASK-agent-w8-w9.md" date: "2026-09-18" updated: "2026-10-28" owner: "repo" status: "archive" scope: "任务书（W8–W9）" supersedes: null superseded_by: null }
    { title: "docs/repo/archive/task/TASK-agent.md" date: "2026-09-18" updated: "2026-10-28" owner: "repo" status: "archive" scope: "任务书（主）" supersedes: null superseded_by: null }
    { title: "docs/repo/plan/doc-architecture.md" date: "2026-11-04" updated: "2026-11-06" owner: "repo" status: "stale" scope: "文档四层架构 + P1–P4（提议；已由本次治理落地）" supersedes: null superseded_by: "docs/index.md" }
    { title: "docs/repo/ref/pending-decisions.md" date: "2026-11-06" updated: "2026-11-16" owner: "repo" status: "current" scope: "裁决台账：D1–D7 已全部裁决（含发布拓扑 / 仓库分工 / 官网 / 0.6.9 与 v5 边界）+ 仍待裁项的去处" supersedes: null superseded_by: null }
    { title: "docs/repo/ref/todo-ideas-tables.md" date: "2026-11-06" updated: "2026-11-17" owner: "repo" status: "current" scope: "TODO / IDEAS 条目表：卡在谁、什么状态；2026-11-15 增补 I-25…I-30，2026-11-16 增补 I-31 / I-32（wasm·native access server 衍生语言项目 / 项目经验固化为模板），2026-11-17 确认 I-28 的 smlite / eclog-rs 定位与依赖链；2026-11-17 增补 I-34（SML 自动识别：`--from auto` / 文本判定 / MIME 三选，现状只按扩展名）与 I-35（静默失败治理，台账见 `docs/repo/ref/silent-failures.md`）、I-36（`@for … in` 后允许 `[...]`，与裸词列表并存，细节待裁）" supersedes: null superseded_by: null }
    { title: "docs/repo/ref/unfinished.md" date: "2026-11-06" updated: "2026-11-17" owner: "repo" status: "current" scope: "唯一「还剩什么」清单（分类 / 判据 / 复核命令）" supersedes: null superseded_by: null }
    { title: "docs/repo/ref/silent-failures.md" date: "2026-11-17" updated: "2026-11-17" owner: "repo" status: "current" scope: "静默失败台账：exit 0 但值树/文本已错的 S1–S8（多词裸值 / 全角冒号 / 未知扩展名 / 空产物 / 根块名不认识 / 模板丢参数 / math 透传 / 同名块聚合成数组后模板取空），逐条最小复现 + 修法优先级" supersedes: null superseded_by: null }
    { title: "docs/repo/ref/scan.md" date: "2026-11-07" updated: "2026-11-10" owner: "repo" status: "current" scope: "自动扫描的计数结果（tools/scan_status.py --write 生成，勿手改）" supersedes: null superseded_by: null }
    { title: "docs/swml/plan/api-draft.md" date: "2026-11-02" updated: "2026-11-06" owner: "swml" status: "draft" scope: "门面未定项：根命名空间债务 / 命名二义 / feature 传播 / 发布口径" supersedes: null superseded_by: null }
    { title: "docs/swml/spec/api.md" date: "2026-11-02" updated: "2026-11-09" owner: "swml" status: "current" scope: "swml 门面公开面：根 = swsml 全集，easy = 四个概念" supersedes: null superseded_by: null }
    { title: "docs/swml/status.md" date: "2026-11-06" updated: "2026-11-10" owner: "swml" status: "current" scope: "swml 发布状态（dev2 成批发 / publish=false）+ 门面源码与对外仓分工" supersedes: null superseded_by: null }
    { title: "docs/swsml/archive/idyml-rejected.md" date: "2026-10-15" updated: "2026-11-03" owner: "swsml" status: "archive" scope: "idyml 改名方案（2026-11-03 否决）" supersedes: null superseded_by: null }
    { title: "docs/swsml/archive/iter-parse.md" date: "2026-10-30" updated: "2026-11-02" owner: "swsml" status: "archive" scope: "迭代式解析改造（已完成并合入 dev）" supersedes: null superseded_by: null }
    { title: "docs/swsml/plan/crossend-sync.md" date: "2026-11-12" updated: "2026-11-17" owner: "swsml" status: "current" scope: "跨端同步施工切片：码表分类、weak 三兄弟 / Edition 四端、验收命令与开工裁决；§7 后续十片交接清单（P8–P17；P8–P15 与 P16 Rust 侧 / P17 已完成）" supersedes: null superseded_by: null }
    { title: "docs/swsml/plan/featag-slices.md" date: "2026-11-04" updated: "2026-11-15" owner: "swsml" status: "current" scope: "featag 实现切片 S0–S9（Rust 全部收官；四端已补 S2–S5b，S6–S8 仍只有 Rust；示例按「每项都带 `!`」的新写法）" supersedes: null superseded_by: null }
    { title: "docs/swsml/plan/features-plan.md" date: "2026-11-04" updated: "2026-11-06" owner: "swsml" status: "stale" scope: "v5 版本位落地步骤与被推翻的旧清单" supersedes: null superseded_by: "docs/swsml/spec/features.md" }
    { title: "docs/swsml/plan/perf-plan.md" date: "2026-11-06" updated: "2026-11-08" owner: "swsml" status: "current" scope: "全面优化计划：时间 / 内存 / 缓存 / 指令集四线" supersedes: null superseded_by: null }
    { title: "docs/swsml/ref/capability-matrix.md" date: "2026-10-27" updated: "2026-11-17" owner: "swsml" status: "draft" scope: "五端能力矩阵（2026-10-27 快照 + 2026-11-17 增量核对；只作历史对照，v5 版本口径待补）" supersedes: null superseded_by: null }
    { title: "docs/swsml/ref/grammar-divergences.md" date: "2026-11-14" updated: "2026-11-16" owner: "swsml" status: "current" scope: "grammar.sml 按语法特性切片后的五端差异台账：第一处拒绝、码是否同、能力缺口归因；含 contract-multi 五端同源口径、featag 的 `!` 唯一标记与区位置收敛、@type 四端落地（NFA + Unicode 表）、JS/Lua dump 载体 NC；配套 tools/check/probe_grammar.py" supersedes: null superseded_by: null }
    { title: "docs/swsml/ref/perf-baseline.md" date: "2026-11-03" updated: "2026-11-15" owner: "swsml" status: "current" scope: "性能基线：perf / value / profile / amberice 四份 bench 的正式口径数字；含 2026-11-14 微观归因（hotspots / alloc_split）、2026-11-15 与 serde_json 的对拍（vs_json）与四笔已否决的优化账" supersedes: null superseded_by: null }
    { title: "docs/swsml/ref/silent-divergences.md" date: "2026-11-14" updated: "2026-11-15" owner: "swsml" status: "current" scope: "兼容套件检不出的差异：错误码矩阵 / 特性门控 / 值身份三类盲区与逐条取证；多契约已五端实现；配套 tools/check/probe_matrix.py" supersedes: null superseded_by: null }
    { title: "docs/swsml/spec/featag.md" date: "2026-11-04" updated: "2026-11-15" owner: "swsml" status: "current" scope: "featag 语法 / 落点 / from-featag：每一项都必须带 `!`（块的 `!` 是唯一标记），featag 区紧跟契约首词；S2–S5b 四端已实现，S6–S8 仍只有 Rust" supersedes: null superseded_by: null }
    { title: "docs/swsml/spec/features.md" date: "2026-11-04" updated: "2026-11-16" owner: "swsml" status: "current" scope: "特性命名空间：20 个特性（含 type.featag / lex.ident / type.weak）、4 个域、两段上限、新增特性带域；v5 边界" supersedes: null superseded_by: null }
    { title: "docs/swsml/spec/null.md" date: "2026-11-04" updated: "2026-11-06" owner: "swsml" status: "current" scope: "null / none 五条语义与五端现状" supersedes: null superseded_by: null }
    { title: "docs/swsml/spec/smlex.md" date: "2026-11-04" updated: "2026-11-10" owner: "swsml" status: "current" scope: ".smlex 内容格式 v1.0（格式定稿；checks 与 applies_to 提示已接 --lint，hints / emit 未实现）" supersedes: null superseded_by: null }
    { title: "docs/swsml/spec/v5.md" date: "2026-11-04" updated: "2026-11-16" owner: "swsml" status: "draft" scope: "v5 变更总表（工作底稿，v5 未定稿；B6/B7 已落地，表 A 待定稿实测；A2 示例按「每项都带 `!`」）；§0 边界：0.6.4 之后的内容一律归 v5，随 0.7 定稿" supersedes: null superseded_by: null }
    { title: "docs/swsml/spec/value-layout.md" date: "2026-11-02" updated: "2026-11-06" owner: "swsml" status: "draft" scope: "值层内存布局提案（未拍板，需二次蒸馏）" supersedes: null superseded_by: null }
    { title: "docs/swsml/spec/version.md" date: "2026-11-04" updated: "2026-11-16" owner: "swsml" status: "current" scope: "版本 = 功能集（edition）；版本位与三态生命周期（五端字面量已同步，见 §7）；§2.1 版本序列与 v5 边界（0.6.9 是 0.7 前最后一个 0.6，0.6.4 之后归 v5）" supersedes: null superseded_by: null }
    { title: "docs/swsml/spec/weakbind.md" date: "2026-11-04" updated: "2026-11-13" owner: "swsml" status: "current" scope: "weakbind 语法 / 作用域 / 旁路表 / 默认忽略口径（语言层五端已实现；C-ABI / 绑定层见 crossend-sync.md）" supersedes: null superseded_by: null }
    { title: "docs/swsml/spec/weakdata.md" date: "2026-11-04" updated: "2026-11-12" owner: "swsml" status: "current" scope: "weakdata 语法与判别（Rust 已实现；多端同步见 crossend-sync.md）" supersedes: null superseded_by: null }
    { title: "docs/swsml/spec/weakdoc.md" date: "2026-11-04" updated: "2026-11-13" owner: "swsml" status: "current" scope: "weakdoc 语法与 .smlex 发现 / W-CLI-001 提示（库侧、CLI 发现与提示均已实现）" supersedes: null superseded_by: null }
  ]
}
