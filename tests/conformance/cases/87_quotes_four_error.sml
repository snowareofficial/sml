# conformance: expect-error E-LEX-001
# conformance: skip-endpoints c, cpp, js, lua
# **引号连写判据**的负例：`""""` = 三段串开始 + 内容首字符 `"`，此后没有
# 另外三个同类引号来收尾 ⇒ 未闭合字符串。四个引号**不是**「两个空串」。
@feature enable lex.quotes
a: """"
