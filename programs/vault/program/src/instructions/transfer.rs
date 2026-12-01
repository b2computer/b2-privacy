//! Every private transaction inside the vault: a vault_universal proof
//! spending two input slots (vault notes, a lock note, or an SPR dummy) into a
//! payment and a change vault UTXO. The sponsor is the only signer; the
//! program signs for the vault PDA. The instruction is the same on every path:
//! the reveal and the slot bound are always there, in the same place.

use light_program_profiler::profile;
use pinocchio::{
    error::ProgramError,
    sysvars::{clock::Clock, Sysvar},
    AccountView, ProgramResult,
};
use spr_program::CompressedProof;
use wincode::{SchemaRead, SchemaWrite};

use crate::{
    config::treasury_owner,
    error::VaultError,
    instructions::shared::{check_accounts, check_bump, invoke_transact, ExpectedAccounts, IxData},
    verifier::vault_universal,
    VAULT_OWNER_HASH,
};

pub mod slot {
    pub const PAYMENT: usize = 0;
    pub const CHANGE: usize = 1;
}

/// The vault program's own accounts, ahead of the CPI list: the sponsor and
/// the config account.
pub mod account {
    pub const SPONSOR: usize = 0;
    pub const CONFIG: usize = 1;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, SchemaRead, SchemaWrite)]
pub struct TransferArgs {
    pub proof: CompressedProof,
    pub vault_bump: u8,
    /// R (32-byte compressed BabyJubjub), then c (32 bytes, big-endian).
    pub reveal: [u8; 64],
    /// No later than the current slot; the lock paths compare T1 and T2 with it.
    pub slot_bound: u64,
}

pub fn parse(data: &[u8]) -> Result<IxData<'_, TransferArgs>, VaultError> {
    IxData::<TransferArgs>::parse(data)
}

/// The arguments of a transfer before vault_universal (transfer1/transfer2): no reveal, no slot bound.
#[derive(Clone, Copy, Debug, PartialEq, Eq, SchemaRead, SchemaWrite)]
struct OutdatedTransferArgs {
    proof: CompressedProof,
    vault_bump: u8,
}

/// A transfer this program cannot parse is `OutdatedClient` when it parses in the earlier layout.
fn parse_current(data: &[u8]) -> Result<IxData<'_, TransferArgs>, VaultError> {
    parse(data).map_err(|error| if IxData::<OutdatedTransferArgs>::parse(data).is_ok() { VaultError::OutdatedClient } else { error })
}

/// The reveal's public inputs: R's bytes 0..16 and 16..32, and c, each
/// right-aligned in 32 big-endian bytes.
pub fn reveal_fields(reveal: &[u8; 64]) -> [[u8; 32]; 3] {
    let mut lo = [0u8; 32];
    lo[16..].copy_from_slice(&reveal[..16]);
    let mut hi = [0u8; 32];
    hi[16..].copy_from_slice(&reveal[16..32]);
    let mut c = [0u8; 32];
    c.copy_from_slice(&reveal[32..]);
    [lo, hi, c]
}

/// A slot as a public input: right-aligned in 32 big-endian bytes.
pub fn slot_field(slot: u64) -> [u8; 32] {
    let mut field = [0u8; 32];
    field[24..].copy_from_slice(&slot.to_be_bytes());
    field
}

#[inline(never)]
#[profile]
pub fn process_transfer_ix(accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let ix = parse_current(data)?;
    check_bump(ix.args.vault_bump)?;
    let sponsor = *accounts.first().ok_or(ProgramError::NotEnoughAccountKeys)?.address();
    if !accounts[account::SPONSOR].is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let (spp_accounts, _) = check_accounts(
        accounts,
        &ExpectedAccounts {
            own: 2,
            signers: &[&sponsor],
            payer: &sponsor,
            owner_signers: &[],
            inputs: ix.inputs,
            leg: None,
        },
    )?;
    ix.require_shape(2..=2, 2, 0)?;
    if ix.args.slot_bound > Clock::get()?.slot {
        return Err(VaultError::SlotBoundInFuture.into());
    }
    let treasury_owner = treasury_owner(&accounts[account::CONFIG])?;
    let [payment_r_lo, payment_r_hi] = ix.key_fields(slot::PAYMENT);
    let [change_r_lo, change_r_hi] = ix.key_fields(slot::CHANGE);
    let [reveal_r_lo, reveal_r_hi, reveal_c] = reveal_fields(&ix.args.reveal);

    vault_universal::Verifier {
        proof: &ix.args.proof,
        public_inputs: vault_universal::PublicInputs {
            vault_owner_hash: VAULT_OWNER_HASH,
            payment_r_lo,
            payment_r_hi,
            change_r_lo,
            change_r_hi,
            reveal_r_lo,
            reveal_r_hi,
            reveal_c,
            slot_bound: slot_field(ix.args.slot_bound),
            treasury_owner,
        },
        private_tx_hash: ix.private_tx_hash,
        transfers: &[],
    }
    .verify()
    .map_err(VaultError::from)?;

    invoke_transact(spp_accounts, ix.transact)
}
