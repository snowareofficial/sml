// SPDX-License-Identifier: MulanPSL-2.0
//! Signing and verification (T4 / §21.1) — only compiled with the `sign` feature.
//! 签名与验签（T4 / §21.1）—— 只在 `sign` feature 下编译。
//!
//! # 为什么这两个 crate 可以进来（用户 2026-11-04 批准「可以引入」，但要求避开热点）
//!
//! 台账（RustSec 实测，2026-11-05 查）：
//!
//! | crate | 公告 | 处置 |
//! |---|---|---|
//! | `ed25519-dalek` | RUSTSEC-2022-0093（双公钥签名预言机），1.0.1 起修复 | 用 **3.0**，历史只有这一条 |
//! | `curve25519-dalek`（间接） | RUSTSEC-2024-0344（标量减法时序可变），**>= 4.1.3** 修复 | 随 ed25519-dalek 3.0 带 5.x，已越过修复点 |
//! | `getrandom` | 无公告页 | 仅 keygen 取熵 |
//!
//! 被**排除**的（同期更热）：`ring`（RUSTSEC-2025-0010 直接标 unmaintained）、
//! `ruzstd`（2026-10-13 HIGH 解压炸弹）、`zstd` 绑定（2026-10-26 三条新公告）——
//! 后者属 T5，等冷却再定。
//! ｜ Chosen: ed25519-dalek 3.0 + getrandom. Excluded: ring (unmaintained), ruzstd/zstd (fresh advisories).
//!
//! # 签名对象
//!
//! `canonical_text(layer 去掉 sig)`（见 [`crate::layer`] 的模块头）。
//! 用 `verify_strict`：拒绝非规范编码与小阶公钥 —— 宁可拒一个合法签名的边界情况，
//! 也不放过一个可塑性（malleability）问题。

use crate::prelude::*;

use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};

use crate::hash::HashAlgo;
use crate::layer::{self, Delegation, Layer, LayerError, PqcPublicKey, SigEntry};
use sml_value::Value;

#[cfg(feature = "sign-pqc")]
use crate::sign_pqc::{self, MlDsaKeyPair};

/// §20 algorithm id for Ed25519 — the default and always-available signature algorithm.
/// §20 的 Ed25519 编号 —— 默认且始终可用的签名算法。
pub const ED25519: u8 = 0x40;

/// §20 algorithm id for ML-DSA-65 (FIPS 204); only built with `sign-pqc`.
/// §20 的 ML-DSA-65 编号；仅 `sign-pqc` 构建实现。
pub const ML_DSA_65: u8 = 0x60;
/// Encoded ML-DSA-65 public key length ｜ ML-DSA-65 公钥长度。
pub const ML_DSA_65_PUBLIC_LEN: usize = 1952;
/// Encoded ML-DSA-65 signature length ｜ ML-DSA-65 签名长度。
pub const ML_DSA_65_SIGNATURE_LEN: usize = 3309;

/// A signing key (Ed25519 seed + derived public key). ｜ 一把签名密钥。
pub struct KeyPair {
    signing: SigningKey,
}

impl KeyPair {
    /// From a 32-byte seed given as 64 hex chars. ｜ 从 64 位十六进制的 32 B 种子构造。
    pub fn from_seed_hex(seed_hex: &str) -> Result<KeyPair, SignError> {
        let seed = from_hex(seed_hex).ok_or(SignError::BadSeed)?;
        if seed.len() != 32 {
            return Err(SignError::BadSeed);
        }
        let mut arr = [0u8; 32];
        arr.copy_from_slice(&seed);
        Ok(KeyPair {
            signing: SigningKey::from_bytes(&arr),
        })
    }

    /// From 32 raw seed bytes. ｜ 从 32 B 种子构造。
    pub fn from_seed(seed: &[u8; 32]) -> KeyPair {
        KeyPair {
            signing: SigningKey::from_bytes(seed),
        }
    }

    /// Generate a fresh key using OS entropy (D41: 熵只进一次性标识).
    /// 用 OS 熵生成新密钥（D41：熵只进一次性标识）。
    ///
    /// 只在 `std` 档存在：no_std 没有熵源，用 [`KeyPair::from_seed`]
    /// 从调用方自己的熵（硬件 TRNG / 预置种子）派生。
    /// ｜ std tier only; no_std callers derive from their own entropy via `from_seed`.
    #[cfg(feature = "std")]
    pub fn generate() -> Result<KeyPair, SignError> {
        let mut seed = [0u8; 32];
        getrandom::fill(&mut seed).map_err(|e| SignError::NoEntropy(format!("{e}")))?;
        Ok(KeyPair::from_seed(&seed))
    }

