//! vault_universal on the helper's side (every build but the mainnet beta,
//! which keeps transfer1 and transfer2): the client inputs of a TRANSFER or a
//! lock path, its 64-byte reveal, and the lock operations the tests use.

use anyhow::{anyhow, Result};
use ark_ff::{BigInteger, Field as _, One, PrimeField, Zero};
use num_bigint::BigUint;
use rand::{rngs::OsRng, RngCore};
use serde::{Deserialize, Serialize};
use spr_program::{from_bytes, to_bytes, Field, TransactionOptions, UtxoOwner};
use vault_program::circuits::{
    babyjub::{compress, mul_base, mul_bits, Point, A, D},
    lock_owner,
    universal::{reveal, reveal_mask, PATH_CLAIM, PATH_LATE_CLAIM, PATH_REFUND, PATH_TRANSFER},
    LockTerms, VaultTerms, VaultUniversalClient, VaultUniversalPrivateInputsClient, VaultUniversalPublicInputsClient,
};
use xark::prover::Fr;

use super::{encode, field, VaultInput};

/// The order of Base8's subgroup.
const SUBGROUP_ORDER: &str = "2736030358979909402780800718157159386076813972158567259200215660948447373041";
/// Key shares and nonces are below 2^250.
const SCALAR_BYTES_MASK: u8 = 0x03;

fn point_bytes(point: &Point) -> [u8; 64] {
    let mut bytes = [0u8; 64];
    bytes[..32].copy_from_slice(&to_bytes(&point.x));
    bytes[32..].copy_from_slice(&to_bytes(&point.y));
    bytes
}

fn point(bytes: &[u8; 64]) -> Result<Point> {
    let half = |range: core::ops::Range<usize>| -> Result<Field> { field(bytes[range].try_into().expect("32 bytes")) };
    Ok(Point { x: half(0..32)?, y: half(32..64)? })
}

/// A scalar below 2^250, as key shares and reveal nonces are.
fn scalar(bytes: &[u8; 32]) -> Result<Field> {
    if bytes[0] & !SCALAR_BYTES_MASK != 0 {
        return Err(anyhow!("a key share or nonce is below 2^250"));
    }
    field(bytes)
}

fn random_bytes<const N: usize>() -> [u8; N] {
    let mut bytes = [0u8; N];
    OsRng.fill_bytes(&mut bytes);
    bytes
}

/// A uniform element of `Z_modulus` from 64 random bytes (bias below 2^-250).
fn random_below(modulus: &BigUint) -> Field {
    let value = BigUint::from_bytes_be(&random_bytes::<64>()) % modulus;
    let mut bytes = [0u8; 32];
    let be = value.to_bytes_be();
    bytes[32 - be.len()..].copy_from_slice(&be);
    from_bytes(&bytes).expect("below the field modulus")
}

/// A nonce k with 1 <= k < 2^250.
fn random_nonce() -> Field {
    loop {
        let mut bytes = random_bytes::<32>();
        bytes[0] &= SCALAR_BYTES_MASK;
        if bytes != [0u8; 32] {
            return from_bytes(&bytes).expect("below 2^250");
        }
    }
}

fn subgroup_order() -> BigUint {
    SUBGROUP_ORDER.parse().expect("the subgroup order")
}

/// The 64 reveal bytes: R's compressed encoding, then c big-endian.
fn reveal_bytes(halves: &[Field; 2], c: &Field) -> [u8; 64] {
    let mut bytes = [0u8; 64];
    bytes[..16].copy_from_slice(&to_bytes(&halves[0])[16..]);
    bytes[16..32].copy_from_slice(&to_bytes(&halves[1])[16..]);
    bytes[32..].copy_from_slice(&to_bytes(c));
    bytes
}

/// A TRANSFER's reveal: a uniformly random subgroup point and field element.
fn random_reveal() -> [u8; 64] {
    let r = random_below(&subgroup_order());
    let point = mul_bits(&Point::BASE8, &r.to_bits::<252>());
    let p = BigUint::from_bytes_be(&Fr::MODULUS.to_bytes_be());
    reveal_bytes(&compress(&point), &random_below(&p))
}

