# conformance: value
# 引号族**关闭**（默认，`lex.quotes` 不在基线里）时：`'` 只是普通裸词字符，
# 单引号**不是**字符串语法。这是 v1–v5 既有文档的判据，五端必须逐字同树：
#   `a: 'x'` 的值是**带引号**的字符串 `"'x'"`，不是 `"x"`。
# 关联：`lex.quotes` 开启后的语义见 `85`–`89`（其余四端未实现 ⇒ 那几条按
# `# conformance: skip-endpoints` 跳过，见 known_divergences.md #21）。
@version v1
a: 'x'
b: it's
c: ''
d: 'a b'
