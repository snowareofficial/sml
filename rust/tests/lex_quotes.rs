//! `lex.quotes`（单引号 / 三引号字符串族）的**门控与语义**钉子。
//!
//! 判据一律以**公开入口**为准（`parse` / `tokenize_with`）：
//! - 默认（特性关）：`'` 是普通裸词字符 ⇒ 既有文档零影响；
//! - `@feature enable lex.quotes` 之后：四种写法才都是字符串；
//! - 引号族**不在任何版本集**里（v1–v5 都不开），只能显式 opt-in。
//!
//! 另有一条**回归**（对应 known_divergences.md F-07）：`compute_string_spans`
//! 与词法器必须同判据 —— `a: it's` 不得再把其后的 `@feature` 行吞成"字符串内"。

use sml::{Edition, Feature, FeatureSet, Value, parse};

fn as_str(v: &Value, key: &str) -> String {
    match v.get(key) {
        Some(Value::Str(s)) => s.to_string(),
        other => panic!("`{key}` 应为字符串，实际 {other:?}"),
    }
}

fn code_of(src: &str) -> String {
    match parse(src) {
        Ok(v) => panic!("应报错却解析成功：{v:?}\n源：{src:?}"),
        Err(e) => format!("{e}"),
    }
}

// ---------------------------------------------------------------------------
// 门控：默认关
// ---------------------------------------------------------------------------

#[test]
fn quotes_are_off_by_default() {
    let v = parse("a: 'x'\nb: it's\nc: ''\n").unwrap();
    // 值里**带引号本身** —— 单引号不是字符串语法
    assert_eq!(as_str(&v, "a"), "'x'");
    assert_eq!(as_str(&v, "b"), "it's");
    assert_eq!(as_str(&v, "c"), "''");
}

#[test]
fn feature_is_not_in_any_edition() {
    for e in [
        Edition::V1,
        Edition::V2,
        Edition::V3,
        Edition::V4,
        Edition::new(5, 0),
    ] {
        assert!(
            !FeatureSet::for_edition(e).has(Feature::LexQuotes),
            "{e} 不该默认开启 lex.quotes（已发布版本永久兼容）"
        );
    }
    assert!(!FeatureSet::baseline().has(Feature::LexQuotes));
    assert_eq!(Feature::parse_name("lex.quotes"), Ok(Feature::LexQuotes));
    // 域白名单只有 lex / mod / type / flow ⇒ `string.quotes` 必须被拒
    assert!(Feature::parse_name("string.quotes").is_err());
}

// ---------------------------------------------------------------------------
// 开启后的四种写法
// ---------------------------------------------------------------------------

#[test]
fn single_quote_escapes_and_no_interp() {
    let src = "@feature enable lex.quotes\n\
               a: 'x'\n\
               b: ''\n\
               c: 'a\\nb'\n\
               d: '${x}'\n\
               e: 'it\\'s'\n\
               f: 'two\nlines'\n";
    let v = parse(src).unwrap();
    assert_eq!(as_str(&v, "a"), "x");
    assert_eq!(as_str(&v, "b"), "");
    // 转义**只有** `\\` 与 `\'` ⇒ `\n` 是字面反斜杠 + n
    assert_eq!(as_str(&v, "c"), "a\\nb");
    // 不插值：`${x}` 原样保留
    assert_eq!(as_str(&v, "d"), "${x}");
    assert_eq!(as_str(&v, "e"), "it's");
    assert_eq!(as_str(&v, "f"), "two\nlines");
}

#[test]
fn triple_quote_forms() {
    let src = "@feature enable lex.quotes\n\
               a: \"\"\"a\"b\"\"\"\n\
               b: '''raw ${x} \\n'''\n\
               c: ''''''\n\
               d: \"\"\"\"\"\"\n";
    let v = parse(src).unwrap();
    // 三段双引号：内部允许单个 `"`，转义与插值同 `"…"`
    assert_eq!(as_str(&v, "a"), "a\"b");
    // 三段单引号：完全原样（反斜杠与 `$` 都是字面量）
    assert_eq!(as_str(&v, "b"), "raw ${x} \\n");
    assert_eq!(as_str(&v, "c"), "");
    assert_eq!(as_str(&v, "d"), "");
}

