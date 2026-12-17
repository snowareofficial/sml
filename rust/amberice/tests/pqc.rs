// SPDX-License-Identifier: MulanPSL-2.0
//! ML-DSA-65（§20 的 0x60）验收：ACVP KAT、双签、负向与边界。
//! 门控：`preserve_order`；签名用例再要 `sign`，PQC 专有用例再要 `sign-pqc`。
#![cfg(feature = "preserve_order")]

#[cfg(feature = "sign-pqc")]
#[path = "pqc/kat_data.rs"]
mod kat_data;

#[allow(unused_imports)]
use amberice::layer::{self, Layer, PqcPublicKey, SigEntry, Trailer};
#[cfg(feature = "sign")]
use amberice::KeyPair;
use amberice::{HashAlgo, Map, Value};

const ALGO: HashAlgo = HashAlgo::Sha256;
#[cfg(feature = "sign-pqc")]
const ED: u8 = 0x40;
const PQC: u8 = 0x60;
const PQC_PK_LEN: usize = 1952;
const PQC_SIG_LEN: usize = 3309;

fn hex(d: &[u8]) -> String {
    d.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(feature = "sign-pqc")]
fn unhex(s: &str) -> Vec<u8> {
    assert!(s.len().is_multiple_of(2) && s.is_ascii());
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).expect("hex"))
        .collect()
}

fn cv(v: &Value) -> amberice::CanonicalValue {
    amberice::CanonicalValue::try_from(v).expect("ordered")
}

fn doc() -> Value {
    let mut m = Map::ordered();
    m.insert("k".to_string(), Value::Int(1));
    Value::Object(m)
}

fn base() -> Vec<u8> {
    amberice::dump(&cv(&doc())).unwrap()
}

#[cfg(feature = "sign-pqc")]
fn base_prefix(file: &[u8]) -> usize {
    layer::base_prefix_len(file).unwrap()
}

/// Rewrite the single last layer body (sig is excluded from `signed_text`, so Ed25519 stays valid).
#[cfg(feature = "sign-pqc")]
fn replace_last_layer(file: &[u8], value: Value) -> Vec<u8> {
    let t = Trailer::parse(file).expect("trailer");
    let off = t.last_layer_off as usize;
    let prev_off = u64::from_le_bytes(file[off + 4..off + 12].try_into().unwrap());
    let body = value.canonical_bytes().unwrap();
    let mut out = file[..off].to_vec();
    out.extend_from_slice(&(body.len() as u32).to_le_bytes());
    out.extend_from_slice(&prev_off.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&body);
    out.extend_from_slice(
        &Trailer {
            layer_count: t.layer_count,
            last_layer_off: off as u64,
            head_hash: amberice::hash::digest(ALGO, &body).unwrap(),
        }
        .to_bytes(),
    );
    out
}

fn last_layer_value(file: &[u8]) -> Value {
    layer::layers(file).unwrap()[0].to_value(true)
}

#[cfg(feature = "sign-pqc")]
fn mutate_sigs(file: &[u8], f: impl FnOnce(&mut Vec<Value>)) -> Vec<u8> {
    let mut v = last_layer_value(file);
    if let Value::Object(ref mut m) = v {
        if let Some(Value::Array(a)) = m.get_mut("sig") {
            f(a);
        }
    }
    let head = &file[..base_prefix(file)];
    let mut out = head.to_vec();
    let body = v.canonical_bytes().unwrap();
    out.extend_from_slice(&(body.len() as u32).to_le_bytes());
    out.extend_from_slice(&0u64.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&body);
    out.extend_from_slice(
        &Trailer {
            layer_count: 1,
            last_layer_off: head.len() as u64,
            head_hash: amberice::hash::digest(ALGO, &body).unwrap(),
        }
        .to_bytes(),
    );
    out
}

#[cfg(feature = "sign-pqc")]
fn sig_bytes(v: &Value) -> Vec<u8> {
    let Value::Object(m) = v else {
        panic!("sig entry")
    };
    match m.get("bytes") {
        Some(Value::Str(s)) => unhex(s),
        _ => panic!("bytes"),
    }
}

#[cfg(feature = "sign-pqc")]
fn set_sig_bytes(v: &mut Value, bytes: &[u8]) {
    let Value::Object(m) = v else {
        panic!("sig entry")
    };
    m.insert("bytes".to_string(), Value::Str(hex(bytes)));
}

