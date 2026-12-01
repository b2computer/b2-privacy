// Modified from zolana sdk-tests/timelock-escrow/program/src/instructions/shared.rs
// at cli-v0.10.0 (Apache-2.0): the escrow authority, one PDA per creator,
// became the vault authority, one PDA for the program; the timelock check
// was removed; the account list is checked exactly.

#[cfg(any(target_os = "solana", target_arch = "bpf"))]
use light_program_profiler::profile;
#[cfg(any(target_os = "solana", target_arch = "bpf"))]
use pinocchio::cpi::{Seed, Signer};
use pinocchio::{address::address_eq, error::ProgramError, AccountView, Address, ProgramResult};
use spr_interface::{
    instruction::instruction_data::transact::{InterfaceTransfer, TransactIxDataRef},
    PROGRAM_ID_PUBKEY, SPL_TOKEN_PROGRAM_ID,
};
use spr_program::PublicTransfer;
#[cfg(any(target_os = "solana", target_arch = "bpf"))]
use spr_program::cpi::{SppTransactAccounts, TransactAccountsError};
use wincode::{config::DefaultConfig, SchemaReadOwned};

use crate::{error::VaultError, VAULT_BUMP, VAULT_PDA, VAULT_TREE};

/// The pool's tag for an X25519 public key, which every R carries.
const ONETIME_KEY_TAG: u8 = 4;

const SYSTEM_PROGRAM: Address = Address::from_str_const("11111111111111111111111111111111");

/// Positions in the privacy program's CPI account list, after the vault
/// program's own accounts: payer, output tree, the privacy program, the
/// System Program, then one input tree per tree context, one nullifier PDA
/// per input, the owner signers, the vault PDA, and the settlement group of
/// a public leg if there is one.
pub mod spp {
    pub const PAYER: usize = 0;
    pub const OUTPUT_TREE: usize = 1;
    pub const PROGRAM: usize = 2;
    pub const SYSTEM: usize = 3;
    pub const INPUT_TREE: usize = 4;
    pub const NULLIFIERS: usize = 5;
}

/// The most vault outputs one instruction creates, so the most R values it carries.
pub const MAX_VAULT_OUTPUTS: usize = 2;

/// An instruction's data: its own arguments, then the privacy program's
/// transact data, parsed once. Every failure is an error, never a panic.
pub struct IxData<'a, A> {
    pub args: A,
    pub private_tx_hash: &'a [u8; 32],
    pub transact: &'a [u8],
    pub inputs: usize,
    pub outputs: usize,
    pub tree_contexts: usize,
    pub interface_transfers: usize,
    /// The public leg, if the transaction has exactly one.
    pub interface_transfer: Option<InterfaceTransfer>,
    /// One message per vault output, each a vault-tagged R; only valid ones are kept.
    pub messages: usize,
    pub onetime_keys: [[u8; 33]; MAX_VAULT_OUTPUTS],
    pub messages_valid: bool,
}

impl<'a, A: SchemaReadOwned<DefaultConfig, Dst = A>> IxData<'a, A> {
    pub fn parse(data: &'a [u8]) -> Result<Self, VaultError> {
        let mut transact = data;
        let args = wincode::deserialize_from(&mut transact).map_err(|_| VaultError::InvalidInstructionData)?;
        let parsed = TransactIxDataRef::from_bytes(transact).map_err(|_| VaultError::InvalidInstructionData)?;
        let mut onetime_keys = [[0u8; 33]; MAX_VAULT_OUTPUTS];
        let mut messages_valid = parsed.messages.len() <= MAX_VAULT_OUTPUTS;
        for (slot, message) in parsed.messages.iter().take(MAX_VAULT_OUTPUTS).enumerate() {
            match <&[u8; 33]>::try_from(message.data) {
                Ok(key) if address_eq(&Address::new_from_array(*message.view_tag), &VAULT_PDA) && key[0] == ONETIME_KEY_TAG => onetime_keys[slot] = *key,
                _ => messages_valid = false,
            }
        }
        Ok(Self {
            args,
            private_tx_hash: parsed.private_tx_hash,
            transact,
            inputs: parsed.inputs.len(),
            outputs: parsed.outputs.len(),
            tree_contexts: parsed.tree_contexts.len(),
            interface_transfers: parsed.interface_transfers.len(),
            interface_transfer: match parsed.interface_transfers.as_slice() {
                [transfer] => Some(*transfer),
                _ => None,
            },
            messages: parsed.messages.len(),
            onetime_keys,
            messages_valid,
        })
    }