    /// Seed as 64 hex chars (writing it out is the caller's risk to take).
    /// 种子（64 位十六进制）；把它写出去的风险由调用方承担。
    pub fn seed_hex(&self) -> String {
        hex(&self.signing.to_bytes())
    }

    /// Public key as 64 hex chars. ｜ 公钥（64 位十六进制）。
    pub fn public_hex(&self) -> String {
        hex(&self.signing.verifying_key().to_bytes())
    }

    /// Raw public key bytes. ｜ 原始公钥字节。
    pub fn public_bytes(&self) -> [u8; 32] {
        self.signing.verifying_key().to_bytes()
    }

    /// Sign the delegation text (D16: 由**前一个作者**签).
    /// 签一份换钥授权文本（D16：由前一个作者签）。
    pub fn delegate(&self, to: &[u8; 32], max_index: u32) -> Delegation {
        let text = layer::delegation_text(&self.public_bytes(), to, max_index);
        let sig = self.signing.sign(text.as_bytes());
        Delegation {
            from: self.public_bytes(),
            max_index,
            sig: sig.to_bytes().to_vec(),
        }
    }
}

/// Append one signed layer to `bytes` (the whole append path: layer + trailer).
/// 追加一个已签名的层（层记录 + 新 Trailer）。
///
/// **不改旧字节**：新层与 Trailer 都写在原文件末尾之后；旧 Trailer 变成中间字节，
/// 读者只认 EOF 往前 64 B 的那个。
/// Append-only: new layer + trailer go after EOF; the old trailer becomes interior bytes.
/// Append **only if the chain head is still what the writer saw** (D20: 多读一写).
/// 只有在「链头还是写者上次看到的那一个」时才追加（D20）。
///
/// 这是**乐观并发控制**，不是 OS 文件锁：调用方先记住 `layer::chain_head`，做完自己的事再
/// 带着它回来追加。若期间别人追加过，链头必变 ⇒ 后者拿到一个明确的 `AppendConflict`，
/// 而不是把自己的层悄悄挂到别人后面（那样 `prev_hash` 虽然对，但语义上覆盖了别人的意图）。
///
/// 未签名文件没有链头，按约定用**全 0**（与首层 `prev_hash` 的约定一致）。
/// ｜ Optimistic, not an OS lock: pass the head you read; unsigned files use all-zero.
pub fn append_layer_checked(
    bytes: &[u8],
    key: &KeyPair,
    patch: Option<Value>,
    delegation: Option<Delegation>,
    algo: HashAlgo,
    expected_head: &[u8; 32],
) -> Result<Vec<u8>, SignError> {
    let actual = layer::chain_head(bytes, algo)
        .map_err(SignError::Layer)?
        .unwrap_or([0u8; 32]);
    if actual != *expected_head {
        return Err(SignError::AppendConflict {
            expected: *expected_head,
            actual,
        });
    }
    append_layer(bytes, key, patch, delegation, algo)
}

/// Merge every layer into a fresh base document and **sign it again** (D8 的唯一例外).
/// 把所有层合并进一份新的基文档并**重新签名**（D8 的唯一例外）。
///
/// 步骤：读当前值（base + 各层补丁）→ `dump` 成全新的基文件 → 签第 0 层（无补丁）。
/// 于是历史被丢弃（这是调用方明确要求的），而「追加不改旧字节」的不变量 3 只在本次
/// **整体重写**时被有意打破 —— 旧签名随之作废，这正是它必须重签的原因。
///
/// 用 `--trust` 钉过旧链头的调用方会在 compact 后收到 `head 不符`：这是**正确**的，
/// compact 换了链条，应当重新建立锚点。
/// ｜ History is intentionally dropped; any old `--trust` anchor must be re-established.
pub fn compact(bytes: &[u8], key: &KeyPair, algo: HashAlgo) -> Result<Vec<u8>, SignError> {
    reject_pqc_without_dual_key(bytes)?;
    let current = crate::load(bytes).map_err(SignError::Container)?;
    // `load` 的对象来自 canonical 解码（键序即源序），转换不会失败；
    // 但按类型来走，失败也只是把 CanonicalError 如实上抛。
    let cv = sml_value::CanonicalValue::try_from(current)?;
    let fresh = crate::dump(&cv).map_err(SignError::Container)?;
    append_layer(&fresh, key, None, None, algo)
}

