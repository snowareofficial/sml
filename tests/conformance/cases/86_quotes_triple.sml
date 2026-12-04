# conformance: value
# conformance: skip-endpoints c, cpp, js, lua
# `lex.quotes` 开启后的**三引号**族：
#   - `"""…"""`：转义与插值同 `"…"`，内部允许单个 `"`；
#   - `'''…'''`：**完全原样**（无转义、无插值）；
#   - 六个引号 `""""""` / `''''''` 都是空串（开三段 + 收三段）；
#   - 同一位置连续 ≥3 个引号 ⇒ 三段串，消耗 3 个，余下的引号属于内容。
@feature enable lex.quotes
a: """a"b"""
b: """$env.SML_CONF_TOKEN"""
c: '''raw ${x} \n'''
d: """multi
line"""
e: ''''''
f: """"""
