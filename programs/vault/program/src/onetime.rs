//! One-time viewing keys for vault outputs, on Curve25519: the curve of the
//! privacy pool's X25519 viewing keys, whose public form is `0x04 || u`.
//!
//! A sender picks r, publishes R = r·G and encrypts the output to
//! V' = V + h·G, with h = SHA-256(label || 0x04 || u(r·V)) mod n. The
//! recipient computes the same h from v·R and holds v + h. A u-coordinate
//! names two points, so a recipient's v is sign-normalised: v·G is the
//! Edwards point with an even x, which is the point a sender lifts u(V) to.
//!
//! The recipient multiplies points it receives (an output's R, a
//! transaction's viewing key) by unclamped scalars. Each such product is
//! taken as (k/8 mod n)·(8·P): the scalar 8·(k/8 mod n) equals k modulo the
//! group order and is a multiple of 8, so the result is k·P on the
//! prime-order subgroup and does not depend on any small-order component of
//! P. A u-coordinate off the curve (on its twist) has no such product and is
//! refused.

use aes::Aes256;
use ctr::{
    cipher::{KeyIvInit, StreamCipher},
    Ctr32BE,
};
use curve25519_dalek::{
    constants::ED25519_BASEPOINT_TABLE, edwards::EdwardsPoint, montgomery::MontgomeryPoint, traits::Identity,
};
use hkdf::Hkdf;
use rand::{rngs::OsRng, RngCore};
use sha2::{Digest, Sha256};
use spr_keypair::derivation::{ENC_INFO_TRANSFER, HPKE_PREFIX};

pub use curve25519_dalek::scalar::Scalar;

/// Domain of the one-time key tweak h.
pub const ONETIME_LABEL: &[u8] = b"vault/onetime/v1";
/// The pool's tag for an X25519 public key.
pub const KEY_TAG: u8 = 4;
pub const KEY_LEN: usize = 33;

pub type Key = [u8; KEY_LEN];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OnetimeError {
    /// Not a tagged Curve25519 point with an Edwards lift.
    InvalidKey,
    /// The key exchange gave the all-zero point.
    NonContributory,
    Kdf,
}

fn tagged(point: &MontgomeryPoint) -> Key {
    let mut key = [KEY_TAG; KEY_LEN];
    key[1..].copy_from_slice(point.as_bytes());
    key
}

fn montgomery(key: &Key) -> Result<MontgomeryPoint, OnetimeError> {
    if key[0] != KEY_TAG {
        return Err(OnetimeError::InvalidKey);
    }
    let mut u = [0u8; 32];
    u.copy_from_slice(&key[1..]);
    Ok(MontgomeryPoint(u))
}

/// v or n − v, whichever makes v·G the Edwards point with an even x.
pub fn normalize(v: Scalar) -> Scalar {
    let point = &v * ED25519_BASEPOINT_TABLE;
    if point.compress().as_bytes()[31] >> 7 == 1 {
        -v
    } else {
        v
    }
}

/// An address's viewing scalar from 64 bytes of seed-derived material.
pub fn scalar_from_material(material: &[u8; 64]) -> Scalar {
    normalize(Scalar::from_bytes_mod_order_wide(material))
}

/// The scalar an X25519 secret multiplies by (RFC 7748 clamping), normalised.
pub fn scalar_from_x25519_secret(secret: &[u8; 32]) -> Scalar {
    let mut bytes = *secret;
    bytes[0] &= 248;
    bytes[31] &= 127;
    bytes[31] |= 64;
    normalize(Scalar::from_bytes_mod_order(bytes))
}

/// `0x04 || u(v·G)`.
pub fn public_key(v: &Scalar) -> Key {
    tagged(&(v * ED25519_BASEPOINT_TABLE).to_montgomery())
}

/// k·P for a received point P, without its small-order component:
/// (k/8 mod n)·(8·P). `None` if u is not on the curve.
fn received_times(point: &MontgomeryPoint, k: &Scalar) -> Option<MontgomeryPoint> {
    // Either lift of u works: the result's u-coordinate is the same for ±P.
    let cleared = point.to_edwards(0)?.mul_by_cofactor();
    Some((cleared * (k * Scalar::from(8u64).invert())).to_montgomery())
}

fn tweak(shared: &MontgomeryPoint) -> Scalar {
    let mut hash = Sha256::new();
    hash.update(ONETIME_LABEL);
    hash.update(tagged(shared));
    Scalar::from_bytes_mod_order(hash.finalize().into())
}

/// A vault output's one-time key: R, published, and V', the key it is encrypted to.
#[derive(Clone, Copy, Debug)]
pub struct Onetime {
    pub r: Key,
    pub key: Key,
}