/// `compact` with both keys, for chains that carry `0x60` signatures (§20).
/// 含 0x60 签名的链必须用双密钥重签，禁止静默降级为 Ed25519。
#[cfg(feature = "sign-pqc")]
pub fn compact_dual(
    bytes: &[u8],
    key: &KeyPair,
    pqc: &MlDsaKeyPair,
    algo: HashAlgo,
) -> Result<Vec<u8>, SignError> {
    let current = crate::load(bytes).map_err(SignError::Container)?;
    let cv = sml_value::CanonicalValue::try_from(current)?;
    let fresh = crate::dump(&cv).map_err(SignError::Container)?;
    append_layer_dual(&fresh, key, pqc, None, None, algo)
}

fn reject_pqc_without_dual_key(bytes: &[u8]) -> Result<(), SignError> {
    let all = layer::layers(bytes).map_err(SignError::Layer)?;
    if all
        .iter()
        .any(|l| l.sigs.iter().any(|s| s.algo == ML_DSA_65))
    {
        return Err(SignError::CompactNeedsDualKey);
    }
    Ok(())
}

/// Append an Ed25519-only signed layer (unchanged byte output). ｜ 追加 Ed25519-only 层。
pub fn append_layer(
    bytes: &[u8],
    key: &KeyPair,
    patch: Option<Value>,
    delegation: Option<Delegation>,
    algo: HashAlgo,
) -> Result<Vec<u8>, SignError> {
    append_layer_with(
        bytes,
        key.public_bytes(),
        Vec::new(),
        patch,
        delegation,
        algo,
        |text| {
            let sig = key.signing.sign(text.as_bytes());
            Ok(vec![SigEntry {
                algo: ED25519,
                bytes: sig.to_bytes().to_vec(),
            }])
        },
    )
}

/// Append a dual-signed layer: `[0x40, 0x60]` in that fixed order (§20 / D36).
/// 追加双签层：签名数组固定 `[0x40, 0x60]`。
#[cfg(feature = "sign-pqc")]
pub fn append_layer_dual(
    bytes: &[u8],
    key: &KeyPair,
    pqc: &MlDsaKeyPair,
    patch: Option<Value>,
    delegation: Option<Delegation>,
    algo: HashAlgo,
) -> Result<Vec<u8>, SignError> {
    append_layer_with(
        bytes,
        key.public_bytes(),
        vec![PqcPublicKey {
            algo: ML_DSA_65,
            bytes: pqc.public_bytes().to_vec(),
        }],
        patch,
        delegation,
        algo,
        |text| {
            let ed = key.signing.sign(text.as_bytes());
            Ok(vec![
                SigEntry {
                    algo: ED25519,
                    bytes: ed.to_bytes().to_vec(),
                },
                SigEntry {
                    algo: ML_DSA_65,
                    bytes: pqc.sign(text.as_bytes())?,
                },
            ])
        },
    )
}

/// Dual-sign variant of [`append_layer_checked`] (D20 optimistic lock). ｜ 双签 + 链头冲突检测。
#[cfg(feature = "sign-pqc")]
pub fn append_layer_dual_checked(
    bytes: &[u8],
    key: &KeyPair,
    pqc: &MlDsaKeyPair,
    patch: Option<Value>,
    delegation: Option<Delegation>,
    algo: HashAlgo,
    expected_head: &[u8; 32],
) -> Result<Vec<u8>, SignError> {
    let actual = layer::chain_head(bytes, algo)
        .map_err(SignError::Layer)?
        .unwrap_or([0u8; 32]);
    if actual != *expected_head {
        return Err(SignError::AppendConflict {
            expected: *expected_head,
            actual,
        });
    }
    append_layer_dual(bytes, key, pqc, patch, delegation, algo)
}

/// 写端前置校验：不让「写成功但 `verify` 必失败」的链落盘。
///
/// 含 0x60 的链不能用 Ed25519-only 层追加；双签换钥本批不支持，必须走
/// `compact_dual` 重写（§21.1b F）。｜ Fail before writing, not at verify time.
fn validate_append_chain_state(
    existing: &[Layer],
    author: &[u8; 32],
    author_pqc: &[PqcPublicKey],
) -> Result<(), SignError> {
    let chain_has_pqc = existing.iter().any(|l| {
        l.sigs.iter().any(|s| s.algo == ML_DSA_65)
            || l.author_pqc.iter().any(|k| k.algo == ML_DSA_65)
    });
    if author_pqc.is_empty() {
        return if chain_has_pqc {
            Err(SignError::ChainNeedsDualSign)
        } else {
            Ok(())
        };
    }
    if let Some(prev) = existing.last() {
        if prev.author != *author || prev.author_pqc != author_pqc {
            return Err(SignError::PqcKeyChangeNeedsDelegationV2);
        }
    }
    Ok(())
}