fn fr(value: &Field) -> Fr {
    (*value).into()
}

fn from_fr(value: &Fr) -> Field {
    let mut bytes = [0u8; 32];
    let be = value.into_bigint().to_bytes_be();
    bytes[32 - be.len()..].copy_from_slice(&be);
    from_bytes(&bytes).expect("a field element")
}

/// R from its compressed encoding, if it is a point on the curve.
fn decompress(encoded: &[u8; 32]) -> Option<Point> {
    let negative = encoded[31] & 0x80 != 0;
    let mut y_be = *encoded;
    y_be[31] &= 0x7f;
    y_be.reverse();
    let y = fr(&from_bytes(&y_be).ok()?);
    let (a, d) = (fr(&A), fr(&D));
    let xx = (Fr::one() - y * y) * (a - d * y * y).inverse()?;
    let mut x = xx.sqrt()?;
    if x.is_zero() && negative {
        return None;
    }
    if (x.into_bigint() > Fr::MODULUS_MINUS_ONE_DIV_TWO) != negative {
        x = -x;
    }
    Some(Point { x: from_fr(&x), y: from_fr(&y) })
}

fn in_subgroup(point: &Point) -> bool {
    let order = Field::constant(SUBGROUP_ORDER);
    mul_bits(point, &order.to_bits::<252>()).eq(&Point::IDENTITY)
}

/// A lock note's opening: points as x then y (32 bytes each, big-endian).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LockTermsWire {
    #[serde(with = "serde_bytes")]
    claimant_share: [u8; 64],
    #[serde(with = "serde_bytes")]
    claimant_key: [u8; 64],
    #[serde(with = "serde_bytes")]
    refunder_share: [u8; 64],
    #[serde(with = "serde_bytes")]
    refunder_key: [u8; 64],
    #[serde(with = "serde_bytes")]
    code_hash: [u8; 32],
    refund_slot: u64,
    late_claim_slot: u64,
    #[serde(with = "serde_bytes")]
    refund_owner: [u8; 32],
    fee_bps: u16,
}

impl LockTermsWire {
    fn terms(&self) -> Result<LockTerms> {
        let (s_c, p_c) = (point(&self.claimant_share)?, point(&self.claimant_key)?);
        let (s_r, p_r) = (point(&self.refunder_share)?, point(&self.refunder_key)?);
        Ok(LockTerms {
            claimant_share_x: s_c.x,
            claimant_share_y: s_c.y,
            claimant_key_x: p_c.x,
            claimant_key_y: p_c.y,
            refunder_share_x: s_r.x,
            refunder_share_y: s_r.y,
            refunder_key_x: p_r.x,
            refunder_key_y: p_r.y,
            code_hash: field(&self.code_hash)?,
            refund_slot: self.refund_slot,
            late_claim_slot: self.late_claim_slot,
            refund_owner: field(&self.refund_owner)?,
            fee_bps: self.fee_bps,
        })
    }
}

/// TRANSFER's lock opening: all zero, unused.
fn no_lock() -> LockTerms {
    let zero = Field::zero();
    LockTerms {
        claimant_share_x: zero,
        claimant_share_y: zero,
        claimant_key_x: zero,
        claimant_key_y: zero,
        refunder_share_x: zero,
        refunder_share_y: zero,
        refunder_key_x: zero,
        refunder_key_y: zero,
        code_hash: zero,
        refund_slot: 0,
        late_claim_slot: 0,
        refund_owner: zero,
        fee_bps: 0,
    }
}

/// Spending a lock note (the transfer's one input) by CLAIM, LATE CLAIM or REFUND.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LockSpend {
    /// `claim`, `lateClaim` or `refund`.
    path: String,
    terms: LockTermsWire,
    /// s_c, or s_r on a refund.
    #[serde(with = "serde_bytes")]
    share: [u8; 32],
    /// w, for a claim.
    #[serde(default)]
    code: Option<serde_bytes::ByteBuf>,
    /// k; random when absent.
    #[serde(default)]
    nonce: Option<serde_bytes::ByteBuf>,
}