#[cfg(feature = "sign-pqc")]
fn set_sig_algo(v: &mut Value, algo: u8) {
    let Value::Object(m) = v else {
        panic!("sig entry")
    };
    m.insert("algo".to_string(), Value::Int(algo as i64));
}

fn expect_failed(file: &[u8], needle: &str) {
    let r = amberice::verify(file, ALGO).unwrap();
    assert!(!r.ok, "应当验不过：{:?}", r.lines);
    let text = r.lines.join("\n");
    assert!(text.contains(needle), "期望包含 `{needle}`：{text}");
}

#[cfg(feature = "sign-pqc")]
#[test]
fn acvp_known_answer_vectors_keygen_sign_verify() {
    use amberice::{sign_pqc, MlDsaKeyPair};

    // KeyGen: seed → 1952 B public key（ACVP key-gen tcid 26）。
    let seed: [u8; 32] = unhex(kat_data::KEYGEN_SEED).try_into().unwrap();
    let kp = MlDsaKeyPair::from_seed(&seed);
    assert_eq!(kp.public_bytes().len(), PQC_PK_LEN);
    assert_eq!(kp.public_hex().to_ascii_uppercase(), kat_data::KEYGEN_PK);

    // Sign: 确定性 pure ML-DSA / 空 context；ACVP 消息 + 固化输出，
    // 且用 ACVP KeyGen 公钥交叉验证（上游 sig-gen 向量只给 expanded key，无 32 B seed）。
    let msg = unhex(kat_data::SIGN_MSG);
    let sig = kp.sign(&msg).unwrap();
    assert_eq!(sig.len(), PQC_SIG_LEN);
    assert_eq!(hex(&sig).to_ascii_uppercase(), kat_data::SIGN_SIG);
    assert!(sign_pqc::verify(&kp.public_bytes(), &msg, &sig).is_ok());

    // Verify: 用 ACVP KeyGen 公钥验上述确定性签名；篡改则失败。
    // （RustCrypto 的 ACVP sig-ver 向量走 `verify_internal`，与空 context 的 Algorithm 3 不同。）
    let pk = unhex(kat_data::KEYGEN_PK);
    let msg = unhex(kat_data::SIGN_MSG);
    let sig = unhex(kat_data::SIGN_SIG);
    assert!(sign_pqc::verify(&pk, &msg, &sig).is_ok());
    let mut bad = sig.clone();
    bad[17] ^= 0x01;
    assert!(sign_pqc::verify(&pk, &msg, &bad).is_err());
    assert!(sign_pqc::verify(&pk, b"wrong message", &sig).is_err());
    let mut wrong_pk = pk.clone();
    wrong_pk[3] ^= 0x01;
    assert!(sign_pqc::verify(&wrong_pk, &msg, &sig).is_err());
    assert!(sign_pqc::verify(&pk[..1951], &msg, &sig).is_err());
    assert!(sign_pqc::verify(&pk, &msg, &sig[..3308]).is_err());
}

#[cfg(feature = "sign-pqc")]
#[test]
fn dual_sign_roundtrip_has_fixed_order_and_unchanged_prefix() {
    use amberice::MlDsaKeyPair;

    let b = base();
    let ed = KeyPair::from_seed(&[1u8; 32]);
    let pq = MlDsaKeyPair::from_seed(&[2u8; 32]);
    let f = amberice::append_layer_dual(&b, &ed, &pq, None, None, ALGO).unwrap();

    let r = amberice::verify(&f, ALGO).unwrap();
    assert!(r.ok, "{:?}", r.lines);
    let text = r.lines.join("\n");
    assert!(
        text.contains("0x40 Ed25519") && text.contains("0x60 ML-DSA-65"),
        "{text}"
    );

    let ls = layer::layers(&f).unwrap();
    assert_eq!(ls.len(), 1);
    assert_eq!(
        ls[0].sigs.iter().map(|s| s.algo).collect::<Vec<_>>(),
        vec![ED, PQC]
    );
    assert_eq!(ls[0].author_pqc.len(), 1);
    assert_eq!(ls[0].author_pqc[0].bytes.len(), PQC_PK_LEN);
    assert_eq!(ls[0].sigs[0].bytes.len(), 64);
    assert_eq!(ls[0].sigs[1].bytes.len(), PQC_SIG_LEN);
    assert_eq!(ls[0].author, ed.public_bytes());
    assert_eq!(&f[..b.len()], &b[..], "追加不改旧字节");

    // 结构档照常 ok=true，但必须标明两条算法都没验。
    let chain = layer::verify_chain(&f, ALGO).unwrap();
    assert!(chain.ok, "{:?}", chain.lines);
    let text = chain.lines.join("\n");
    assert!(text.contains("verify_chain 仅结构检查，不验签"), "{text}");
    assert!(text.contains("完整验签请用"), "{text}");
}

