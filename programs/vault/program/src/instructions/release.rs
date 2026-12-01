// Modified from zolana sdk-tests/timelock-escrow/program/src/instructions/withdraw.rs
// at cli-v0.10.0 (Apache-2.0): no creator signer and no timelock; the
// sponsor is the only signer, the proof binds the vault's owner hash, and the
// account list is checked exactly. With a public withdrawal leg it verifies an
// unshield instead of a release to a one-time key.

use light_program_profiler::profile;
use pinocchio::{error::ProgramError, AccountView, ProgramResult};
use spr_program::CompressedProof;
use wincode::{SchemaRead, SchemaWrite};

use crate::{
    error::VaultError,
    instructions::shared::{check_accounts, check_bump, invoke_transact, ExpectedAccounts, IxData},
    verifier::{release, unshield},
    VAULT_OWNER_HASH,
};

pub mod slot {
    pub const VAULT: usize = 0;
    pub const PAYOUT: usize = 0;
    pub const CHANGE: usize = 1;
    /// An unshield's first vault output (the B2 fee; zero-valued on
    /// mainnet-beta); its change is `CHANGE`.
    pub const ZERO: usize = 0;
}

/// An unshield's own accounts, ahead of the CPI list: the sponsor, then (not
/// on mainnet-beta) the config account. A release has the sponsor only.
pub mod account {
    pub const SPONSOR: usize = 0;
    pub const CONFIG: usize = 1;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, SchemaRead, SchemaWrite)]
pub struct ReleaseArgs {
    pub proof: CompressedProof,
    pub vault_bump: u8,
}

pub fn parse(data: &[u8]) -> Result<IxData<'_, ReleaseArgs>, VaultError> {
    IxData::<ReleaseArgs>::parse(data)
}

#[inline(never)]
#[profile]
pub fn process_release_ix(accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let ix = parse(data)?;
    check_bump(ix.args.vault_bump)?;
    let sponsor = *accounts.first().ok_or(ProgramError::NotEnoughAccountKeys)?.address();
    if !accounts[0].is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let leg = match ix.interface_transfer {
        None => None,
        Some(leg) if !leg.is_deposit() && ix.interface_transfers == 1 => Some(leg),
        Some(_) => return Err(VaultError::UnsupportedTransaction.into()),
    };
    #[cfg(feature = "beta-circuits")]
    let (spp_accounts, settled) = check_accounts(
        accounts,
        &ExpectedAccounts {
            own: 1,
            signers: &[&sponsor],
            payer: &sponsor,
            owner_signers: &[],
            inputs: ix.inputs,
            leg,
        },
    )?;
    #[cfg(not(feature = "beta-circuits"))]
    let signers = [&sponsor];
    #[cfg(not(feature = "beta-circuits"))]
    let expected = |own: usize| ExpectedAccounts {
        own,
        signers: &signers,
        payer: &sponsor,
        owner_signers: &[],
        inputs: ix.inputs,
        leg,
    };
    // An unshield without the config account is the layout before vault_universal.
    #[cfg(not(feature = "beta-circuits"))]
    let (spp_accounts, settled) = match check_accounts(accounts, &expected(if leg.is_some() { 2 } else { 1 })) {
        Err(VaultError::UnexpectedAccounts) if leg.is_some() && check_accounts(accounts, &expected(1)).is_ok() => return Err(VaultError::OutdatedClient.into()),
        result => result?,
    };
    if let Some(settled) = settled {
        ix.require_shape(1..=1, 2, 1)?;
        let [zero_r_lo, zero_r_hi] = ix.key_fields(slot::ZERO);
        let [change_r_lo, change_r_hi] = ix.key_fields(slot::CHANGE);
        #[cfg(feature = "beta-circuits")]
        unshield::Verifier {
            proof: &ix.args.proof,
            public_inputs: unshield::PublicInputs {
                vault_owner_hash: VAULT_OWNER_HASH,
                zero_r_lo,
                zero_r_hi,
                change_r_lo,
                change_r_hi,
            },
            private_tx_hash: ix.private_tx_hash,
            transfers: core::slice::from_ref(&settled.transfer),
        }
        .verify()
        .map_err(VaultError::from)?;
        #[cfg(not(feature = "beta-circuits"))]
        unshield::Verifier {
            proof: &ix.args.proof,
            public_inputs: unshield::PublicInputs {
                vault_owner_hash: VAULT_OWNER_HASH,
                fee_r_lo: zero_r_lo,
                fee_r_hi: zero_r_hi,
                change_r_lo,
                change_r_hi,
                treasury_owner: crate::config::treasury_owner(&accounts[account::CONFIG])?,
            },
            private_tx_hash: ix.private_tx_hash,
            transfers: core::slice::from_ref(&settled.transfer),
        }
        .verify()
        .map_err(VaultError::from)?;
        return invoke_transact(spp_accounts, ix.transact);
    }
    ix.require_shape(1..=1, 1, 0)?;
    let [change_r_lo, change_r_hi] = ix.key_fields(0);

    release::Verifier {
        proof: &ix.args.proof,
        public_inputs: release::PublicInputs {
            vault_owner_hash: VAULT_OWNER_HASH,
            change_r_lo,
            change_r_hi,
        },
        private_tx_hash: ix.private_tx_hash,
        transfers: &[],
    }
    .verify()
    .map_err(VaultError::from)?;

    invoke_transact(spp_accounts, ix.transact)
}
