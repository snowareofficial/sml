# 钉住：**顶层对象数组**（`[ { } { } ]`）。
# 历史：Rust 曾只认键值块 ⇒「能 dump 出来、读不回去」；C 的 parse_array 曾没有 `[` 分支
# ⇒ 内层 `]` 被外层当结束符、剩余 token 变成假键。
# 现状（2026-11-21 复核）：五端 AGREE —— `python tests/conformance/run_conformance.py --case 02
# --require-all` 五端全 A、退出码 0。capability-matrix 里并无「只有 Rust + C」这条
# （旧说法在 archive 的 HANDOFF.md）；台账见 known_divergences.md F-02。
# ⚠️ 值里刻意**不用**裸写的 `2026-08-30T10:00:00Z`：含 `:` 的裸词五端都按 E-PARSE-006 拒
# （README 的顶层数组示例现给时间戳加了引号、已能解析，见 known_divergences.md F-01）。
[
  { to: a@b.c  status: ok }
  { to: x@y.z  status: fail }
]