/// Shared append path; the Ed25519-only call passes an empty PQC key set.
/// 共用追加路径；Ed25519-only 传入空的 PQC 公钥集合。
fn append_layer_with<F>(
    bytes: &[u8],
    author: [u8; 32],
    author_pqc: Vec<PqcPublicKey>,
    patch: Option<Value>,
    delegation: Option<Delegation>,
    algo: HashAlgo,
    sign_layer: F,
) -> Result<Vec<u8>, SignError>
where
    F: FnOnce(&str) -> Result<Vec<SigEntry>, SignError>,
{
    let existing = layer::layers(bytes).map_err(SignError::Layer)?;
    validate_append_chain_state(&existing, &author, &author_pqc)?;
    let old_trailer = layer::Trailer::parse(bytes);

    let prev_hash = match existing.last() {
        Some(l) => head_hash(l, algo)?,
        None => [0u8; 32],
    };
    let index = existing.len() as u32;
    // 基文档摘要：从**当前文件**算，写进层并进入签名文本（甲方案）。
    // 追加时基文档不变（只是层区变长），所以后续各层记的是同一个值。
    let base = layer::base_hash(bytes, algo).map_err(SignError::Layer)?;
    let mut l = Layer::new(index, prev_hash, author, base);
    l.author_pqc = author_pqc;
    l.patch = patch;
    l.delegation = delegation;

    let text = l.signed_text()?;
    l.sigs = sign_layer(&text)?;

    let body = l.canonical_bytes()?;
    let prev_off = old_trailer.map(|t| t.last_layer_off).unwrap_or(0);
    let new_off = bytes.len() as u64;

    let mut out =
        Vec::with_capacity(bytes.len() + body.len() + layer::LAYER_HEADER_LEN + layer::TRAILER_LEN);
    out.extend_from_slice(bytes);
    out.extend_from_slice(&(body.len() as u32).to_le_bytes());
    out.extend_from_slice(&prev_off.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes()); // reserved
    out.extend_from_slice(&body);

    let trailer = layer::Trailer {
        layer_count: index + 1,
        last_layer_off: new_off,
        head_hash: hash_of(&body, algo)?,
    };
    out.extend_from_slice(&trailer.to_bytes());
    Ok(out)
}

/// `H(whole layer, with sigs)` — what the next layer's `prev_hash` must equal.
/// 整层（含签名）的哈希 —— 下一层 `prev_hash` 必须等于它。
fn head_hash(l: &Layer, algo: HashAlgo) -> Result<[u8; 32], SignError> {
    let body = l.canonical_bytes()?;
    hash_of(&body, algo)
}

fn hash_of(body: &[u8], algo: HashAlgo) -> Result<[u8; 32], SignError> {
    crate::hash::digest(algo, body).map_err(SignError::Hash)
}

/// Verify **and** pin the chain head against an external anchor (D18: 信任根交给调用者).
/// 验签并把链头钉在外部锚点上（D18：信任根交给调用者）。
///
/// 为什么需要它：整条层链可以被**完整剥离**（删掉 Trailer 与所有层记录），文件就退回
/// 「未签名」，而 `verify` 会告诉你「通过（0 层）」。只有记住过一个期望的 head，才能把
/// 「本来就没签」与「签了又被剥掉」分开。这就是 `--trust` 的全部意义。
/// ｜ Without an anchor, “unsigned” and “stripped” look identical — this function is the anchor.
pub fn verify_trusted(
    bytes: &[u8],
    algo: HashAlgo,
    trust: &[u8; 32],
) -> Result<VerifyReport, SignError> {
    verify_trusted_with(bytes, algo, trust, false)
}

/// [`verify_trusted`] with an explicit decision on unsigned layers (D53).
/// 显式决定是否接受未签名层的 [`verify_trusted`]（D53）。
pub fn verify_trusted_with(
    bytes: &[u8],
    algo: HashAlgo,
    trust: &[u8; 32],
    allow_unsigned: bool,
) -> Result<VerifyReport, SignError> {
    let mut report = verify_with(bytes, algo, allow_unsigned)?;
    match crate::layer::chain_head(bytes, algo) {
        Ok(Some(head)) if head == *trust => {
            report
                .lines
                .push("锚点     head 与期望一致（外部锚点，D18）".to_string());
        }
        Ok(Some(head)) => {
            report.ok = false;
            let got: String = head[..8].iter().map(|b| format!("{b:02x}")).collect();
            let want: String = trust[..8].iter().map(|b| format!("{b:02x}")).collect();
            report.lines.push(format!(
                "锚点     head 不符：文件是 {got}…，期望 {want}… —— 层链被改过或被替换"
            ));
        }
        Ok(None) => {
            report.ok = false;
            report.lines.push(
                "锚点     文件里**一层都没有**，而 --trust 给了期望值 —— 层链可能被整个剥离（这条只能靠外部锚点发现）"
                    .to_string(),
            );
        }
        Err(e) => {
            report.ok = false;
            report.lines.push(format!("锚点     算不出链头：{e}"));
        }
    }
    Ok(report)
}

