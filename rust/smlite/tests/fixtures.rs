// SPDX-License-Identifier: MulanPSL-2.0
//! 共享夹具验收：同一份 JSON 由 JS 端口（editors/vscode/scripts/_verify_smlite.mjs）读取，
//! 这里以 Rust 实现为事实来源逐例校验值、错误 kind 与字节位置。

use std::fs;
use std::path::PathBuf;

use serde_json::{json, Value as Json};
use smlite::{parse_str, Value};

/// 与 JS 端口 valueShape() 逐项对应；浮点用 IEEE-754 位型精确比较。
fn shape(v: &Value) -> Json {
    match v {
        Value::Null => json!(["null"]),
        Value::Bool(b) => json!(["bool", b]),
        Value::Int(i) => json!(["int", i.to_string()]),
        Value::Float(f) => json!(["float", format!("{:016x}", f.to_bits())]),
        Value::Str(s) => json!(["str", s]),
        Value::Array(a) => json!(["arr", a.iter().map(shape).collect::<Vec<_>>()]),
        Value::Object(o) => json!([
            "obj",
            o.iter().map(|(k, v)| json!([k, shape(v)])).collect::<Vec<_>>()
        ]),
    }
}

#[test]
fn js_port_fixture() {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/smlite-cases.json");
    let text = fs::read_to_string(&path).expect("fixture file");
    let fixture: Json = serde_json::from_str(&text).expect("fixture json");
    let cases = fixture["cases"].as_array().expect("cases array");
    assert_eq!(cases.len(), 41, "夹具用例数变化需同步 JS 验证脚本");

    let mut ok_count = 0usize;
    let mut err_count = 0usize;
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let input = case["input"].as_str().unwrap();
        if case["ok"].as_bool().unwrap() {
            let v = parse_str(input).unwrap_or_else(|e| panic!("{name}: 意外解析失败 {e}"));
            assert_eq!(shape(&v), case["value"], "值不一致：{name}");
            ok_count += 1;
        } else {
            let err = parse_str(input).expect_err(name);
            assert_eq!(err.kind().as_str(), case["error"]["kind"].as_str().unwrap(), "kind：{name}");
            assert_eq!(
                err.pos(),
                case["error"]["pos"].as_u64().unwrap() as usize,
                "byte pos：{name}"
            );
            err_count += 1;
        }
    }
    assert_eq!(ok_count + err_count, cases.len());
}
