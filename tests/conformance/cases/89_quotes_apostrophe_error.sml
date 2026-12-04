# conformance: expect-error E-LEX-001
# conformance: skip-endpoints c, cpp, js, lua
# 开启 `lex.quotes` 的**预期副作用**（要写进文档）：`'` 不再是裸词字符，
# 于是 `a: it's` 里的落单撇号 = 未闭合字符串 ⇒ E-LEX-001。
# 值里要有撇号，请改用双引号（`a: "it's"`）或把撇号转义成 `\'`。
@feature enable lex.quotes
a: it's
