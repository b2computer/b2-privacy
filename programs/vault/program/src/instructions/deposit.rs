// Modified from zolana sdk-tests/timelock-escrow/program/src/instructions/escrow.rs
// at cli-v0.10.0 (Apache-2.0): verifies the deposit proof against the one
// vault PDA and the depositor signer, after checking the account list; with
// a public deposit leg, it verifies a shield instead.

use light_program_profiler::profile;
use pinocchio::{error::ProgramError, AccountView, ProgramResult};
use spr_hasher::primitives::solana_owner_identity;
use spr_program::CompressedProof;
use wincode::{SchemaRead, SchemaWrite};

use crate::{
    error::VaultError,
    instructions::shared::{check_accounts, check_bump, invoke_transact, ExpectedAccounts, IxData},
    verifier::{deposit, shield},
    VAULT_OWNER_HASH,
};

pub mod slot {
    pub const SOURCE: usize = 0;
    pub const CHANGE: usize = 0;
    pub const VAULT: usize = 1;
    /// A shield's zero-value vault output; its deposit is `VAULT`.
    pub const ZERO: usize = 0;
}

/// Inputs a deposit may spend: the shapes the privacy program proves.
pub const DEPOSIT_INPUTS: core::ops::RangeInclusive<usize> = 1..=4;

#[derive(Clone, Copy, Debug, PartialEq, Eq, SchemaRead, SchemaWrite)]
pub struct DepositArgs {
    pub proof: CompressedProof,
    /// The vault UTXO's one-time key, a public input of the deposit proof.
    /// A shield has none: these bytes must then be zero.
    pub viewing_pubkey: [u8; 33],
    pub vault_bump: u8,
}

pub fn parse(data: &[u8]) -> Result<IxData<'_, DepositArgs>, VaultError> {
    IxData::<DepositArgs>::parse(data)
}

#[inline(never)]
#[profile]
pub fn process_deposit_ix(accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let ix = parse(data)?;
    check_bump(ix.args.vault_bump)?;
    match ix.interface_transfer {
        None => private_deposit(accounts, &ix),
        Some(leg) if leg.is_deposit() && ix.interface_transfers == 1 => shield_deposit(accounts, &ix, leg),
        Some(_) => Err(VaultError::UnsupportedTransaction.into()),
    }
}

/// From the depositor's shielded UTXOs: the depositor signs as their owner.
fn private_deposit(accounts: &[AccountView], ix: &IxData<'_, DepositArgs>) -> ProgramResult {
    let depositor = *accounts.first().ok_or(ProgramError::NotEnoughAccountKeys)?.address();
    let payer = *accounts.get(1).ok_or(ProgramError::NotEnoughAccountKeys)?.address();
    if !accounts[0].is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let spp_accounts = check_accounts(
        accounts,
        &ExpectedAccounts {
            own: 1,
            signers: &[&depositor, &payer],
            payer: &payer,
            owner_signers: &[&depositor],
            inputs: ix.inputs,
            leg: None,
        },
    )?
    .0;
    ix.require_shape(DEPOSIT_INPUTS, 1, 0)?;
    let [vault_r_lo, vault_r_hi] = ix.key_fields(0);
    let depositor_identity = solana_owner_identity(depositor.as_array()).map_err(VaultError::from)?;

    deposit::Verifier {
        proof: &ix.args.proof,
        public_inputs: deposit::PublicInputs {
            vault_owner: spr_program::verifier::address_hash(&VAULT_OWNER_HASH, &ix.args.viewing_pubkey).map_err(VaultError::from)?,
            depositor_identity,
            vault_r_lo,
            vault_r_hi,
        },
        private_tx_hash: ix.private_tx_hash,
        transfers: &[],
    }
    .verify()
    .map_err(VaultError::from)?;

    invoke_transact(spp_accounts, ix.transact)
}

/// From a public account: the sponsor pays and is the only signer besides
/// the leg's source. The first input is an address the vault reserves, so the
/// vault PDA signs.
fn shield_deposit(
    accounts: &[AccountView],
    ix: &IxData<'_, DepositArgs>,
    leg: spr_interface::instruction::instruction_data::transact::InterfaceTransfer,
) -> ProgramResult {
    if ix.args.viewing_pubkey != [0u8; 33] {
        return Err(VaultError::InvalidInstructionData.into());
    }
    let sponsor = *accounts.first().ok_or(ProgramError::NotEnoughAccountKeys)?.address();
    if !accounts[0].is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let (spp_accounts, settled) = check_accounts(
        accounts,
        &ExpectedAccounts {
            own: 1,
            signers: &[&sponsor],
            payer: &sponsor,
            owner_signers: &[],
            inputs: ix.inputs,
            leg: Some(leg),
        },
    )?;
    let settled = settled.ok_or(VaultError::UnexpectedAccounts)?;
    ix.require_shape(1..=1, 2, 1)?;
    let [zero_r_lo, zero_r_hi] = ix.key_fields(slot::ZERO);
    let [vault_r_lo, vault_r_hi] = ix.key_fields(slot::VAULT);

    shield::Verifier {
        proof: &ix.args.proof,
        public_inputs: shield::PublicInputs {
            vault_owner_hash: VAULT_OWNER_HASH,
            zero_r_lo,
            zero_r_hi,
            vault_r_lo,
            vault_r_hi,
        },
        private_tx_hash: ix.private_tx_hash,
        transfers: core::slice::from_ref(&settled.transfer),
    }
    .verify()
    .map_err(VaultError::from)?;

    invoke_transact(spp_accounts, ix.transact)
}