/// What every vault_universal transaction has, whatever its path.
pub struct Common {
    pub tx_context: TransactionOptions,
    pub vault_owner: UtxoOwner,
    pub vault_owner_hash: Field,
    pub payment_amount: u64,
    pub payment_claim: Field,
    pub payment_r: [Field; 2],
    pub change_amount: u64,
    pub change_claim: Field,
    pub change_r: [Field; 2],
    pub slot_bound: u64,
    pub treasury_owner: Field,
}

pub struct Universal {
    pub client: VaultUniversalClient,
    pub reveal: [u8; 64],
}

/// The client inputs of a vault_universal transaction: a TRANSFER of one or
/// two vault notes, or a lock path spending one lock note.
pub fn build(inputs: &[VaultInput], lock: Option<LockSpend>, common: Common) -> Result<Universal> {
    let terms = |input: &VaultInput| -> Result<_> { Ok(VaultTerms { claim: field(&input.claim)? }.into()) };
    let (a, b) = match inputs {
        [a] => (a, None),
        [a, b] if lock.is_none() => (a, Some(b)),
        _ if lock.is_some() => return Err(anyhow!("a lock path spends the lock note alone")),
        inputs => return Err(anyhow!("a transfer spends 1 or 2 vault UTXOs, not {}", inputs.len())),
    };
    let (input_b, terms_b, secret_b) = match b {
        Some(b) => (b.utxo.clone(), terms(b)?, field(&b.secret)?),
        None => (
            spr_transaction::WalletUtxo::dummy(a.utxo.tree_id())?,
            VaultTerms::default().into(),
            Field::zero(),
        ),
    };
    let (path, lock_terms, share, code, nonce, reveal_out) = match lock {
        None => (PATH_TRANSFER, no_lock(), Field::zero(), Field::zero(), Field::zero(), random_reveal()),
        Some(spend) => {
            let path = match spend.path.as_str() {
                "claim" => PATH_CLAIM,
                "lateClaim" => PATH_LATE_CLAIM,
                "refund" => PATH_REFUND,
                other => return Err(anyhow!("unknown lock path {other}")),
            };
            let lock_terms = spend.terms.terms()?;
            let share = scalar(&spend.share)?;
            let bytes32 = |value: &serde_bytes::ByteBuf| -> Result<[u8; 32]> {
                value.as_slice().try_into().map_err(|_| anyhow!("32 bytes expected"))
            };
            let code = spend.code.as_ref().map(bytes32).transpose()?.map(|code| field(&code)).transpose()?.unwrap_or(Field::zero());
            let nonce = match spend.nonce.as_ref().map(bytes32).transpose()? {
                Some(nonce) => scalar(&nonce)?,
                None => random_nonce(),
            };
            let key = if path == PATH_REFUND { lock_terms.refunder_key() } else { lock_terms.claimant_key() };
            let (halves, c) = reveal(&share, &key, &nonce)?;
            (path, lock_terms, share, code, nonce, reveal_bytes(&halves, &c))
        }
    };
    let field_half = |range: core::ops::Range<usize>| -> Result<Field> {
        let mut bytes = [0u8; 32];
        let len = range.len();
        bytes[32 - len..].copy_from_slice(&reveal_out[range]);
        field(&bytes)
    };
    let client = VaultUniversalClient {
        private: VaultUniversalPrivateInputsClient {
            tx_context: common.tx_context,
            vault_owner: common.vault_owner,
            path,
            input_a: a.utxo.clone(),
            terms_a: terms(a)?,
            secret_a: field(&a.secret)?,
            input_b,
            terms_b,
            secret_b,
            lock: lock_terms.into(),
            share,
            code,
            nonce,
            payment_amount: common.payment_amount,
            payment_claim: common.payment_claim,
            change_amount: common.change_amount,
            change_claim: common.change_claim,
        },
        public: VaultUniversalPublicInputsClient {
            vault_owner_hash: common.vault_owner_hash,
            payment_r_lo: common.payment_r[0],
            payment_r_hi: common.payment_r[1],
            change_r_lo: common.change_r[0],
            change_r_hi: common.change_r[1],
            reveal_r_lo: field_half(0..16)?,
            reveal_r_hi: field_half(16..32)?,
            reveal_c: field_half(32..64)?,
            slot_bound: Field::from(common.slot_bound),
            treasury_owner: common.treasury_owner,
        },
    };
    Ok(Universal { client, reveal: reveal_out })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LockPointRequest {
    #[serde(with = "serde_bytes")]
    scalar: [u8; 32],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LockPointResponse {
    #[serde(with = "serde_bytes")]
    point: [u8; 64],
}

/// `s·Base8` for a key share or key secret below 2^250.
pub fn lock_point(request: LockPointRequest) -> Result<ciborium::Value> {
    encode(&LockPointResponse { point: point_bytes(&mul_base(&scalar(&request.scalar)?)) })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LockHashRequest {
    terms: LockTermsWire,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LockHashResponse {
    #[serde(with = "serde_bytes")]
    claim: [u8; 32],
}

/// The claim of a lock note with these terms (`circuits::lock_owner`).
pub fn lock_hash(request: LockHashRequest) -> Result<ciborium::Value> {
    encode(&LockHashResponse { claim: to_bytes(&lock_owner(&request.terms.terms()?)?) })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RevealRequest {
    #[serde(with = "serde_bytes")]
    reveal: [u8; 64],
    /// The secret of the key the reveal was made to; absent to only check R.
    #[serde(default)]
    secret: Option<serde_bytes::ByteBuf>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RevealResponse {
    /// R decodes to a point of Base8's prime-order subgroup.
    valid: bool,
    /// c minus the mask: the revealed share, when a secret was given and R is valid.
    #[serde(skip_serializing_if = "Option::is_none")]
    share: Option<serde_bytes::ByteBuf>,
}

/// Decodes a reveal's R, and with a key secret unmasks its c.
pub fn reveal_open(request: RevealRequest) -> Result<ciborium::Value> {
    let encoded: [u8; 32] = request.reveal[..32].try_into().expect("32 bytes");
    let r = decompress(&encoded).filter(in_subgroup);
    let share = match (&r, &request.secret) {
        (Some(r), Some(secret)) => {
            let secret: [u8; 32] = secret.as_slice().try_into().map_err(|_| anyhow!("a key secret is 32 bytes"))?;
            let c = field(request.reveal[32..].try_into().expect("32 bytes"))?;
            let share = c - reveal_mask(r, &scalar(&secret)?)?;
            Some(serde_bytes::ByteBuf::from(to_bytes(&share).to_vec()))
        }
        _ => None,
    };
    encode(&RevealResponse { valid: r.is_some(), share })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compression_round_trips_and_random_reveals_are_subgroup_points() {
        for _ in 0..8 {
            let reveal = random_reveal();
            let encoded: [u8; 32] = reveal[..32].try_into().unwrap();
            let r = decompress(&encoded).expect("a curve point");
            assert!(in_subgroup(&r));
            let halves = compress(&r);
            assert_eq!(reveal_bytes(&halves, &Field::zero())[..32], reveal[..32]);
        }
        let k = random_nonce();
        let r = mul_base(&k);
        let encoded: [u8; 32] = reveal_bytes(&compress(&r), &Field::zero())[..32].try_into().unwrap();
        assert!(decompress(&encoded).unwrap().eq(&r));
        // Base8 + a point of order 2 is on the curve but not in the subgroup.
        let off = Point { x: Field::zero() - r.x, y: Field::zero() - r.y };
        assert!(off.on_curve() && !in_subgroup(&off));
    }
}
