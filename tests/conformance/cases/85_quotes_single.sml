# conformance: value
# conformance: skip-endpoints c, cpp, js, lua
# `lex.quotes` 开启后的**单引号串**：`'…'` 才是字符串。
#   - 转义**只有** `\\` 与 `\'`：`'a\nb'` 里的 `\n` 是**字面反斜杠 + n**，不是换行；
#   - **不插值**：`'${x}'` / `'$env.X'` 原样保留（`$` 就是字面量）；
#   - 可跨行；
#   - 恰好两个引号 `''` 是空串。
# 其余四端未实现该特性（`@feature enable lex.quotes` 会报 E-FEATURE-003），故跳过。
@feature enable lex.quotes
a: 'x'
b: ''
c: 'a\nb'
d: '${x}'
e: 'it\'s'
f: 'two
lines'