    /// One tree context, `legs` public legs, exactly two outputs, an input
    /// count the instruction's circuits cover, and one valid R per vault output.
    pub fn require_shape(&self, inputs: core::ops::RangeInclusive<usize>, vault_outputs: usize, legs: usize) -> Result<(), VaultError> {
        if self.tree_contexts != 1
            || self.interface_transfers != legs
            || self.outputs != 2
            || !inputs.contains(&self.inputs)
            || self.messages != vault_outputs
            || !self.messages_valid
        {
            return Err(VaultError::UnsupportedTransaction);
        }
        Ok(())
    }

    /// The circuit public inputs for the R of vault output `slot` (`crate::key_fields`).
    pub fn key_fields(&self, slot: usize) -> [[u8; 32]; 2] {
        crate::key_fields(&self.onetime_keys[slot])
    }
}

/// The accounts an instruction must receive, and nothing else.
pub struct ExpectedAccounts<'a> {
    /// The vault program's own accounts, ahead of the CPI list.
    pub own: usize,
    /// The only addresses that may sign.
    pub signers: &'a [&'a Address],
    /// The privacy program's payer.
    pub payer: &'a Address,
    /// Owner signers the CPI passes ahead of the vault PDA.
    pub owner_signers: &'a [&'a Address],
    pub inputs: usize,
    /// The public leg whose settlement group follows the vault PDA.
    pub leg: Option<InterfaceTransfer>,
}

/// A public leg as its settlement group names it: the transfer both proofs
/// bind, and for a deposit the account that must sign for its source.
pub struct Settlement {
    pub transfer: PublicTransfer,
    pub source_signer: Option<Address>,
}

/// Reads a public leg's settlement group (`InterfaceTransfer`'s layout).
/// SOL legs settle against 32 zero bytes as their mint; SPL legs must use the
/// classic SPL Token program.
fn settlement(group: &[AccountView], leg: InterfaceTransfer) -> Result<Settlement, VaultError> {
    if group.len() != leg.settlement_account_count() {
        return Err(VaultError::UnexpectedAccounts);
    }
    let at = |index: usize| *group[index].address();
    let classic_token = |index: usize| {
        if address_eq(group[index].address(), &Address::new_from_array(SPL_TOKEN_PROGRAM_ID)) {
            Ok(())
        } else {
            Err(VaultError::UnsupportedTokenProgram)
        }
    };
    let transfer = |mint: Address, is_deposit: bool, account: Address| PublicTransfer {
        mint,
        is_deposit,
        amount: leg.amount(),
        account,
    };
    Ok(match leg {
        // sol_interface, user account
        InterfaceTransfer::SolDeposit { .. } => Settlement {
            transfer: transfer(Address::new_from_array([0; 32]), true, at(1)),
            source_signer: Some(at(1)),
        },
        InterfaceTransfer::SolWithdrawal { .. } => Settlement {
            transfer: transfer(Address::new_from_array([0; 32]), false, at(1)),
            source_signer: None,
        },
        // mint, spl_interface, token_authority, user_token_account, token_program
        InterfaceTransfer::SplDeposit { .. } => {
            classic_token(4)?;
            Settlement {
                transfer: transfer(at(0), true, at(3)),
                source_signer: Some(at(2)),
            }
        }
        // cpi_authority, mint, spl_interface, user_token_account, token_program
        InterfaceTransfer::SplWithdrawal { .. } => {
            classic_token(4)?;
            Settlement {
                transfer: transfer(at(1), false, at(3)),
                source_signer: None,
            }
        }
    })
}