/// Verification report: one line per check, `ok` only when everything passed.
/// 验签报告：一条检查一行，全过才是 `ok`。
#[derive(Debug, Clone)]
pub struct VerifyReport {
    /// Human-readable lines ｜ 逐条结论。
    pub lines: Vec<String>,
    /// `true` only when every check passed ｜ 全过才为 `true`。
    pub ok: bool,
    /// Number of layers ｜ 层数。
    pub layers: usize,
}

/// Verify the whole chain: indexes, `prev_hash` links, trailer head, every signature (D36),
/// and the delegation chain (D16).
/// 验整条链：序号、`prev_hash`、Trailer head、每条签名（D36）、换钥授权链（D16）。
///
/// 时间不进判定（D17）：层里根本没存时间 —— 存了也只展示。
/// Time is not part of the decision (D17); layers carry none.
pub fn verify(bytes: &[u8], algo: HashAlgo) -> Result<VerifyReport, SignError> {
    verify_with(bytes, algo, false)
}

/// [`verify`] with an explicit decision on unsigned layers (D53).
/// 显式决定是否接受未签名层的 [`verify`]（D53）。
///
/// `allow_unsigned = true` only flips **"层没有签名"** from failure to an explicit
/// acknowledgement; every other check (base_hash, links, trailer, signed layers) is unchanged.
/// It does **not** distinguish "never signed" from "signature stripped" — that still needs
/// `--trust` (D18).
/// ｜ 只把「没有签名」从失败改成明确接受；其余检查不变，也仍不能替代 `--trust`。
pub fn verify_with(
    bytes: &[u8],
    algo: HashAlgo,
    allow_unsigned: bool,
) -> Result<VerifyReport, SignError> {
    let all = match layer::layers(bytes) {
        Ok(v) => v,
        Err(e) => {
            return Ok(VerifyReport {
                lines: vec![format!("层链   读不出来：{e}")],
                ok: false,
                layers: 0,
            })
        }
    };
    let mut lines = Vec::new();
    let mut ok = true;

    if all.is_empty() {
        lines.push("层链   没有层（未签名文件）".to_string());
        return Ok(VerifyReport {
            lines,
            ok: true,
            layers: 0,
        });
    }

    // 0) 基文档绑定（§21.1b E）：层里记的 base_hash 必须与当前文件的基文档一致。
    //    即使攻击者没重签也能当场发现「基文档被换」；若他重算了 base_hash，
    //    签名又会因 signed_text 变了而失效 —— 两头都堵死。
    match layer::base_hash(bytes, algo) {
        Ok(want) => {
            for (i, l) in all.iter().enumerate() {
                if l.base_hash != want {
                    ok = false;
                    lines.push(format!(
                        "层#{i}   base_hash 与当前基文档不符 —— 基文档被换过"
                    ));
                }
            }
        }
        Err(e) => {
            ok = false;
            lines.push(format!("基文档   算不出摘要：{e}"));
        }
    }

    // 1) 序号连续 + prev_hash 链接 + 首层 prev_hash 为全 0
    let mut prev_head = [0u8; 32];
    for (i, l) in all.iter().enumerate() {
        if l.index as usize != i {
            ok = false;
            lines.push(format!("层#{i}   序号是 {}，应为 {i}", l.index));
        }
        if l.prev_hash != prev_head {
            ok = false;
            lines.push(format!("层#{i}   prev_hash 与上一层不符（链断了）"));
        }
        prev_head = match head_hash(l, algo) {
            Ok(h) => h,
            Err(e) => {
                ok = false;
                lines.push(format!("层#{i}   算不了哈希：{e}"));
                [0u8; 32]
            }
        };
    }

    // 2) Trailer 的 head_hash 必须等于最后一层
    if let Some(t) = layer::Trailer::parse(bytes) {
        if t.head_hash != prev_head {
            ok = false;
            lines.push("Trailer head_hash 与最后一层不符".to_string());
        }
    }

    // 3) 每条签名都要过（D36：全部通过，不是任一）
    for (i, l) in all.iter().enumerate() {
        if l.sigs.is_empty() {
            if allow_unsigned {
                // 未签名层的 author 是全 0，不能拿去构造 VerifyingKey；先分流。
                lines.push(format!("层#{i}   没有签名（--allow-unsigned：已明确接受）"));
            } else {
                ok = false;
                lines.push(format!("层#{i}   没有签名"));
            }
            continue;
        }
        let text = match l.signed_text() {
            Ok(t) => t,
            Err(e) => {
                ok = false;
                lines.push(format!("层#{i}   可签文本算不出来：{e}"));
                continue;
            }
        };
        // 同层重复 algo 一律拒绝；公钥/签名集合必须一致（D36）。
        let mut seen: Vec<u8> = Vec::new();
        for s in &l.sigs {
            if seen.contains(&s.algo) {
                ok = false;
                lines.push(format!(
                    "层#{i}   签名数组里算法 0x{:02x} 重复，拒绝",
                    s.algo
                ));
            } else {
                seen.push(s.algo);
            }
        }
        let mut pqc_seen: Vec<u8> = Vec::new();
        for k in &l.author_pqc {
            if pqc_seen.contains(&k.algo) {
                ok = false;
                lines.push(format!(
                    "层#{i}   author_pqc 里算法 0x{:02x} 重复，拒绝",
                    k.algo
                ));
            } else {
                pqc_seen.push(k.algo);
            }
            if k.algo != ML_DSA_65 {
                ok = false;
                lines.push(format!(
                    "层#{i}   author_pqc 算法 0x{:02x} 未实现/预留，拒绝",
                    k.algo
                ));
            }
        }
        let has_pqc_sig = l.sigs.iter().any(|s| s.algo == ML_DSA_65);
        let has_pqc_key = l.author_pqc.iter().any(|k| k.algo == ML_DSA_65);
        if has_pqc_sig != has_pqc_key {
            ok = false;
            lines.push(format!(
                "层#{i}   PQC 公钥/签名集合不一致（0x60 签名={has_pqc_sig}，0x60 公钥={has_pqc_key}）"
            ));
        }
        // 双签层的两路都必须出现：0x60 是**附加**签名，不是对 Ed25519 的替换。
        if has_pqc_key && !(l.sigs.iter().any(|s| s.algo == ED25519) && has_pqc_sig) {
            ok = false;
            lines.push(format!(
                "层#{i}   PQC 公钥存在但双签不完整：必须同时有 0x40 与 0x60 两路签名"
            ));
        }

        for (j, s) in l.sigs.iter().enumerate() {
            match s.algo {
                ED25519 => {
                    let arr: [u8; 64] = match s.bytes.as_slice().try_into() {
                        Ok(a) => a,
                        Err(_) => {
                            ok = false;
                            lines.push(format!("层#{i}   签名#{j} 0x40 长度不是 64 B"));
                            continue;
                        }
                    };
                    // 按算法分派后再构造对应验证器（纯 PQC 层不必碰 author）。
                    let vk = match VerifyingKey::from_bytes(&l.author) {
                        Ok(vk) => vk,
                        Err(_) => {
                            ok = false;
                            lines.push(format!("层#{i}   作者公钥非法"));
                            continue;
                        }
                    };
                    match vk.verify_strict(text.as_bytes(), &Signature::from_bytes(&arr)) {
                        Ok(()) => lines.push(format!(
                            "层#{i}   签名#{j} OK（0x40 Ed25519，作者 {}…）",
                            &hex(&l.author)[..8]
                        )),
                        Err(_) => {
                            ok = false;
                            lines.push(format!("层#{i}   签名#{j} 0x40 **验不过**"));
                        }
                    }
                }
                ML_DSA_65 => {
                    #[cfg(feature = "sign-pqc")]
                    {
                        match l.author_pqc.iter().find(|k| k.algo == ML_DSA_65) {
                            Some(k) => {
                                match sign_pqc::verify(&k.bytes, text.as_bytes(), &s.bytes) {
                                    Ok(()) => lines.push(format!(
                                        "层#{i}   签名#{j} OK（0x60 ML-DSA-65，公钥 {}…）",
                                        &hex(&k.bytes)[..8]
                                    )),
                                    Err(e) => {
                                        ok = false;
                                        lines.push(format!(
                                            "层#{i}   签名#{j} 0x60 **验不过**：{e}"
                                        ));
                                    }
                                }
                            }
                            None => {
                                ok = false;
                                lines.push(format!(
                                    "层#{i}   签名#{j} 缺匹配的 author_pqc 0x60 公钥"
                                ));
                            }
                        }
                    }
                    #[cfg(not(feature = "sign-pqc"))]
                    {
                        ok = false;
                        lines.push(format!(
                            "层#{i}   签名#{j} 算法 0x60 ML-DSA-65 未实现（本构建未开 sign-pqc），明确拒绝"
                        ));
                    }
                }
                a => {
                    ok = false;
                    lines.push(format!(
                        "层#{i}   签名#{j} 算法 0x{a:02x} 未实现/预留，明确拒绝"
                    ));
                }
            }
        }
    }

    // 4) 换钥授权链（D16）：作者变了必须有前一位作者的授权，且 j ≤ max_index。
    //    含 0x60 的链暂不支持换钥（delegation v2 未做）：Ed25519 delegation 不得放行。
    let chain_has_pqc = all
        .iter()
        .any(|l| l.sigs.iter().any(|s| s.algo == ML_DSA_65));
    for i in 1..all.len() {
        let prev = &all[i - 1];
        let prev_author = prev.author;
        let cur = &all[i];
        let keys_changed = cur.author != prev_author || cur.author_pqc != prev.author_pqc;
        if chain_has_pqc && keys_changed {
            ok = false;
            lines.push(format!(
                "层#{i}   PQC 换钥需要 delegation v2 / 本构建不支持（author 或 author_pqc 变化）"
            ));
            continue;
        }
        if !keys_changed {
            continue;
        }
        match &cur.delegation {
            None => {
                ok = false;
                lines.push(format!(
                    "层#{i}   换了作者（{}… → {}…）但没有 delegation",
                    &hex(&prev_author)[..8],
                    &hex(&cur.author)[..8]
                ));
            }
            Some(d) => {
                if d.from != prev_author {
                    ok = false;
                    lines.push(format!("层#{i}   delegation 的 from 不是上一位作者"));
                }
                if i as u32 > d.max_index {
                    ok = false;
                    lines.push(format!(
                        "层#{i}   超出 delegation 的 max_index {}",
                        d.max_index
                    ));
                }
                let text = layer::delegation_text(&d.from, &cur.author, d.max_index);
                let verifier = match VerifyingKey::from_bytes(&d.from) {
                    Ok(vk) => vk,
                    Err(_) => {
                        ok = false;
                        lines.push(format!("层#{i}   delegation.from 公钥非法"));
                        continue;
                    }
                };
                let arr: [u8; 64] = match d.sig.as_slice().try_into() {
                    Ok(a) => a,
                    Err(_) => {
                        ok = false;
                        lines.push(format!("层#{i}   delegation 签名长度不是 64 B"));
                        continue;
                    }
                };
                if verifier
                    .verify_strict(text.as_bytes(), &Signature::from_bytes(&arr))
                    .is_ok()
                {
                    lines.push(format!("层#{i}   delegation 有效（≤ max_index {}）", d.max_index));
                } else {
                    ok = false;
                    lines.push(format!("层#{i}   delegation 签名验不过"));
                }
            }
        }
    }

    lines.push(format!(
        "结论     {}（{} 层）",
        if ok { "全部通过" } else { "未通过" },
        all.len()
    ));
    Ok(VerifyReport {
        lines,
        ok,
        layers: all.len(),
    })
}