/// Ed25519-only 层的完整字节快照：未写 PQC 字段时输出必须逐字节不变。
#[cfg(feature = "sign")]
const ED_ONLY_SNAPSHOT: &str = include_str!("pqc/ed_only_snapshot.txt");

#[cfg(feature = "sign")]
#[test]
fn ed25519_only_layer_writes_no_pqc_field() {
    let b = base();
    let f = amberice::append_layer(&b, &KeyPair::from_seed(&[1u8; 32]), None, None, ALGO).unwrap();
    assert_eq!(
        hex(&f),
        ED_ONLY_SNAPSHOT.trim(),
        "Ed25519-only 字节不得漂移"
    );
    let ls = layer::layers(&f).unwrap();
    assert!(ls[0].author_pqc.is_empty());
    let text = ls[0].to_value(true).canonical_text().unwrap();
    assert!(!text.contains("author_pqc"), "{text}");
    let sigs = last_layer_value(&f);
    assert_eq!(layer::Layer::from_value(&sigs).unwrap().sigs.len(), 1);
    assert!(amberice::verify(&f, ALGO).unwrap().ok);
}

#[cfg(feature = "sign-pqc")]
#[test]
fn dual_signature_mutations_all_fail() {
    use amberice::MlDsaKeyPair;

    let b = base();
    let f = amberice::append_layer_dual(
        &b,
        &KeyPair::from_seed(&[1u8; 32]),
        &MlDsaKeyPair::from_seed(&[2u8; 32]),
        None,
        None,
        ALGO,
    )
    .unwrap();
    assert!(amberice::verify(&f, ALGO).unwrap().ok);

    // 只改 sig 数组（不进 signed_text）⇒ Ed25519 仍通过，失败必来自 PQC 一路。
    type SigCase = (&'static str, &'static str, Box<dyn Fn(&mut Value)>);
    let cases: Vec<SigCase> = vec![
        (
            "truncated",
            "长度不符",
            Box::new(|v: &mut Value| {
                let s = sig_bytes(v);
                set_sig_bytes(v, &s[..s.len() - 1]);
            }),
        ),
        (
            "overlong",
            "长度不符",
            Box::new(|v: &mut Value| {
                let mut s = sig_bytes(v);
                s.push(0);
                set_sig_bytes(v, &s);
            }),
        ),
        (
            "empty",
            "长度不符",
            Box::new(|v: &mut Value| set_sig_bytes(v, b"")),
        ),
        (
            "tampered",
            "验不过",
            Box::new(|v: &mut Value| {
                let mut s = sig_bytes(v);
                s[0] ^= 0x01;
                set_sig_bytes(v, &s);
            }),
        ),
        (
            "unknown-0x61",
            "未实现/预留，明确拒绝",
            Box::new(|v: &mut Value| set_sig_algo(v, 0x61)),
        ),
        (
            "reserved-0x62",
            "未实现/预留，明确拒绝",
            Box::new(|v: &mut Value| set_sig_algo(v, 0x62)),
        ),
        (
            "reserved-0x42",
            "未实现/预留，明确拒绝",
            Box::new(|v: &mut Value| set_sig_algo(v, 0x42)),
        ),
        (
            "reserved-0x33",
            "未实现/预留，明确拒绝",
            Box::new(|v: &mut Value| set_sig_algo(v, 0x33)),
        ),
        (
            "reserved-0x34",
            "未实现/预留，明确拒绝",
            Box::new(|v: &mut Value| set_sig_algo(v, 0x34)),
        ),
    ];
    for (name, needle, change) in cases {
        let bad = mutate_sigs(&f, |a| change(&mut a[1]));
        expect_failed(&bad, needle);
        // 原文件仍通过（ mutation 只落在副本）
        assert!(
            amberice::verify(&f, ALGO).unwrap().ok,
            "{name} 污染了原文件"
        );
    }

    // 同层重复 algo 一律拒绝。
    let dup = mutate_sigs(&f, |a| {
        let pqc = a[1].clone();
        a.push(pqc);
    });
    expect_failed(&dup, "重复");

    // 只缺一路：删掉 0x40 ⇒ 双签不完整。
    let one = mutate_sigs(&f, |a| {
        a.remove(0);
    });
    expect_failed(&one, "双签不完整");

    // 非十六进制：层体解码阶段就拒绝。
    let mut v = last_layer_value(&f);
    if let Value::Object(ref mut m) = v {
        if let Some(Value::Array(a)) = m.get_mut("sig") {
            if let Value::Object(sm) = &mut a[1] {
                sm.insert("bytes".to_string(), Value::Str("zz".to_string()));
            }
        }
    }
    let bad_hex = replace_last_layer(&f, v);
    let r = amberice::verify(&bad_hex, ALGO);
    assert!(r.is_err() || !r.unwrap().ok, "非十六进制必须拒绝");
}

