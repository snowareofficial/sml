// SPDX-License-Identifier: MulanPSL-2.0
//! L1 验收：路径即键、任意字节文档、元数据默认生成、前缀列元数据、标签反查与删除。

use std::path::{Path, PathBuf};

use sml_value::{CanonicalValue, Value};
use smldb::{normalize_tags, validate_ambr, validate_path, validate_prefix, Backend, Doc, Error, Meta, Store};

fn db_path(tag: &str) -> PathBuf {
    std::env::temp_dir().join(format!("smldb_{}_{}.db", tag, std::process::id()))
}

fn cleanup(path: &Path) {
    let s = path.to_string_lossy().into_owned();
    for suffix in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{s}{suffix}"));
    }
}

fn ambr_bytes(n: i64) -> Vec<u8> {
    let cv = CanonicalValue::try_from(Value::Int(n)).expect("标量可证明键序");
    amberice::dump(&cv).expect("生成合法 .ambr")
}

#[tokio::test]
async fn insert_and_get_path_round_trip_arbitrary_bytes() {
    let path = db_path("roundtrip");
    let db = Store::open(&path).await.unwrap();
    let bytes = ambr_bytes(7);
    let doc = Doc::new(bytes.clone());

    let id = db.insert("posts/hello.swl", &doc).await.unwrap();
    let got = db.get("posts/hello.swl").await.unwrap().expect("按 path 取回");
    assert_eq!(got.bytes(), bytes.as_slice());
    let by_id = db.get_id(id).await.unwrap().expect("按 id 取回");
    assert_eq!(by_id, got);
    assert!(db.get("posts/nope.swl").await.unwrap().is_none());
    drop(db);
    cleanup(&path);
}

#[tokio::test]
async fn default_meta_is_derived_from_path_and_bytes() {
    let path = db_path("meta");
    let db = Store::open(&path).await.unwrap();
    let bytes = ambr_bytes(3);
    let doc = Doc::new(bytes.clone());
    db.insert("rooms/2026/hello.swl", &doc).await.unwrap();

    let m = db.meta("rooms/2026/hello.swl").await.unwrap().unwrap();
    assert_eq!(m.format, "swl");
    assert_eq!(m.size, bytes.len() as u64);
    assert_eq!(m.hash, amberice::sha256::digest(&bytes));
    assert_eq!(m.title, "hello.swl");
    assert!(m.tags.is_empty());
    assert!(m.created.ends_with('Z'));
    assert_eq!(m.created, m.modified);
    drop(db);
    cleanup(&path);
}

#[tokio::test]
async fn insert_with_keeps_explicit_meta_and_indexes_tags() {
    let path = db_path("insert_with");
    let db = Store::open(&path).await.unwrap();
    let doc = Doc::new(b"not an ambr, still fine".to_vec());
    let meta = Meta {
        format: "plain".into(),
        title: "自定义标题".into(),
        tags: vec!["beta".into(), "alpha".into(), "beta".into()],
        created: "2026-11-18T00:00:00Z".into(),
        modified: "2026-11-18T01:00:00Z".into(),
        ..Default::default()
    };
    let id = db.insert_with("assets/raw.bin", &doc, &meta).await.unwrap();

    let got = db.meta("assets/raw.bin").await.unwrap().unwrap();
    assert_eq!(got.format, "plain");
    assert_eq!(got.title, "自定义标题");
    assert_eq!(got.tags, ["alpha", "beta"]);
    assert_eq!(got.created, "2026-11-18T00:00:00Z");
    assert_eq!(got.modified, "2026-11-18T01:00:00Z");
    assert_eq!(got.size, doc.bytes().len() as u64);
    assert_eq!(got.hash, amberice::sha256::digest(doc.bytes()));
    assert_eq!(db.find_by_tag("alpha").await.unwrap(), vec![id]);
    assert_eq!(db.find_by_tag("beta").await.unwrap(), vec![id]);
    assert!(db.find_by_tag("nope").await.unwrap().is_empty());
    drop(db);
    cleanup(&path);
}