/// Why signing or verification could not proceed. ｜ 签名/验签进行不下去的原因。
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum SignError {
    /// The seed is not 32 bytes of hex ｜ 种子不是 32 B 的十六进制。
    BadSeed,
    /// The OS entropy source failed ｜ OS 熵源失败。
    NoEntropy(String),
    /// Canonical encoding failed (C2/C13) ｜ canonical 编码失败。
    Canonical(crate::CanonicalError),
    /// The layer chain is unreadable ｜ 层链读不出来。
    Layer(LayerError),
    /// The digest algorithm is unavailable ｜ 摘要算法不可用。
    Hash(crate::hash::HashError),
    /// Nobody appended based on the head this writer saw (D20) ｜ 链头已变，追加冲突。
    AppendConflict {
        /// The head the writer based its work on ｜ 写者记住的链头。
        expected: [u8; 32],
        /// The head the file actually has now ｜ 文件现在的链头。
        actual: [u8; 32],
    },
    /// `compact` could not read/rewrite the base document ｜ 合并时读写基文档失败。
    Container(crate::ContainerError),
    /// The PQC seed is not 32 bytes of hex ｜ PQC 种子不是 32 B 十六进制。
    BadPqcSeed,
    /// PQC public key has the wrong length ｜ PQC 公钥长度不对。
    PqcPublicKeyLength(usize),
    /// Signature length does not match the algorithm ｜ 签名长度与算法规定不符。
    SignatureLength {
        /// §20 algorithm id ｜ 算法编号。
        algo: u8,
        /// Actual byte count ｜ 实际字节数。
        len: usize,
    },
    /// PQC signature encoding is invalid ｜ PQC 签名编码非法。
    BadPqcSignature,
    /// PQC signature did not verify ｜ PQC 签名验不过。
    PqcVerifyFailed,
    /// ML-DSA signing failed ｜ ML-DSA 签名失败。
    PqcSignFailed(String),
    /// Algorithm id has no implementation in this build ｜ 本构建未实现该算法。
    AlgorithmNotImplemented(u8),
    /// The same algorithm appears twice in one layer ｜ 同层重复出现同一算法。
    DuplicateAlgorithm(u8),
    /// The matching PQC public key is missing ｜ 缺匹配的 PQC 公钥。
    MissingPqcPublicKey(u8),
    /// PQC key change requires delegation v2 ｜ PQC 换钥需要 delegation v2。
    PqcKeyChangeNeedsDelegationV2,
    /// A PQC chain cannot be appended to with an Ed25519-only layer ｜ 含 0x60 的链不能追加单签层。
    ChainNeedsDualSign,
    /// `compact` on a PQC chain needs both keys ｜ PQC 链重签必须给双密钥。
    CompactNeedsDualKey,
}

