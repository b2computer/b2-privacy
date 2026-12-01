//! The vault state account of a `mainnet-beta` build: the SOL the vault took
//! in through shields, minus the SOL it paid out through unshields. A shield
//! above `MAX_DEPOSIT_LAMPORTS`, or one that would take the total above
//! `MAX_TOTAL_LAMPORTS`, fails; a release never fails on the total. Deposits
//! whose amount and asset are not public (from shielded funds) are refused,
//! so every deposit the vault program takes is counted.

use pinocchio::{address::address_eq, error::ProgramError, AccountView, Address, ProgramResult};
use spr_interface::instruction::instruction_data::transact::InterfaceTransfer;

use crate::{
    error::VaultError,
    instructions::{deposit, process_deposit_ix, process_release_ix, release},
};

/// Creates the vault state account; the instruction tags 0 to 2 are `crate::tag`.
pub const INIT_STATE: u8 = 3;

pub const STATE_SEED: &[u8] = b"state";
/// `find_program_address([b"state"], ID)`; `tests/mainnet_beta.rs` derives it again.
pub const STATE_PDA: Address = Address::from_str_const("B2jzvP9AXmgZENoWgAmEZpQKSN3C8AMjN2McqA6xNo8h");
pub const STATE_BUMP: u8 = 251;

pub const MAX_DEPOSIT_LAMPORTS: u64 = 1_000_000_000;
pub const MAX_TOTAL_LAMPORTS: u64 = 25_000_000_000;

/// Version, bump, six zero bytes, then the total in lamports (u64, little-endian).
pub const STATE_LEN: usize = 16;
const VERSION: u8 = 1;
const TOTAL: core::ops::Range<usize> = 8..16;

const SYSTEM_PROGRAM: Address = Address::from_str_const("11111111111111111111111111111111");

/// The total after a shield of `amount` lamports under explicit limits, or why the shield fails.
pub fn total_after_deposit_with_limits(total: u64, amount: u64, max_deposit: u64, max_total: u64) -> Result<u64, VaultError> {
    if amount > max_deposit {
        return Err(VaultError::DepositAboveCap);
    }
    match total.checked_add(amount) {
        Some(next) if next <= max_total => Ok(next),
        _ => Err(VaultError::VaultCapReached),
    }
}

/// The total after a shield of `amount` lamports under the default limits, or why the shield fails.
pub fn total_after_deposit(total: u64, amount: u64) -> Result<u64, VaultError> {
    total_after_deposit_with_limits(total, amount, MAX_DEPOSIT_LAMPORTS, MAX_TOTAL_LAMPORTS)
}

/// The total after an unshield of `amount` lamports; it stops at zero.
pub fn total_after_release(total: u64, amount: u64) -> u64 {
    total.saturating_sub(amount)
}

fn update(state: &AccountView, next: impl FnOnce(u64) -> Result<u64, VaultError>) -> ProgramResult {
    if !address_eq(state.address(), &STATE_PDA) || !state.owned_by(&crate::ID) || !state.is_writable() || state.data_len() != STATE_LEN {
        return Err(VaultError::WrongStateAccount.into());
    }
    let mut state = state.clone();
    let mut data = state.try_borrow_mut()?;
    if data[0] != VERSION {
        return Err(VaultError::WrongStateAccount.into());
    }
    let mut bytes = [0u8; 8];
    bytes.copy_from_slice(&data[TOTAL]);
    let total = next(u64::from_le_bytes(bytes))?;
    data[TOTAL].copy_from_slice(&total.to_le_bytes());
    Ok(())
}

/// Counts a shield of `amount` lamports of SOL; fails above either cap.
pub fn record_deposit(state: &AccountView, amount: u64) -> ProgramResult {
    record_deposit_with_limits(state, amount, MAX_DEPOSIT_LAMPORTS, MAX_TOTAL_LAMPORTS)
}

/// Counts a shield of `amount` lamports of SOL against explicit limits; fails above either cap.
pub fn record_deposit_with_limits(state: &AccountView, amount: u64, max_deposit: u64, max_total: u64) -> ProgramResult {
    update(state, |total| total_after_deposit_with_limits(total, amount, max_deposit, max_total))
}

/// Counts an unshield of `amount` lamports of SOL (zero for anything else).
pub fn record_release(state: &AccountView, amount: u64) -> ProgramResult {
    update(state, |total| Ok(total_after_release(total, amount)))
}