#[tokio::test]
async fn prefix_list_returns_metadata_only() {
    let path = db_path("prefix");
    let db = Store::open(&path).await.unwrap();
    for p in ["rooms/2026/a.ambr", "rooms/2026/b.swl", "rooms/2027/c.swl", "rules/r1.swl"] {
        db.insert(p, &Doc::new(b"x".to_vec())).await.unwrap();
    }
    let all = db.list("").await.unwrap();
    assert_eq!(all.len(), 4, "空前缀列全部");

    let y2026 = db.list("rooms/2026/").await.unwrap();
    let paths: Vec<&str> = y2026.iter().map(|e| e.path.as_str()).collect();
    assert_eq!(paths, ["rooms/2026/a.ambr", "rooms/2026/b.swl"], "严格前缀 + 升序");
    assert_eq!(y2026[0].meta.title, "a.ambr", "只含元数据，不含 body");

    let one = db.list("rooms/2026/a").await.unwrap();
    assert_eq!(one.len(), 1, "前缀按整串严格匹配，不是按 / 分段");
    assert_eq!(one[0].path, "rooms/2026/a.ambr");
    assert_eq!(db.list("rules/").await.unwrap().len(), 1);
    drop(db);
    cleanup(&path);
}

#[tokio::test]
async fn duplicate_and_invalid_paths_are_rejected() {
    let path = db_path("dup");
    let db = Store::open(&path).await.unwrap();
    db.insert("posts/a.swl", &Doc::new(b"1".to_vec())).await.unwrap();
    let dup = db.insert("posts/a.swl", &Doc::new(b"2".to_vec())).await;
    assert_eq!(dup, Err(Error::DuplicatePath("posts/a.swl".into())));

    for bad in ["", "/a", "a/", "a//b", "a/./b", "a/../b", "a/\0b", "a/\nb"] {
        assert!(matches!(db.insert(bad, &Doc::new(b"x".to_vec())).await, Err(Error::BadInput(_))), "坏路径 {bad:?}");
    }
    drop(db);
    cleanup(&path);
}

#[test]
fn path_and_prefix_validation_rules() {
    for good in ["a", "a/b", "中文 文档.swl", "rooms/2026/hello.swl"] {
        validate_path(good).unwrap();
    }
    for bad in ["", "/a", "a/", "a//b", "a/./b", "a/../b", "a\0b"] {
        assert!(validate_path(bad).is_err(), "坏路径 {bad:?}");
    }
    assert!(validate_prefix("").is_ok());
    assert!(validate_prefix("2026/").is_ok());
    assert!(validate_prefix("rooms/2026/").is_ok());
    for bad in ["/2026/", "/", "rooms//", "rooms/../", "2026/\0"] {
        assert!(validate_prefix(bad).is_err(), "坏前缀 {bad:?}");
    }
}

#[tokio::test]
async fn from_ambr_is_only_a_convenience_entry() {
    assert!(Doc::from_ambr(b"not an ambr".to_vec()).is_err());
    assert!(validate_ambr(b"nope").is_err());
    let doc = Doc::from_ambr(ambr_bytes(9)).unwrap();
    assert_eq!(doc.bytes(), ambr_bytes(9).as_slice());
}

// 证明预留接口可用：泛型调用方不绑定具体后端。
async fn count_docs<B: Backend>(db: &Store<B>) -> usize {
    db.list("").await.unwrap().len()
}

#[tokio::test]
async fn store_api_is_backend_generic() {
    let path = db_path("generic");
    let db = Store::open(&path).await.unwrap();
    db.insert("docs/g.swl", &Doc::new(b"g".to_vec())).await.unwrap();
    assert_eq!(count_docs(&db).await, 1);
    drop(db);
    cleanup(&path);
}

#[tokio::test]
async fn delete_by_path_clears_row_and_tag_index() {
    let path = db_path("delete");
    let db = Store::open(&path).await.unwrap();
    let meta = Meta { tags: vec!["x".into()], ..Default::default() };
    db.insert_with("posts/c.swl", &Doc::new(b"c".to_vec()), &meta).await.unwrap();

    assert!(db.delete("posts/c.swl").await.unwrap());
    assert!(!db.delete("posts/c.swl").await.unwrap(), "再删返回 false");
    assert!(db.get("posts/c.swl").await.unwrap().is_none());
    assert!(db.meta("posts/c.swl").await.unwrap().is_none());
    assert!(db.find_by_tag("x").await.unwrap().is_empty());
    assert!(db.list("").await.unwrap().is_empty());
    drop(db);
    cleanup(&path);
}

#[test]
fn tags_are_normalized() {
    assert_eq!(normalize_tags(&["z".into(), "a".into(), "z".into(), "".into()]), ["a", "z"]);
}
