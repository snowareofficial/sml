// SPDX-License-Identifier: MulanPSL-2.0
//! `USER`（`0xF0`）扩展段：打包可带、`info` 可看、默认不写。

use amberice::container::{UserSegment, SEG_USER};

fn opts_with_pkg() -> amberice::DumpOptions {
    let mut opts = amberice::DumpOptions::default();
    opts.user_segments.push(UserSegment {
        seg_id: SEG_USER,
        submagic: *b"PKG\0",
        version: 1,
        payload: b"name: api-docs\nversion: 1.0.0\nentry: api-docs.smlex\n".to_vec(),
    });
    opts
}

#[test]
fn user_segment_is_written_and_reported() {
    let bytes = amberice::pack_with(
        &[("api-docs.smlex", b"name: api-docs\nchecks: []\n")],
        &opts_with_pkg(),
    )
    .unwrap();

    let info = amberice::info(&bytes).unwrap();
    assert_eq!(
        info.segments
            .iter()
            .filter(|s| s.header.seg_id == SEG_USER)
            .count(),
        1,
        "应当恰好写一个 USER 段"
    );

    let lines = amberice::container::info_lines("pkg.ambr", &bytes, &info).unwrap();
    let joined = lines.join("\n");
    assert!(joined.contains("PKG"), "info 没展示 submagic：{joined}");
    assert!(joined.contains("v1"), "info 没展示版本：{joined}");

    // 载荷仍然可读：USER 段不参与 VALUE/EMBED 语义。
    let body = amberice::payload(&bytes, "api-docs.smlex").unwrap();
    assert_eq!(&*body, b"name: api-docs\nchecks: []\n");
}

#[test]
fn no_user_segment_by_default() {
    let bytes = amberice::pack_with(&[("a", b"x")], &amberice::DumpOptions::default()).unwrap();
    let info = amberice::info(&bytes).unwrap();
    assert!(
        info.segments.iter().all(|s| s.header.seg_id != SEG_USER),
        "默认不应写 USER 段（否则旧文件字节会变）"
    );
}

#[test]
fn user_segments_roundtrip() {
    let mut opts = amberice::DumpOptions::default();
    let expected = vec![
        UserSegment {
            seg_id: SEG_USER,
            submagic: *b"PKG\0",
            version: 2,
            payload: b"name: api-docs\n".to_vec(),
        },
        UserSegment {
            seg_id: 0xF1,
            submagic: *b"PTCH",
            version: 3,
            payload: vec![0x00, 0x01, 0xFF],
        },
    ];
    opts.user_segments = expected.clone();

    let bytes = amberice::pack_with(&[("a", b"x")], &opts).unwrap();
    let read_back = amberice::user_segments(&bytes).unwrap();
    assert_eq!(read_back, expected);
}

#[test]
fn user_segments_empty_when_none() {
    let bytes = amberice::pack_with(&[("a", b"x")], &amberice::DumpOptions::default()).unwrap();
    assert!(amberice::user_segments(&bytes).unwrap().is_empty());
}

#[test]
fn user_ube_is_registered_but_pruned_and_load_refuses() {
    let mut opts = amberice::DumpOptions {
        caps_required: vec!["user.ube".into()],
        ..amberice::DumpOptions::default()
    };
    let expected = UserSegment {
        seg_id: SEG_USER,
        submagic: *b"UBE\0",
        version: 1,
        payload: b"name: api-docs\n".to_vec(),
    };
    opts.user_segments.push(expected.clone());

    let bytes = amberice::pack_with(&[("a", b"x")], &opts).unwrap();
    let manifest = amberice::container::manifest_of(&bytes).unwrap();
    let registry = amberice::CapabilityRegistry::current();
    let verdict = amberice::check_caps_against(&manifest, &registry.known);

    let status = verdict
        .entries
        .iter()
        .find(|(name, _)| name == "user.ube")
        .map(|(_, s)| *s);
    assert_eq!(
        status,
        Some(amberice::CapStatus::Pruned),
        "已登记但本构建不处理"
    );
    assert!(verdict.missing_required.iter().any(|n| n == "user.ube"));

    let err = amberice::load(&bytes).unwrap_err();
    assert_eq!(err.kind(), "missing-capability", "{err}");

    // 即使 load 拒收，USER 段载荷仍能用读端 API 取出。
    let read_back = amberice::user_segments(&bytes).unwrap();
    assert_eq!(read_back, vec![expected]);
}
