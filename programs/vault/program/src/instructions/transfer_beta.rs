//! Transfer inside the vault: spends one or two vault UTXOs and creates a
//! payment and a change vault UTXO. The sponsor is the only signer; the
//! program signs for the vault PDA.

use light_program_profiler::profile;
use pinocchio::{error::ProgramError, AccountView, ProgramResult};
use spr_program::CompressedProof;
use wincode::{SchemaRead, SchemaWrite};

use crate::{
    error::VaultError,
    instructions::shared::{check_accounts, check_bump, invoke_transact, ExpectedAccounts, IxData},
    verifier::{transfer1, transfer2},
    VAULT_OWNER_HASH,
};

pub mod slot {
    pub const PAYMENT: usize = 0;
    pub const CHANGE: usize = 1;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, SchemaRead, SchemaWrite)]
pub struct TransferArgs {
    pub proof: CompressedProof,
    pub vault_bump: u8,
}

pub fn parse(data: &[u8]) -> Result<IxData<'_, TransferArgs>, VaultError> {
    IxData::<TransferArgs>::parse(data)
}

#[inline(never)]
#[profile]
pub fn process_transfer_ix(accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let ix = parse(data)?;
    check_bump(ix.args.vault_bump)?;
    let sponsor = *accounts.first().ok_or(ProgramError::NotEnoughAccountKeys)?.address();
    if !accounts[0].is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let (spp_accounts, _) = check_accounts(
        accounts,
        &ExpectedAccounts {
            own: 1,
            signers: &[&sponsor],
            payer: &sponsor,
            owner_signers: &[],
            inputs: ix.inputs,
            leg: None,
        },
    )?;
    ix.require_shape(1..=2, 2, 0)?;
    let [payment_r_lo, payment_r_hi] = ix.key_fields(0);
    let [change_r_lo, change_r_hi] = ix.key_fields(1);

    // The input count picks the circuit: the privacy proof fixes it too.
    let verified = if ix.inputs == 1 {
        transfer1::Verifier {
            proof: &ix.args.proof,
            public_inputs: transfer1::PublicInputs {
                vault_owner_hash: VAULT_OWNER_HASH,
                payment_r_lo,
                payment_r_hi,
                change_r_lo,
                change_r_hi,
            },
            private_tx_hash: ix.private_tx_hash,
            transfers: &[],
        }
        .verify()
    } else {
        transfer2::Verifier {
            proof: &ix.args.proof,
            public_inputs: transfer2::PublicInputs {
                vault_owner_hash: VAULT_OWNER_HASH,
                payment_r_lo,
                payment_r_hi,
                change_r_lo,
                change_r_hi,
            },
            private_tx_hash: ix.private_tx_hash,
            transfers: &[],
        }
        .verify()
    };
    verified.map_err(VaultError::from)?;

    invoke_transact(spp_accounts, ix.transact)
}