#[cfg(feature = "sign-pqc")]
#[test]
fn dual_signature_each_half_must_pass() {
    use amberice::MlDsaKeyPair;

    let b = base();
    let f = amberice::append_layer_dual(
        &b,
        &KeyPair::from_seed(&[1u8; 32]),
        &MlDsaKeyPair::from_seed(&[2u8; 32]),
        None,
        None,
        ALGO,
    )
    .unwrap();

    // Ed25519 过 + ML-DSA 失败。
    let bad_pqc = mutate_sigs(&f, |a| {
        let mut s = sig_bytes(&a[1]);
        s[5] ^= 0x80;
        set_sig_bytes(&mut a[1], &s);
    });
    expect_failed(&bad_pqc, "0x60 **验不过**");

    // ML-DSA 过 + Ed25519 失败。
    let bad_ed = mutate_sigs(&f, |a| {
        let mut s = sig_bytes(&a[0]);
        s[5] ^= 0x80;
        set_sig_bytes(&mut a[0], &s);
    });
    expect_failed(&bad_ed, "0x40 **验不过**");
}

#[cfg(feature = "sign-pqc")]
#[test]
fn pqc_key_sets_must_match_signatures() {
    use amberice::MlDsaKeyPair;

    let b = base();
    let f = amberice::append_layer_dual(
        &b,
        &KeyPair::from_seed(&[1u8; 32]),
        &MlDsaKeyPair::from_seed(&[2u8; 32]),
        None,
        None,
        ALGO,
    )
    .unwrap();

    // 缺 author_pqc：层体形状变了，Ed 签名也会失效，但必须有一条明确点名 PQC 公钥。
    let mut v = last_layer_value(&f);
    if let Value::Object(ref mut m) = v {
        m.remove("author_pqc");
    }
    let missing = replace_last_layer(&f, v);
    expect_failed(&missing, "author_pqc");

    // 公钥长度不对。
    let mut v = last_layer_value(&f);
    if let Value::Object(ref mut m) = v {
        if let Some(Value::Array(a)) = m.get_mut("author_pqc") {
            if let Value::Object(k) = &mut a[0] {
                k.insert("bytes".to_string(), Value::Str(hex(&[7u8; 16])));
            }
        }
    }
    let short_key = replace_last_layer(&f, v);
    expect_failed(&short_key, "PQC 公钥长度");

    // 公钥与签名不匹配（换成另一把 PQC 公钥）。
    let other = MlDsaKeyPair::from_seed(&[9u8; 32]);
    let mut v = last_layer_value(&f);
    if let Value::Object(ref mut m) = v {
        if let Some(Value::Array(a)) = m.get_mut("author_pqc") {
            if let Value::Object(k) = &mut a[0] {
                k.insert("bytes".to_string(), Value::Str(hex(&other.public_bytes())));
            }
        }
    }
    let mismatch = replace_last_layer(&f, v);
    expect_failed(&mismatch, "0x60 **验不过**");

    // 未知 PQC 公钥算法。
    let mut v = last_layer_value(&f);
    if let Value::Object(ref mut m) = v {
        if let Some(Value::Array(a)) = m.get_mut("author_pqc") {
            if let Value::Object(k) = &mut a[0] {
                k.insert("algo".to_string(), Value::Int(0x61));
            }
        }
    }
    let unknown = replace_last_layer(&f, v);
    expect_failed(&unknown, "author_pqc 算法 0x61");
}

