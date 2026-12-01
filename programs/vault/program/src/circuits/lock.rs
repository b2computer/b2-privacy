//! Lock notes: vault notes whose claim is a lock hash instead of
//! `Poseidon(TAG_CLAIM, secret)`, spent by CLAIM, LATE CLAIM or REFUND.

use spr_program::{input, poseidon, CircuitError, Field};

use super::babyjub::Point;
use crate::DOMAIN_LOCK;

/// A lock note's opening. `S` are BabyJubjub key shares (`s·Base8`), `P` the
/// keys their reveals are encrypted to.
#[input]
#[derive(spr_program::ClientInputs)]
pub struct LockTerms {
    pub claimant_share_x: Field,
    pub claimant_share_y: Field,
    pub claimant_key_x: Field,
    pub claimant_key_y: Field,
    pub refunder_share_x: Field,
    pub refunder_share_y: Field,
    pub refunder_key_x: Field,
    pub refunder_key_y: Field,
    /// `W = Poseidon(w)` for the authorization code `w`.
    pub code_hash: Field,
    /// T1: the first slot a REFUND may claim.
    pub refund_slot: u64,
    /// T2: the first slot a LATE CLAIM may claim; 0 is never.
    pub late_claim_slot: u64,
    /// O_r: the claim of the REFUND output.
    pub refund_owner: Field,
    /// The B2 fee on CLAIM and LATE CLAIM, in basis points: 0 or 25.
    pub fee_bps: u16,
}

impl LockTerms {
    pub fn claimant_share(&self) -> Point {
        Point { x: self.claimant_share_x, y: self.claimant_share_y }
    }
    pub fn claimant_key(&self) -> Point {
        Point { x: self.claimant_key_x, y: self.claimant_key_y }
    }
    pub fn refunder_share(&self) -> Point {
        Point { x: self.refunder_share_x, y: self.refunder_share_y }
    }
    pub fn refunder_key(&self) -> Point {
        Point { x: self.refunder_key_x, y: self.refunder_key_y }
    }
}

/// The lock hash, in two levels because Poseidon takes at most 12 inputs:
/// `Poseidon(DOMAIN_LOCK, H_c, H_r, W, T1, T2, O_r, fee_bps)` with
/// `H = Poseidon(S.x, S.y, P.x, P.y)` for each side.
pub fn lock_owner(lock: &LockTerms) -> Result<Field, CircuitError> {
    let claimant = poseidon(&[
        lock.claimant_share_x,
        lock.claimant_share_y,
        lock.claimant_key_x,
        lock.claimant_key_y,
    ])?;
    let refunder = poseidon(&[
        lock.refunder_share_x,
        lock.refunder_share_y,
        lock.refunder_key_x,
        lock.refunder_key_y,
    ])?;
    poseidon(&[
        Field::from(DOMAIN_LOCK),
        claimant,
        refunder,
        lock.code_hash,
        Field::from(lock.refund_slot),
        Field::from(lock.late_claim_slot),
        lock.refund_owner,
        Field::from(lock.fee_bps),
    ])
}