/// A deposit: on `mainnet` (with `config`), the state account and then the config
/// account come last (config provides adjustable limits, defaulting to 1 SOL / 25 SOL
/// until `SET_LIMITS` is called). On `mainnet-beta`, the state account comes last alone.
pub fn process_capped_deposit_ix(accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    #[cfg(not(feature = "beta-circuits"))]
    let (max_deposit, max_total, state, rest) = {
        let (last, before_last) = accounts.split_last_mut().ok_or(ProgramError::NotEnoughAccountKeys)?;
        if address_eq(last.address(), &STATE_PDA) {
            return Err(VaultError::OutdatedClient.into());
        }
        let (max_deposit, max_total) = crate::config::limits(last)?;
        let (state, rest) = before_last.split_last_mut().ok_or(ProgramError::NotEnoughAccountKeys)?;
        (max_deposit, max_total, state, rest)
    };
    #[cfg(feature = "beta-circuits")]
    let (max_deposit, max_total, state, rest) = {
        let (state, rest) = accounts.split_last_mut().ok_or(ProgramError::NotEnoughAccountKeys)?;
        (MAX_DEPOSIT_LAMPORTS, MAX_TOTAL_LAMPORTS, state, rest)
    };
    let ix = deposit::parse(data)?;
    match ix.interface_transfer {
        Some(leg @ InterfaceTransfer::SolDeposit { .. }) if ix.interface_transfers == 1 => {
            record_deposit_with_limits(state, leg.amount(), max_deposit, max_total)?
        }
        _ => return Err(VaultError::AssetNotAllowed.into()),
    }
    process_deposit_ix(rest, data)
}

/// A release: the state account comes last, after the release's own list.
/// An unshield of SOL lowers the total by its amount; nothing here can make a
/// release fail but a wrong state account.
pub fn process_capped_release_ix(accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let (state, rest) = accounts.split_last_mut().ok_or(ProgramError::NotEnoughAccountKeys)?;
    let ix = release::parse(data)?;
    let paid_out = match ix.interface_transfer {
        Some(leg @ InterfaceTransfer::SolWithdrawal { .. }) if ix.interface_transfers == 1 => leg.amount(),
        _ => 0,
    };
    record_release(state, paid_out)?;
    process_release_ix(rest, data)
}

/// Creates the state account at `STATE_PDA`, owned by this program, with a
/// total of zero. Accounts: payer (signer, writable), the state account
/// (writable), the System Program. Anyone may pay for it; it is made once.
pub fn process_init_state_ix(accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [payer, state, system] = &accounts[..] else {
        return Err(VaultError::UnexpectedAccounts.into());
    };
    if !data.is_empty() {
        return Err(ProgramError::InvalidInstructionData);
    }
    if !payer.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if !address_eq(state.address(), &STATE_PDA) || !state.is_writable() {
        return Err(VaultError::WrongStateAccount.into());
    }
    if !address_eq(system.address(), &SYSTEM_PROGRAM) {
        return Err(ProgramError::IncorrectProgramId);
    }
    if state.owned_by(&crate::ID) {
        return Err(ProgramError::AccountAlreadyInitialized);
    }
    create(payer, state, system)?;
    let mut state = state.clone();
    let mut bytes = state.try_borrow_mut()?;
    bytes.fill(0);
    bytes[0] = VERSION;
    bytes[1] = STATE_BUMP;
    Ok(())
}

/// Funds the PDA to rent exemption, then allocates and assigns it with the
/// PDA's signature. Unlike `CreateAccount`, this also works when someone has
/// already sent lamports to the address.
#[cfg(any(target_os = "solana", target_arch = "bpf"))]
fn create(payer: &AccountView, state: &AccountView, system: &AccountView) -> ProgramResult {
    use pinocchio::{
        cpi::{invoke, invoke_signed, Seed, Signer},
        instruction::{InstructionAccount, InstructionView},
        sysvars::{rent::Rent, Sysvar},
    };
    let missing = Rent::get()?.try_minimum_balance(STATE_LEN)?.saturating_sub(state.lamports());
    if missing > 0 {
        let mut transfer = [0u8; 12];
        transfer[..4].copy_from_slice(&2u32.to_le_bytes());
        transfer[4..].copy_from_slice(&missing.to_le_bytes());
        let metas = [InstructionAccount::writable_signer(payer.address()), InstructionAccount::writable(state.address())];
        invoke(&InstructionView { program_id: system.address(), data: &transfer, accounts: &metas }, &[payer, state])?;
    }
    let bump = [STATE_BUMP];
    let seeds = [Seed::from(STATE_SEED), Seed::from(&bump)];
    let signer = [Signer::from(&seeds)];
    let metas = [InstructionAccount::writable_signer(state.address())];
    let mut allocate = [0u8; 12];
    allocate[..4].copy_from_slice(&8u32.to_le_bytes());
    allocate[4..].copy_from_slice(&(STATE_LEN as u64).to_le_bytes());
    invoke_signed(&InstructionView { program_id: system.address(), data: &allocate, accounts: &metas }, &[state], &signer)?;
    let mut assign = [0u8; 36];
    assign[..4].copy_from_slice(&1u32.to_le_bytes());
    assign[4..].copy_from_slice(crate::ID.as_array());
    invoke_signed(&InstructionView { program_id: system.address(), data: &assign, accounts: &metas }, &[state], &signer)
}

#[cfg(not(any(target_os = "solana", target_arch = "bpf")))]
fn create(_payer: &AccountView, _state: &AccountView, _system: &AccountView) -> ProgramResult {
    Err(ProgramError::InvalidArgument)
}