impl From<crate::CanonicalError> for SignError {
    fn from(e: crate::CanonicalError) -> Self {
        SignError::Canonical(e)
    }
}

impl From<crate::ContainerError> for SignError {
    fn from(e: crate::ContainerError) -> Self {
        SignError::Container(e)
    }
}

impl core::fmt::Display for SignError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            SignError::BadSeed => write!(f, "种子必须是 32 字节（64 位十六进制）"),
            SignError::NoEntropy(e) => write!(f, "取不到 OS 熵：{e}"),
            SignError::Canonical(e) => write!(f, "{e}"),
            SignError::Layer(e) => write!(f, "{e}"),
            SignError::Hash(e) => write!(f, "{e}"),
            SignError::AppendConflict { expected, actual } => write!(
                f,
                "追加冲突（D20）：你基于链头 {}… 工作，文件现在是 {}… —— 期间有人追加过；\
                 请重新读取后再试，不要覆盖别人的意图",
                &hex(expected)[..16],
                &hex(actual)[..16]
            ),
            SignError::Container(e) => write!(f, "容器层：{e}"),
            SignError::BadPqcSeed => write!(f, "PQC 种子必须是 32 字节（64 位十六进制）"),
            SignError::PqcPublicKeyLength(n) => {
                write!(f, "PQC 公钥长度不是 1952 B（实得 {n} B）")
            }
            SignError::SignatureLength { algo, len } => write!(
                f,
                "算法 0x{algo:02x} 的签名长度不符（应 0x40=64 B / 0x60=3309 B，实得 {len} B）"
            ),
            SignError::BadPqcSignature => write!(f, "ML-DSA-65 签名编码非法"),
            SignError::PqcVerifyFailed => write!(f, "ML-DSA-65 签名验不过"),
            SignError::PqcSignFailed(e) => write!(f, "ML-DSA-65 签名失败：{e}"),
            SignError::AlgorithmNotImplemented(a) => {
                write!(f, "算法 0x{a:02x} 本构建未实现，显式拒绝（不跳过、不降级）")
            }
            SignError::DuplicateAlgorithm(a) => {
                write!(f, "同一层重复出现算法 0x{a:02x}，拒绝")
            }
            SignError::MissingPqcPublicKey(a) => {
                write!(f, "缺匹配的算法 0x{a:02x} 公钥（author_pqc）")
            }
            SignError::PqcKeyChangeNeedsDelegationV2 => write!(
                f,
                "PQC 换钥需要 delegation v2 / 本构建不支持（author 或 author_pqc 变化）；\
                 现有链升级请用 compact_dual 迁移（旧 --trust 锚点需重建）"
            ),
            SignError::ChainNeedsDualSign => write!(
                f,
                "这条链已含 0x60 签名，不能用 Ed25519-only 层追加（写出来 verify 必失败）；\
                 请用 append_layer_dual，或走 compact_dual 迁移（旧 --trust 锚点需重建）"
            ),
            SignError::CompactNeedsDualKey => write!(
                f,
                "这条链含 0x60 签名；compact 必须用 Ed25519 + ML-DSA-65 双密钥重签，禁止单密钥静默降级"
            ),
        }
    }
}

#[cfg(feature = "std")]
impl std::error::Error for SignError {}

pub(crate) fn hex(d: &[u8]) -> String {
    d.iter().map(|b| format!("{b:02x}")).collect()
}

pub(crate) fn from_hex(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) || !s.is_ascii() {
        return None;
    }
    let mut out = Vec::with_capacity(s.len() / 2);
    for i in (0..s.len()).step_by(2) {
        out.push(u8::from_str_radix(&s[i..i + 2], 16).ok()?);
    }
    Some(out)
}