#[cfg(feature = "sign-pqc")]
#[test]
fn pqc_key_change_needs_delegation_v2() {
    use amberice::MlDsaKeyPair;

    let b = base();
    let a_ed = KeyPair::from_seed(&[1u8; 32]);
    let a_pq = MlDsaKeyPair::from_seed(&[2u8; 32]);
    let v0 = amberice::append_layer_dual(&b, &a_ed, &a_pq, None, None, ALGO).unwrap();

    let b_ed = KeyPair::from_seed(&[3u8; 32]);
    let b_pq = MlDsaKeyPair::from_seed(&[4u8; 32]);
    // 写端先拦：即使给了 Ed25519 delegation，也不让换钥层落盘。
    let d = a_ed.delegate(&b_ed.public_bytes(), 1);
    let e =
        amberice::append_layer_dual(&v0, &b_ed, &b_pq, None, Some(d.clone()), ALGO).unwrap_err();
    assert!(e.to_string().contains("delegation v2"), "{e}");

    // 验签端仍守一道：手工伪造第 1 层换钥（含 Ed25519 delegation）也必须报 delegation v2。
    let v1 = amberice::append_layer_dual(&v0, &a_ed, &a_pq, None, None, ALGO).unwrap();
    let mut v = layer::layers(&v1).unwrap()[1].to_value(true);
    if let Value::Object(ref mut m) = v {
        m.insert("author".to_string(), Value::Str(hex(&b_ed.public_bytes())));
        if let Some(Value::Array(a)) = m.get_mut("author_pqc") {
            if let Value::Object(k) = &mut a[0] {
                k.insert("bytes".to_string(), Value::Str(hex(&b_pq.public_bytes())));
            }
        }
        let mut dm = Map::ordered();
        dm.insert("from".to_string(), Value::Str(hex(&d.from)));
        dm.insert("max_index".to_string(), Value::Int(d.max_index as i64));
        dm.insert("sig".to_string(), Value::Str(hex(&d.sig)));
        m.insert("delegation".to_string(), Value::Object(dm));
    }
    let forged = replace_last_layer(&v1, v);
    expect_failed(&forged, "delegation v2");
}

#[cfg(feature = "sign-pqc")]
#[test]
fn ed_only_append_to_pqc_chain_is_rejected() {
    use amberice::MlDsaKeyPair;

    let ed = KeyPair::from_seed(&[1u8; 32]);
    let pq = MlDsaKeyPair::from_seed(&[2u8; 32]);
    let dual = amberice::append_layer_dual(&base(), &ed, &pq, None, None, ALGO).unwrap();

    let e = amberice::append_layer(&dual, &ed, None, None, ALGO).unwrap_err();
    assert!(matches!(e, amberice::SignError::ChainNeedsDualSign), "{e}");
    assert!(e.to_string().contains("append_layer_dual"), "{e}");
    assert!(
        amberice::verify(&dual, ALGO).unwrap().ok,
        "拒绝追加时不能改动原链"
    );
}

#[cfg(feature = "sign-pqc")]
#[test]
fn dual_append_with_changed_pqc_key_is_rejected() {
    use amberice::MlDsaKeyPair;

    let ed = KeyPair::from_seed(&[1u8; 32]);
    let pq = MlDsaKeyPair::from_seed(&[2u8; 32]);
    let dual = amberice::append_layer_dual(&base(), &ed, &pq, None, None, ALGO).unwrap();
    let other = MlDsaKeyPair::from_seed(&[9u8; 32]);

    let e = amberice::append_layer_dual(&dual, &ed, &other, None, None, ALGO).unwrap_err();
    assert!(
        matches!(e, amberice::SignError::PqcKeyChangeNeedsDelegationV2),
        "{e}"
    );
    assert!(e.to_string().contains("compact_dual"), "{e}");
    assert!(
        amberice::verify(&dual, ALGO).unwrap().ok,
        "拒绝追加时不能改动原链"
    );
}