#[test]
fn triple_double_interpolates_env() {
    // 与 `"…"` 同语义：`$env.NAME` 会被替换（需 env 特性，基线里有）
    std::env::set_var("SML_LEX_QUOTES_TOKEN", "tok-1");
    let src = "@feature enable lex.quotes\na: \"\"\"$env.SML_LEX_QUOTES_TOKEN\"\"\"\n";
    let v = parse(src).unwrap();
    assert_eq!(as_str(&v, "a"), "tok-1");
}

// ---------------------------------------------------------------------------
// 引号连写判据
// ---------------------------------------------------------------------------

#[test]
fn six_quotes_are_empty_but_four_are_unclosed() {
    // `""` / `''` / `""""""` / `''''''` 都是空串
    let v = parse("@feature enable lex.quotes\na: ''\nb: \"\"\nc: ''''''\nd: \"\"\"\"\"\"\n")
        .unwrap();
    for k in ["a", "b", "c", "d"] {
        assert_eq!(as_str(&v, k), "", "`{k}` 应为空串");
    }
    // 四次连续引号 = 三段串开始 + 内容首字符 `"` ⇒ 未闭合
    let e = code_of("@feature enable lex.quotes\na: \"\"\"\"\n");
    assert!(e.contains("E-LEX-001"), "四次引号应报 E-LEX-001：{e}");
}

#[test]
fn unclosed_single_quote_is_lex_001() {
    let e = code_of("@feature enable lex.quotes\na: 'x\n");
    assert!(e.contains("E-LEX-001"), "未闭合单引号应报 E-LEX-001：{e}");
    let e = code_of("@feature enable lex.quotes\na: '''x\n");
    assert!(e.contains("E-LEX-001"), "未闭合三段串应报 E-LEX-001：{e}");
}

#[test]
fn apostrophe_is_an_error_once_enabled() {
    // 预期副作用：开特性后 `'` 不再是裸词字符
    let e = code_of("@feature enable lex.quotes\na: it's\n");
    assert!(e.contains("E-LEX-001"), "落单撇号应报 E-LEX-001：{e}");
}

// ---------------------------------------------------------------------------
// 回归：区间表与词法器同判据（F-07）
// ---------------------------------------------------------------------------

#[test]
fn apostrophe_does_not_swallow_next_directive() {
    // 特性**关闭**时：`it's` 里的撇号不得让 `@feature disable env` 被当成"字符串内"。
    // 指令被剥离并生效 ⇒ `$env.X` 报 E-FEATURE-002（修复前是 E-PARSE-005：指令整行被吞）。
    let e = code_of("a: it's\n@feature disable env\nb: $env.X\n");
    assert!(
        e.contains("E-FEATURE-002"),
        "`@feature disable env` 应被剥离并生效（E-FEATURE-002），实际：{e}"
    );
}

#[test]
fn apostrophe_in_comment_does_not_swallow_directive() {
    // 特性**开启**时：注释里的撇号（英文散文常态）不得生成字符串区间，
    // 否则其后的 `@feature` 行会被判成"字符串内"而不剥离。
    let src = "@feature enable lex.quotes\n\
               # it's a comment with an odd number of apostrophes: don't\n\
               a: 'x'\n";
    let v = parse(src).unwrap();
    assert_eq!(as_str(&v, "a"), "x");
}

// ---------------------------------------------------------------------------
// 词法层：不插值的形态单列一个 token
// ---------------------------------------------------------------------------

#[test]
fn plain_str_token_only_when_enabled() {
    use sml_lex::{Tok, tokenize, tokenize_with};

    // 特性关：`'x'` 是一个裸词
    let toks = tokenize("a: 'x'\n").unwrap();
    assert!(
        matches!(toks.get(2), Some(Tok::Word(w)) if w == "'x'"),
        "特性关闭时 `'x'` 应是裸词：{toks:?}"
    );

    // 特性开：`'x'` 是**不插值**的 PlainStr；`"x"` 仍是会插值的 Str
    let feats = FeatureSet::baseline().with(Feature::LexQuotes);
    let toks = tokenize_with("a: 'x'\nb: \"x\"\n", feats).unwrap();
    assert!(
        matches!(toks.get(2), Some(Tok::PlainStr(w)) if w == "x"),
        "开启后 `'x'` 应是 PlainStr：{toks:?}"
    );
    let mut saw_str = false;
    for t in &toks {
        if let Tok::Str(w) = t {
            assert_eq!(w, "x");
            saw_str = true;
        }
    }
    assert!(saw_str, "`\"x\"` 应仍是 Str：{toks:?}");
}