/// A fresh one-time key for the recipient whose (address or request) viewing key is `base`.
pub fn derive(base: &Key) -> Result<Onetime, OnetimeError> {
    derive_with(base, &mut OsRng)
}

/// [`derive`] with r drawn from `rng`.
pub fn derive_with(base: &Key, rng: &mut impl RngCore) -> Result<Onetime, OnetimeError> {
    let v = montgomery(base)?.to_edwards(0).ok_or(OnetimeError::InvalidKey)?;
    loop {
        let mut wide = [0u8; 64];
        rng.fill_bytes(&mut wide);
        let r = Scalar::from_bytes_mod_order_wide(&wide);
        if r == Scalar::ZERO {
            continue;
        }
        let h = tweak(&(r * v).to_montgomery());
        if h == Scalar::ZERO {
            continue;
        }
        let key = v + &h * ED25519_BASEPOINT_TABLE;
        if key == EdwardsPoint::identity() {
            continue;
        }
        return Ok(Onetime {
            r: tagged(&(&r * ED25519_BASEPOINT_TABLE).to_montgomery()),
            key: tagged(&key.to_montgomery()),
        });
    }
}

/// The one-time secret v + h, if `clear` is the key `v` derives from `r`.
pub fn recognize(v: &Scalar, r: &Key, clear: &Key) -> Option<Scalar> {
    let shared = received_times(&montgomery(r).ok()?, v)?;
    if shared.to_bytes() == [0u8; 32] {
        return None;
    }
    let h = tweak(&shared);
    if h == Scalar::ZERO {
        return None;
    }
    let secret = v + h;
    (public_key(&secret) == *clear).then_some(secret)
}

/// Decrypts a vault output's ciphertext with its one-time secret: the pool's
/// own key schedule (HKDF-SHA256, AES-256-CTR) over an unclamped key exchange.
pub fn open(
    secret: &Scalar,
    tx_viewing_pk: &Key,
    recipient_pk: &Key,
    salt: &[u8; 16],
    slot: u32,
    ciphertext: &[u8],
) -> Result<Vec<u8>, OnetimeError> {
    let shared = received_times(&montgomery(tx_viewing_pk)?, secret)
        .ok_or(OnetimeError::InvalidKey)?
        .to_bytes();
    keystream(&shared, tx_viewing_pk, recipient_pk, salt, slot, ciphertext)
}

/// The pool's key schedule over a shared secret and the published keys, applied to `data`.
fn keystream(
    shared: &[u8; 32],
    tx_viewing_pk: &Key,
    recipient_pk: &Key,
    salt: &[u8; 16],
    slot: u32,
    data: &[u8],
) -> Result<Vec<u8>, OnetimeError> {
    if *shared == [0u8; 32] {
        return Err(OnetimeError::NonContributory);
    }
    let mut ikm = [0u8; 32 + 2 * KEY_LEN];
    ikm[..32].copy_from_slice(shared);
    ikm[32..32 + KEY_LEN].copy_from_slice(tx_viewing_pk);
    ikm[32 + KEY_LEN..].copy_from_slice(recipient_pk);
    let mut okm = [0u8; 32 + 12];
    Hkdf::<Sha256>::new(None, &ikm)
        .expand_multi_info(&[HPKE_PREFIX, ENC_INFO_TRANSFER, salt, &slot.to_be_bytes()], &mut okm)
        .map_err(|_| OnetimeError::Kdf)?;
    let mut iv = [0u8; 16];
    iv[..12].copy_from_slice(&okm[32..]);
    iv[15] = 2;
    let mut plaintext = data.to_vec();
    Ctr32BE::<Aes256>::new_from_slices(&okm[..32], &iv)
        .map_err(|_| OnetimeError::Kdf)?
        .apply_keystream(&mut plaintext);
    Ok(plaintext)
}

/// Test-only access for the small-order and scan-time tests (feature
/// `test-raw`, which no program or release build enables).
#[cfg(feature = "test-raw")]
pub mod raw {
    use super::*;
    use curve25519_dalek::constants::EIGHT_TORSION;

    /// `received_times(R, v)`: the shared secret `recognize` hashes into h.
    pub fn shared_r(v: &Scalar, r: &Key) -> Option<[u8; 32]> {
        Some(received_times(&montgomery(r).ok()?, v)?.to_bytes())
    }

    /// `received_times(tx_viewing_pk, secret)`: the shared secret `open` feeds the KDF.
    pub fn shared_tx(secret: &Scalar, tx_viewing_pk: &Key) -> Option<[u8; 32]> {
        Some(received_times(&montgomery(tx_viewing_pk).ok()?, secret)?.to_bytes())
    }

