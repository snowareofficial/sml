// SPDX-License-Identifier: MulanPSL-2.0
//! ML-DSA-65 (FIPS 204, §20 `0x60`) adapter over RustCrypto `ml-dsa` 0.1.3.
//! ML-DSA-65（FIPS 204，§20 的 0x60）对 RustCrypto `ml-dsa` 0.1.3 的薄适配层。
//!
//! 本模块是**唯一**接触 `ml_dsa` 具体类型的地方；`sign.rs` / `layer.rs` 只见 amberice 自己的类型。
//! 签名固定为 **pure ML-DSA + 空 context + 确定性（`rnd = 0`）**；调用方给 32 B 种子，
//! 不依赖 OS 熵、不引入 `getrandom`。密钥长度 1952 B / 签名长度 3309 B 在入口处硬校验。
//! ｜ Sole adapter to `ml_dsa`; deterministic pure signing with an empty context, no OS entropy.

use crate::prelude::*;
use crate::SignError;

use ml_dsa::{
    EncodedVerifyingKey, Keypair, MlDsa65, Seed, Signature, Signer, SigningKey, VerifyingKey,
};

/// §20 algorithm id for ML-DSA-65 ｜ 后量子签名编号。
pub const ML_DSA_65: u8 = 0x60;
/// Encoded public key length (`pkEncode`, FIPS 204) ｜ 公钥编码长度。
pub const ML_DSA_65_PUBLIC_LEN: usize = 1952;
/// Encoded signature length (`sigEncode`, FIPS 204) ｜ 签名编码长度。
pub const ML_DSA_65_SIGNATURE_LEN: usize = 3309;

/// An ML-DSA-65 key pair derived from a caller-supplied 32-byte seed.
/// 由调用方 32 B 种子派生的 ML-DSA-65 密钥对。
pub struct MlDsaKeyPair {
    signing: SigningKey<MlDsa65>,
}

impl MlDsaKeyPair {
    /// Derive a key pair from 32 raw seed bytes (`ML-DSA.KeyGen_internal`). ｜ 从 32 B 种子派生。
    pub fn from_seed(seed: &[u8; 32]) -> MlDsaKeyPair {
        let seed = Seed::from(*seed);
        MlDsaKeyPair {
            signing: SigningKey::<MlDsa65>::from_seed(&seed),
        }
    }

    /// Derive a key pair from 64 hex chars. ｜ 从 64 位十六进制种子派生。
    pub fn from_seed_hex(seed_hex: &str) -> Result<MlDsaKeyPair, SignError> {
        let raw = crate::sign::from_hex(seed_hex).ok_or(SignError::BadPqcSeed)?;
        let arr: [u8; 32] = raw
            .as_slice()
            .try_into()
            .map_err(|_| SignError::BadPqcSeed)?;
        Ok(MlDsaKeyPair::from_seed(&arr))
    }

    /// Seed as 64 hex chars ｜ 种子（64 位十六进制）。
    pub fn seed_hex(&self) -> String {
        crate::sign::hex(&self.signing.to_seed())
    }

    /// Encoded public key (1952 B). ｜ 公钥原始字节（1952 B）。
    pub fn public_bytes(&self) -> [u8; ML_DSA_65_PUBLIC_LEN] {
        let enc = self.signing.verifying_key().encode();
        let mut out = [0u8; ML_DSA_65_PUBLIC_LEN];
        let src: &[u8] = &enc;
        out.copy_from_slice(src);
        out
    }

    /// Encoded public key as hex ｜ 公钥十六进制。
    pub fn public_hex(&self) -> String {
        crate::sign::hex(&self.public_bytes())
    }

    /// Sign with deterministic pure ML-DSA and an empty context. ｜ 确定性 pure ML-DSA 签名。
    pub fn sign(&self, msg: &[u8]) -> Result<Vec<u8>, SignError> {
        let sig = self
            .signing
            .try_sign(msg)
            .map_err(|e| SignError::PqcSignFailed(format!("{e}")))?;
        let enc = sig.encode();
        let bytes: &[u8] = &enc;
        Ok(bytes.to_vec())
    }
}

/// Verify a 3309 B signature against a 1952 B public key; pure ML-DSA, empty context.
/// 用 1952 B 公钥验 3309 B 签名；pure ML-DSA、空 context。
pub fn verify(public: &[u8], msg: &[u8], signature: &[u8]) -> Result<(), SignError> {
    if public.len() != ML_DSA_65_PUBLIC_LEN {
        return Err(SignError::PqcPublicKeyLength(public.len()));
    }
    if signature.len() != ML_DSA_65_SIGNATURE_LEN {
        return Err(SignError::SignatureLength {
            algo: ML_DSA_65,
            len: signature.len(),
        });
    }
    let mut pk_enc = EncodedVerifyingKey::<MlDsa65>::default();
    let dst: &mut [u8] = &mut pk_enc;
    dst.copy_from_slice(public);
    let vk = VerifyingKey::<MlDsa65>::decode(&pk_enc);
    let sig = Signature::<MlDsa65>::try_from(signature).map_err(|_| SignError::BadPqcSignature)?;
    if vk.verify_with_context(msg, &[], &sig) {
        Ok(())
    } else {
        Err(SignError::PqcVerifyFailed)
    }
}