#[cfg(feature = "sign-pqc")]
#[test]
fn ed_only_chain_upgrade_requires_compact_dual() {
    use amberice::MlDsaKeyPair;

    let ed = KeyPair::from_seed(&[1u8; 32]);
    let pq = MlDsaKeyPair::from_seed(&[2u8; 32]);
    let ed_only = amberice::append_layer(&base(), &ed, None, None, ALGO).unwrap();
    let old_head = layer::chain_head(&ed_only, ALGO).unwrap().unwrap();
    assert!(amberice::verify(&ed_only, ALGO).unwrap().ok);

    let e = amberice::append_layer_dual(&ed_only, &ed, &pq, None, None, ALGO).unwrap_err();
    assert!(e.to_string().contains("compact_dual"), "{e}");
    assert_eq!(layer::layers(&ed_only).unwrap().len(), 1, "被拒时不得落盘");

    let migrated = amberice::compact_dual(&ed_only, &ed, &pq, ALGO).unwrap();
    let report = amberice::verify(&migrated, ALGO).unwrap();
    assert!(report.ok, "{:?}", report.lines);
    let ls = layer::layers(&migrated).unwrap();
    assert_eq!(ls.len(), 1, "compact 重写为 1 层");
    assert_eq!(
        ls[0].sigs.iter().map(|s| s.algo).collect::<Vec<_>>(),
        vec![ED, PQC]
    );
    let new_head = layer::chain_head(&migrated, ALGO).unwrap().unwrap();
    assert_ne!(old_head, new_head, "重写换了基文档，链头必须变");
    assert!(
        !amberice::verify_trusted(&migrated, ALGO, &old_head)
            .unwrap()
            .ok
    );
    assert!(
        amberice::verify_trusted(&migrated, ALGO, &new_head)
            .unwrap()
            .ok
    );
}

#[cfg(feature = "sign-pqc")]
#[test]
fn pqc_chain_never_downgrades_on_compact_and_checked_append() {
    use amberice::MlDsaKeyPair;

    let b = base();
    let ed = KeyPair::from_seed(&[1u8; 32]);
    let pq = MlDsaKeyPair::from_seed(&[2u8; 32]);
    let f = amberice::append_layer_dual(&b, &ed, &pq, None, None, ALGO).unwrap();

    let e = amberice::compact(&f, &ed, ALGO).unwrap_err();
    assert!(e.to_string().contains("双密钥"), "{e}");
    let merged = amberice::compact_dual(&f, &ed, &pq, ALGO).unwrap();
    assert!(amberice::verify(&merged, ALGO).unwrap().ok);

    let head = layer::chain_head(&f, ALGO).unwrap().unwrap();
    let wrong = [0xAAu8; 32];
    assert!(matches!(
        amberice::append_layer_dual_checked(&f, &ed, &pq, None, None, ALGO, &wrong),
        Err(amberice::SignError::AppendConflict { .. })
    ));
    assert!(amberice::append_layer_dual_checked(&f, &ed, &pq, None, None, ALGO, &head).is_ok());
}

#[cfg(all(feature = "sign-pqc", feature = "std"))]
#[test]
fn from_seed_hex_and_determinism() {
    use amberice::MlDsaKeyPair;

    let kp = MlDsaKeyPair::from_seed(&[7u8; 32]);
    assert_eq!(
        MlDsaKeyPair::from_seed_hex(&kp.seed_hex())
            .unwrap()
            .public_hex(),
        kp.public_hex()
    );
    let a = amberice::append_layer_dual(
        &base(),
        &KeyPair::from_seed(&[1u8; 32]),
        &kp,
        None,
        None,
        ALGO,
    )
    .unwrap();
    let b = amberice::append_layer_dual(
        &base(),
        &KeyPair::from_seed(&[1u8; 32]),
        &kp,
        None,
        None,
        ALGO,
    )
    .unwrap();
    assert_eq!(a, b, "确定性签名：同种子同内容必须同字节");
}