/// Checks the whole account list before anything else reads it: signers,
/// count, the privacy and System programs, both trees, the owner signers,
/// the vault PDA and a public leg's settlement group. Returns the privacy
/// program's part of the list and the leg's settlement.
pub fn check_accounts<'v>(
    accounts: &'v [AccountView],
    expected: &ExpectedAccounts<'_>,
) -> Result<(&'v [AccountView], Option<Settlement>), VaultError> {
    let pda_at = spp::NULLIFIERS + expected.inputs + expected.owner_signers.len();
    let group = expected.leg.map_or(0, |leg| leg.settlement_account_count());
    let spp_len = pda_at + 1 + group;
    let complete = accounts.len() == expected.own + spp_len;
    // The settlement group can only be read where the list has the right length.
    let settled = match expected.leg {
        Some(leg) if complete => Some(settlement(&accounts[expected.own + pda_at + 1..], leg)?),
        _ => None,
    };
    let source = settled.as_ref().and_then(|settled| settled.source_signer);
    for account in accounts {
        if account.is_signer()
            && !expected.signers.iter().any(|signer| address_eq(account.address(), signer))
            && !source.is_some_and(|source| address_eq(account.address(), &source))
        {
            return Err(VaultError::UnexpectedSigner);
        }
    }
    if !complete {
        return Err(VaultError::UnexpectedAccounts);
    }
    let cpi = &accounts[expected.own..];
    let at = |index: usize| cpi[index].address();
    if !address_eq(at(spp::PAYER), expected.payer) || !cpi[spp::PAYER].is_signer() {
        return Err(VaultError::UnexpectedSigner);
    }
    if !address_eq(at(spp::PROGRAM), &PROGRAM_ID_PUBKEY) {
        return Err(VaultError::InvalidShieldedPoolProgram);
    }
    if !address_eq(at(spp::SYSTEM), &SYSTEM_PROGRAM) {
        return Err(VaultError::UnexpectedAccounts);
    }
    if !address_eq(at(spp::OUTPUT_TREE), &VAULT_TREE) || !address_eq(at(spp::INPUT_TREE), &VAULT_TREE) {
        return Err(VaultError::WrongTree);
    }
    let owners = spp::NULLIFIERS + expected.inputs;
    for (offset, owner) in expected.owner_signers.iter().enumerate() {
        if !address_eq(at(owners + offset), owner) {
            return Err(VaultError::UnexpectedAccounts);
        }
    }
    if !address_eq(at(pda_at), &VAULT_PDA) {
        return Err(VaultError::MissingVaultAuthority);
    }
    Ok((cpi, settled))
}

/// The bump an instruction names must be the vault PDA's.
pub fn check_bump(bump: u8) -> Result<(), VaultError> {
    if bump != VAULT_BUMP {
        return Err(VaultError::WrongVaultBump);
    }
    #[cfg(any(target_os = "solana", target_arch = "bpf"))]
    {
        let derived = Address::create_program_address(&[crate::VAULT_PDA_SEED, &[bump]], &crate::ID)
            .map_err(|_| VaultError::WrongVaultBump)?;
        if !address_eq(&derived, &VAULT_PDA) {
            return Err(VaultError::WrongVaultBump);
        }
    }
    Ok(())
}

/// The vault PDA signs the privacy program's transact; only this program can.
#[cfg(any(target_os = "solana", target_arch = "bpf"))]
#[inline(never)]
#[profile]
pub fn invoke_transact(spp_accounts: &[AccountView], transact: &[u8]) -> ProgramResult {
    let signer_pdas = [&VAULT_PDA];
    let spp = SppTransactAccounts::new(spp_accounts, &signer_pdas).map_err(transact_accounts_error)?;
    let bump = [VAULT_BUMP];
    let seeds = [Seed::from(crate::VAULT_PDA_SEED), Seed::from(&bump)];
    spp.invoke::<16>(transact, &[Signer::from(&seeds)])
}

#[cfg(not(any(target_os = "solana", target_arch = "bpf")))]
pub fn invoke_transact(_spp_accounts: &[AccountView], _transact: &[u8]) -> ProgramResult {
    Err(ProgramError::InvalidArgument)
}

#[cfg(any(target_os = "solana", target_arch = "bpf"))]
fn transact_accounts_error(error: TransactAccountsError) -> ProgramError {
    match error {
        TransactAccountsError::InvalidSppProgram => VaultError::InvalidShieldedPoolProgram.into(),
        TransactAccountsError::MissingPdaSigner { .. } => VaultError::MissingVaultAuthority.into(),
        TransactAccountsError::NotEnoughAccounts => ProgramError::NotEnoughAccountKeys,
    }
}
