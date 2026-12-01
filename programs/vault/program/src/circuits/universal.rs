//! vault_universal: every private vault transaction, one circuit. Two input
//! slots and two vault outputs on every path; the path is private.
//!
//! - TRANSFER: slot A is an ordinary vault note, slot B another one or an SPR
//!   dummy; the outputs are a payment and the change, as in transfer2.
//! - CLAIM, LATE CLAIM, REFUND: slot A is a lock note (`lock_owner`), slot B a
//!   dummy. Each proves a key share and reveals it to its key (`reveal`).
//!
//! The public inputs are the same on every path, so nothing on chain shows
//! which one ran.

use spr_interface::{DUMMY_DOMAIN, UTXO_DOMAIN};
use spr_program::circuit::{
    require, require_eq, CheckedTransaction, ConfidentialTransaction, DataHash, DataUtxo, PublicInputs, TokenUtxos,
    Utxo, UtxoTrait,
};
use spr_program::hasher::DATA_HASH_DOMAIN;
use spr_program::{input, poseidon, CircuitError, Field, TxContext, UtxoOwner, ZkProgram};

use super::babyjub::{compress, mul, mul_base, Point};
use super::lock::{lock_owner, LockTerms};
use super::{claim, VaultTerms};

pub const PATH_TRANSFER: u8 = 0;
pub const PATH_CLAIM: u8 = 1;
pub const PATH_LATE_CLAIM: u8 = 2;
pub const PATH_REFUND: u8 = 3;

/// A CLAIM's fee output is at least `ceil(value · fee_bps / 10000)`.
const BPS: u64 = 10_000;
/// The only fee a lock may carry besides none.
pub const LOCK_FEE_BPS: u16 = 25;

#[input]
#[derive(ZkProgram)]
pub struct VaultUniversal {
    pub private: VaultUniversalPrivateInputs,
    pub public: VaultUniversalPublicInputs,
}

#[input]
#[derive(spr_program::ClientInputs)]
pub struct VaultUniversalPrivateInputs {
    pub tx_context: TxContext,
    pub vault_owner: UtxoOwner,
    pub path: u8,
    /// An ordinary vault note on TRANSFER, the lock note otherwise.
    pub input_a: Utxo,
    pub terms_a: VaultTerms,
    /// Opens `input_a`'s claim on TRANSFER; unused otherwise.
    pub secret_a: Field,
    /// A second vault note, or an SPR dummy (always a dummy on the lock paths).
    pub input_b: Utxo,
    pub terms_b: VaultTerms,
    pub secret_b: Field,
    /// The lock's opening on the lock paths; unused on TRANSFER.
    pub lock: LockTerms,
    /// s_c (CLAIM, LATE CLAIM) or s_r (REFUND).
    pub share: Field,
    /// w (CLAIM).
    pub code: Field,
    /// k: R = k·Base8 and the mask is Poseidon(k·P).
    pub nonce: Field,
    pub payment_amount: u64,
    pub payment_claim: Field,
    pub change_amount: u64,
    pub change_claim: Field,
}

#[input]
#[derive(PublicInputs)]
pub struct VaultUniversalPublicInputs {
    pub vault_owner_hash: Field,
    /// Each output's R (`crate::key_fields`): bound, not used.
    pub payment_r_lo: Field,
    pub payment_r_hi: Field,
    pub change_r_lo: Field,
    pub change_r_hi: Field,
    /// The reveal: R's 32-byte compressed encoding as bytes 0..16 and 16..32,
    /// and c. Random on TRANSFER.
    pub reveal_r_lo: Field,
    pub reveal_r_hi: Field,
    pub reveal_c: Field,
    /// A slot the program has checked is not in the future.
    pub slot_bound: Field,
    /// The claim of the B2 fee output, from the program's config.
    pub treasury_owner: Field,
}