/// debug 档 CLI 子进程冒烟：栈溢出在 Windows 上可能直接 abort，必须另起进程观察。
#[cfg(all(feature = "std", feature = "sign-pqc"))]
#[test]
fn cli_debug_smoke_pqc_does_not_overflow_stack() {
    use std::process::Command;
    use std::time::{SystemTime, UNIX_EPOCH};

    let bin = env!("CARGO_BIN_EXE_amberice");
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("amberice-pqc-cli-{}-{nanos}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("temp dir");
    let key = dir.join("key.txt");
    let base = dir.join("base.ambr");
    std::fs::write(&base, amberice::dump(&cv(&doc())).expect("dump")).expect("write base");

    let run = |args: &[&str]| -> String {
        let out = Command::new(bin)
            .args(args)
            .output()
            .expect("spawn amberice");
        let text = format!(
            "{}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        assert!(
            !text.contains("overflowed its stack"),
            "栈溢出：{args:?}\n{text}"
        );
        assert!(out.status.success(), "命令失败 {args:?}\n{text}");
        text
    };
    let k = key.to_str().expect("utf8");
    let f = base.to_str().expect("utf8");

    run(&["keygen", "--pqc", "--out", k]);
    assert!(std::fs::read_to_string(&key)
        .expect("key")
        .contains("pqc_seed:"));
    assert!(run(&["sign", f, "--seed", k, "--pqc"]).contains("已追加 1 层"));
    let verified = run(&["verify", f]);
    assert!(
        verified.contains("0x40 Ed25519") && verified.contains("0x60 ML-DSA-65"),
        "{verified}"
    );
    assert!(verified.contains("全部通过"), "{verified}");
    assert!(run(&["compact", f, "--seed", k, "--pqc-seed", k]).contains("已合并"));
    let verified_again = run(&["verify", f]);
    assert!(verified_again.contains("全部通过"), "{verified_again}");
    assert!(run(&["tree", f]).contains("[0x40 0x60]"));

    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(all(feature = "sign", not(feature = "sign-pqc")))]
#[test]
fn sign_only_build_rejects_0x60_explicitly() {
    // 没有 ml-dsa 也能构造「形状合法」的 0x60 层：签名内容不重要，验签必须先拒算法。
    let b = base();
    let mut l = Layer::new(0, [0u8; 32], [1u8; 32], layer::base_hash(&b, ALGO).unwrap());
    l.author_pqc = vec![PqcPublicKey {
        algo: PQC,
        bytes: vec![0u8; PQC_PK_LEN],
    }];
    l.sigs = vec![SigEntry {
        algo: PQC,
        bytes: vec![0u8; PQC_SIG_LEN],
    }];
    let body = l.canonical_bytes().unwrap();
    let mut f = b.clone();
    f.extend_from_slice(&(body.len() as u32).to_le_bytes());
    f.extend_from_slice(&0u64.to_le_bytes());
    f.extend_from_slice(&0u32.to_le_bytes());
    f.extend_from_slice(&body);
    f.extend_from_slice(
        &Trailer {
            layer_count: 1,
            last_layer_off: b.len() as u64,
            head_hash: amberice::hash::digest(ALGO, &body).unwrap(),
        }
        .to_bytes(),
    );
    expect_failed(&f, "未实现");

    // verify_chain 仍只判结构：0x60 不因「未实现」变成结构错，但必须写明未验签。
    let chain = layer::verify_chain(&f, ALGO).unwrap();
    assert!(chain.ok, "{:?}", chain.lines);
    assert!(
        chain.lines.join("\n").contains("本构建未实现，未验签"),
        "{:?}",
        chain.lines
    );
}

#[cfg(not(feature = "sign"))]
#[test]
fn no_sign_build_reports_and_rejects_reserved_algorithm() {
    let b = base();
    let mut l = Layer::new(0, [0u8; 32], [1u8; 32], layer::base_hash(&b, ALGO).unwrap());
    l.sigs = vec![SigEntry {
        algo: 0x61,
        bytes: vec![0u8; PQC_SIG_LEN],
    }];
    let body = l.canonical_bytes().unwrap();
    let mut f = b.clone();
    f.extend_from_slice(&(body.len() as u32).to_le_bytes());
    f.extend_from_slice(&0u64.to_le_bytes());
    f.extend_from_slice(&0u32.to_le_bytes());
    f.extend_from_slice(&body);
    f.extend_from_slice(
        &Trailer {
            layer_count: 1,
            last_layer_off: b.len() as u64,
            head_hash: amberice::hash::digest(ALGO, &body).unwrap(),
        }
        .to_bytes(),
    );
    let r = layer::verify_chain(&f, ALGO).unwrap();
    assert!(!r.ok);
    assert!(r.lines.join("\n").contains("0x61"), "{:?}", r.lines);
}