    /// The sender's side of `open`: encrypts `data` for `recipient_pk` under the
    /// clamped transaction secret, binding the published `tx_viewing_pk` bytes.
    pub fn seal(tx_secret: [u8; 32], tx_viewing_pk: &Key, recipient_pk: &Key, salt: &[u8; 16], slot: u32, data: &[u8]) -> Result<Vec<u8>, OnetimeError> {
        let shared = montgomery(recipient_pk)?.mul_clamped(tx_secret).to_bytes();
        keystream(&shared, tx_viewing_pk, recipient_pk, salt, slot, data)
    }

    /// `0x04 || u(t·G)` for a clamped transaction secret.
    pub fn tx_public(tx_secret: [u8; 32]) -> Key {
        tagged(&MontgomeryPoint::mul_base_clamped(tx_secret))
    }

    /// `key` plus the `index`-th of the eight small-order points (0 is the identity).
    pub fn add_torsion(key: &Key, index: usize) -> Option<Key> {
        let point = montgomery(key).ok()?.to_edwards(0)?;
        Some(tagged(&(point + EIGHT_TORSION.get(index)?).to_montgomery()))
    }

    /// The scalar's residue modulo 8, as an integer in [0, n).
    pub fn mod8(v: &Scalar) -> u8 {
        v.as_bytes()[0] & 7
    }

    /// `recognize` and `open` without cofactor clearing: the received point
    /// times the scalar, small-order part included.
    pub mod uncleared {
        use super::super::*;

        pub fn recognize(v: &Scalar, r: &Key, clear: &Key) -> Option<Scalar> {
            let shared = montgomery(r).ok()? * v;
            let h = tweak(&shared);
            if h == Scalar::ZERO {
                return None;
            }
            let secret = v + h;
            (public_key(&secret) == *clear).then_some(secret)
        }

        pub fn open(secret: &Scalar, tx_viewing_pk: &Key, recipient_pk: &Key, salt: &[u8; 16], slot: u32, ciphertext: &[u8]) -> Result<Vec<u8>, OnetimeError> {
            let shared = (montgomery(tx_viewing_pk)? * secret).to_bytes();
            keystream(&shared, tx_viewing_pk, recipient_pk, salt, slot, ciphertext)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn random<const N: usize>() -> [u8; N] {
        let mut bytes = [0u8; N];
        OsRng.fill_bytes(&mut bytes);
        bytes
    }

    #[test]
    fn the_recipient_recognizes_and_derives_every_onetime_key() {
        for _ in 0..64 {
            let v = scalar_from_material(&random());
            let onetime = derive(&public_key(&v)).expect("one-time key");
            let secret = recognize(&v, &onetime.r, &onetime.key).expect("recognized");
            assert_eq!(public_key(&secret), onetime.key);
            let other = scalar_from_material(&random());
            assert!(recognize(&other, &onetime.r, &onetime.key).is_none());
        }
    }

    #[test]
    fn an_x25519_secret_maps_to_its_public_key() {
        for _ in 0..64 {
            let secret = random::<32>();
            assert_eq!(public_key(&scalar_from_x25519_secret(&secret)), tagged(&MontgomeryPoint::mul_base_clamped(secret)));
        }
    }

    #[test]
    fn the_senders_key_exchange_matches_the_recipients() {
        for _ in 0..64 {
            let v = scalar_from_material(&random());
            let onetime = derive(&public_key(&v)).expect("one-time key");
            let secret = recognize(&v, &onetime.r, &onetime.key).expect("recognized");
            let tx_secret = random::<32>();
            let tx_public = MontgomeryPoint::mul_base_clamped(tx_secret);
            let sender = montgomery(&onetime.key).expect("key").mul_clamped(tx_secret);
            assert_eq!(sender, tx_public * secret);
        }
    }

    #[test]
    fn small_order_components_do_not_change_the_products() {
        use curve25519_dalek::constants::EIGHT_TORSION;
        for _ in 0..16 {
            let v = scalar_from_material(&random());
            let onetime = derive(&public_key(&v)).expect("one-time key");
            let secret = recognize(&v, &onetime.r, &onetime.key).expect("recognized");
            let tx = montgomery(&tagged(&MontgomeryPoint::mul_base_clamped(random()))).expect("tx key");
            let r = montgomery(&onetime.r).expect("R");
            let (r_ed, tx_ed) = (r.to_edwards(0).expect("R lifts"), tx.to_edwards(0).expect("tx lifts"));
            for torsion in EIGHT_TORSION.iter() {
                assert_eq!(received_times(&(r_ed + torsion).to_montgomery(), &v), received_times(&r, &v));
                assert_eq!(received_times(&(tx_ed + torsion).to_montgomery(), &secret), received_times(&tx, &secret));
            }
        }
    }
}
