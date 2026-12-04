# conformance: expect-error E-LEX-001
# conformance: skip-endpoints c, cpp, js, lua
# 单引号串同样必须**闭合**：`'x` 到文件结尾还没有收尾引号 ⇒ E-LEX-001。
# 注意这不是「新造码」—— 与双引号未闭合共用同一个 E-LEX-001。
@feature enable lex.quotes
a: 'x