impl VaultUniversal {
    pub fn execute(&self) -> Result<CheckedTransaction, CircuitError> {
        let private = &self.private;
        let public = &self.public;
        let owner_hash = public.vault_owner_hash;
        require_eq(private.vault_owner.hash()?, owner_hash);

        let path = private.path;
        require(path <= PATH_REFUND);
        let transfer = path == PATH_TRANSFER;
        let claim_path = path == PATH_CLAIM;
        let late_claim = path == PATH_LATE_CLAIM;
        let refund = path == PATH_REFUND;

        // Slot A: its claim opens by a secret on TRANSFER, by the lock otherwise.
        let mut input_a = DataUtxo::new_mut(&private.input_a, &private.terms_a)?.close();
        require_eq(input_a.owner().hash()?, owner_hash);
        let secret_claim = claim(&private.secret_a)?;
        let lock = &private.lock;
        let lock_claim = lock_owner(lock)?;
        require_eq(if transfer { secret_claim } else { lock_claim }, input_a.claim);
        let asset = input_a.asset();
        let lock_value = private.input_a.amount;

        // Slot B: a vault note, or an SPR dummy spent as a zero-value copy of
        // a vault note, which `DataUtxo` accepts; only the real one is registered.
        let b = &private.input_b;
        let b_real = b.domain == UTXO_DOMAIN;
        if !b_real {
            require_eq(b.domain, DUMMY_DOMAIN);
            require_eq(b.amount, 0u64);
        }
        let dummy_data_hash = poseidon(&[Field::from(DATA_HASH_DOMAIN), private.terms_b.hash()?])?;
        let b_utxo = Utxo {
            domain: UTXO_DOMAIN,
            owner: b.owner,
            asset: if b_real { b.asset } else { asset },
            amount: b.amount,
            blinding: b.blinding,
            data_hash: if b_real { b.data_hash } else { dummy_data_hash },
            ring_data_hash: b.ring_data_hash,
            ring_program_id: b.ring_program_id,
            tree_id: b.tree_id,
            meta: b.meta,
        };
        let mut input_b = DataUtxo::new_mut(&b_utxo, &private.terms_b)?.close();
        let b_owner_hash = input_b.owner().hash()?;
        let b_claim = claim(&private.secret_b)?;
        let (a_spent, b_spent) = match (input_a.spent_input(), input_b.spent_input()) {
            (Some(a), Some(b)) => (a.hash, b.hash),
            _ => (Field::zero(), Field::zero()),
        };
        if b_real {
            require_eq(b_owner_hash, owner_hash);
            require_eq(b_claim, input_b.claim);
            // The same UTXO twice would be one input counted twice.
            require(a_spent != b_spent);
        }
        let dummy_b = TokenUtxos::new_mut(&[Utxo::dummy()])?
            .with_optional(&private.vault_owner, &asset)
            .close();

        // The outputs: every input moves into the change, the payment then
        // leaves it, and the change must be exactly what is left.
        let mut change = DataUtxo::<VaultTerms>::new_init(&private.vault_owner).with_asset(&asset)?;
        input_a.transfer_all(&mut change)?;
        input_b.transfer_all(&mut change)?;
        let mut payment = DataUtxo::<VaultTerms>::new_init(&private.vault_owner).with_asset(&asset)?;
        change.transfer(&mut payment, &private.payment_amount)?;
        require_eq(change.amount()?, private.change_amount);
        payment.claim = private.payment_claim;
        change.claim = private.change_claim;

        // The lock paths. Everything is computed on every path; the path only
        // decides which requirements hold.
        let (expected_share, key) = if refund {
            (lock.refunder_share(), lock.refunder_key())
        } else {
            (lock.claimant_share(), lock.claimant_key())
        };
        let share = mul_base(&private.share);
        let shared = mul(&key, &private.nonce);
        let mask = poseidon(&[shared.x, shared.y])?;
        let [r_lo, r_hi] = compress(&mul_base(&private.nonce));
        let code_hash = poseidon(&[private.code])?;
        let slot = public.slot_bound;
        let refund_open = slot.ge::<64>(Field::from(lock.refund_slot));
        let late_claim_open = slot.ge::<64>(Field::from(lock.late_claim_slot));
        let fee_paid = (Field::from(private.change_amount) * Field::from(BPS))
            .ge::<80>(Field::from(lock_value) * Field::from(lock.fee_bps));

        if !transfer {
            require(!b_real);
            require((lock.fee_bps == 0) | (lock.fee_bps == LOCK_FEE_BPS));
            require(share.eq(&expected_share));
            require_eq(r_lo, public.reveal_r_lo);
            require_eq(r_hi, public.reveal_r_hi);
            require_eq(private.share + mask, public.reveal_c);
        }
        if claim_path {
            require_eq(code_hash, lock.code_hash);
        }
        if late_claim {
            require(lock.late_claim_slot != 0);
            require(late_claim_open);
        }
        if (claim_path | late_claim) & (lock.fee_bps != 0) {
            require_eq(private.change_claim, public.treasury_owner);
            require(fee_paid);
        }
        if refund {
            require(refund_open);
            require_eq(private.payment_claim, lock.refund_owner);
            require_eq(private.payment_amount, lock_value);
        }

        let transaction = ConfidentialTransaction::new(&private.tx_context, public)
            .with_dummy_padding()
            .with(input_a);
        let transaction = if b_real { transaction.with(input_b) } else { transaction.with(dummy_b) };
        transaction.with(payment).with(change).check()
    }
}

/// The reveal's mask for nonce `k` and key `P`: `Poseidon(x, y)` of `k·P`.
/// With `R = k·Base8` and `P = p·Base8`, `reveal_mask(R, p)` is the same mask,
/// which is how the holder of `p` unmasks `c`.
pub fn reveal_mask(key: &Point, nonce: &Field) -> Result<Field, CircuitError> {
    let shared = mul(key, nonce);
    poseidon(&[shared.x, shared.y])
}

/// The reveal of `share` to `key` with `nonce`: R's compressed halves and c.
pub fn reveal(share: &Field, key: &Point, nonce: &Field) -> Result<([Field; 2], Field), CircuitError> {
    Ok((compress(&mul_base(nonce)), *share + reveal_mask(key, nonce)?))
}
