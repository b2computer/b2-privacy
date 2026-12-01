//! The config account: `TREASURY_OWNER` (the claim the B2 fee outputs of
//! vault_universal and unshield must carry) and, in v2 (after `SET_LIMITS`),
//! the adjustable pool limits (`max_shield_lamports` and `max_total_lamports`).
//! Existing v1 fields (`0..40`) keep their exact meaning and offsets.

use pinocchio::{address::address_eq, error::ProgramError, AccountView, Address, ProgramResult, Resize};

use crate::error::VaultError;

/// Creates or updates the config account's `TREASURY_OWNER`.
/// Tags 0..=2 are `crate::tag`, 3 is `state::INIT_STATE`.
pub const INIT_CONFIG: u8 = 4;

/// Sets `max_shield_lamports` and `max_total_lamports` on the config account
/// (extending v1 40 bytes -> v2 56 bytes safely), signed by the upgrade authority.
pub const SET_LIMITS: u8 = 5;

const BPF_LOADER_UPGRADEABLE: Address = Address::from_str_const("BPFLoaderUpgradeab1e11111111111111111111111");
/// This program's ProgramData account: `find_program_address([ID], BPF_LOADER_UPGRADEABLE)`; `tests/locks.rs` derives it again.
#[cfg(not(feature = "mainnet-id"))]
pub const PROGRAM_DATA: Address = Address::from_str_const("DyaKpD8T51VvbxVjNEQQBf8oBvGKByk29J4YvrDeatKM");
#[cfg(feature = "mainnet-id")]
pub const PROGRAM_DATA: Address = Address::from_str_const("FMRtDzwzMd6ESNbg4eJdi1FtG1EVqJcQRPpPdjSYNC9H");
/// `UpgradeableLoaderState::ProgramData`: tag 3 (u32), slot (u64), then `Option<Pubkey>` (1 + 32 bytes).
const PROGRAM_DATA_HEADER: usize = 45;

pub const CONFIG_SEED: &[u8] = b"config";
/// `find_program_address([b"config"], ID)`; `tests/constants.rs` derives it again.
#[cfg(not(feature = "mainnet-id"))]
pub const CONFIG_PDA: Address = Address::from_str_const("C8tUdWUiNndeiu6U2DMdsy2mey9mBzuSbhJjqWTA8xYx");
#[cfg(not(feature = "mainnet-id"))]
pub const CONFIG_BUMP: u8 = 255;
#[cfg(feature = "mainnet-id")]
pub const CONFIG_PDA: Address = Address::from_str_const("xTmnX1SFtLCM4a64PosQM1kwbJfEMuhPjUTTUCKrt1f");
#[cfg(feature = "mainnet-id")]
pub const CONFIG_BUMP: u8 = 254;

/// v1 layout: version (1), bump (1), six zero bytes, then `TREASURY_OWNER` (32 bytes, big-endian).
pub const CONFIG_LEN: usize = 40;
/// v2 layout: v1 fields at `0..40`, then `max_shield_lamports` (u64 LE) at `40..48` and `max_total_lamports` (u64 LE) at `48..56`.
pub const CONFIG_LEN_V2: usize = 56;
const VERSION_V1: u8 = 1;
const VERSION_V2: u8 = 2;
const TREASURY_OWNER: core::ops::Range<usize> = 8..40;
const MAX_SHIELD: core::ops::Range<usize> = 40..48;
const MAX_TOTAL: core::ops::Range<usize> = 48..56;

/// Default limits while the config account is still v1 (before `SET_LIMITS` is called): 1 SOL per shield, 25 SOL in total.
pub const DEFAULT_MAX_SHIELD_LAMPORTS: u64 = 1_000_000_000;
pub const DEFAULT_MAX_TOTAL_LAMPORTS: u64 = 25_000_000_000;

/// The BN254 scalar field modulus, big-endian: a claim is a field element below it.
const MODULUS: [u8; 32] = [
    0x30, 0x64, 0x4e, 0x72, 0xe1, 0x31, 0xa0, 0x29, 0xb8, 0x50, 0x45, 0xb6, 0x81, 0x81, 0x58, 0x5d, 0x28, 0x33, 0xe8,
    0x48, 0x79, 0xb9, 0x70, 0x91, 0x43, 0xe1, 0xf5, 0x93, 0xf0, 0x00, 0x00, 0x01,
];

const SYSTEM_PROGRAM: Address = Address::from_str_const("11111111111111111111111111111111");

/// Parses `TREASURY_OWNER` from raw config account bytes (v1 or v2).
pub fn parse_treasury_owner(data: &[u8]) -> Result<[u8; 32], VaultError> {
    let valid = (data.len() == CONFIG_LEN && data[0] == VERSION_V1)
        || (data.len() == CONFIG_LEN_V2 && data[0] == VERSION_V2);
    if !valid {
        return Err(VaultError::WrongConfigAccount);
    }
    let mut owner = [0u8; 32];
    owner.copy_from_slice(&data[TREASURY_OWNER]);
    Ok(owner)
}

/// Parses `(max_shield_lamports, max_total_lamports)` from raw config account bytes.
/// A v1 account (before `SET_LIMITS`) returns the default limits (1 SOL, 25 SOL).
pub fn parse_limits(data: &[u8]) -> Result<(u64, u64), VaultError> {
    if data.len() == CONFIG_LEN && data[0] == VERSION_V1 {
        return Ok((DEFAULT_MAX_SHIELD_LAMPORTS, DEFAULT_MAX_TOTAL_LAMPORTS));
    }
    if data.len() == CONFIG_LEN_V2 && data[0] == VERSION_V2 {
        let mut s = [0u8; 8];
        let mut t = [0u8; 8];
        s.copy_from_slice(&data[MAX_SHIELD]);
        t.copy_from_slice(&data[MAX_TOTAL]);
        return Ok((u64::from_le_bytes(s), u64::from_le_bytes(t)));
    }
    Err(VaultError::WrongConfigAccount)
}

/// `TREASURY_OWNER` from the config account, which must be this program's (v1 or v2).
pub fn treasury_owner(config: &AccountView) -> Result<[u8; 32], VaultError> {
    if !address_eq(config.address(), &CONFIG_PDA) || !config.owned_by(&crate::ID) {
        return Err(VaultError::WrongConfigAccount);
    }
    let data = config.try_borrow().map_err(|_| VaultError::WrongConfigAccount)?;
    parse_treasury_owner(&data)
}

/// `(max_shield_lamports, max_total_lamports)` from the config account (v1 defaults to 1 SOL / 25 SOL).
pub fn limits(config: &AccountView) -> Result<(u64, u64), VaultError> {
    if !address_eq(config.address(), &CONFIG_PDA) || !config.owned_by(&crate::ID) {
        return Err(VaultError::WrongConfigAccount);
    }
    let data = config.try_borrow().map_err(|_| VaultError::WrongConfigAccount)?;
    parse_limits(&data)
}

/// Creates the config account at `CONFIG_PDA`, or updates `TREASURY_OWNER` (preserving v2 limits if set).
/// Accounts: the program's upgrade authority (signer, writable; pays the rent), the config account
/// (writable), the System Program, and this program's ProgramData account.
pub fn process_init_config_ix(accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [authority, config, system, program_data] = &accounts[..] else {
        return Err(VaultError::UnexpectedAccounts.into());
    };
    let owner: &[u8; 32] = data.try_into().map_err(|_| ProgramError::InvalidInstructionData)?;
    if *owner >= MODULUS {
        return Err(ProgramError::InvalidInstructionData);
    }
    if !authority.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    check_upgrade_authority(program_data, authority)?;
    if !address_eq(config.address(), &CONFIG_PDA) || !config.is_writable() {
        return Err(VaultError::WrongConfigAccount.into());
    }
    if !address_eq(system.address(), &SYSTEM_PROGRAM) {
        return Err(ProgramError::IncorrectProgramId);
    }
    if !config.owned_by(&crate::ID) {
        create(authority, config, system)?;
        let mut config = config.clone();
        let mut bytes = config.try_borrow_mut()?;
        bytes.fill(0);
        bytes[0] = VERSION_V1;
        bytes[1] = CONFIG_BUMP;
        bytes[TREASURY_OWNER].copy_from_slice(owner);
        return Ok(());
    }
    let len = config.data_len();
    if len != CONFIG_LEN && len != CONFIG_LEN_V2 {
        return Err(VaultError::WrongConfigAccount.into());
    }
    let mut config = config.clone();
    let mut bytes = config.try_borrow_mut()?;
    let version = if len == CONFIG_LEN_V2 { VERSION_V2 } else { VERSION_V1 };
    if bytes[0] != version {
        return Err(VaultError::WrongConfigAccount.into());
    }
    bytes[1] = CONFIG_BUMP;
    bytes[2..8].fill(0);
    bytes[TREASURY_OWNER].copy_from_slice(owner);
    Ok(())
}

/// Sets `max_shield_lamports` (u64 LE) and `max_total_lamports` (u64 LE) on the config account,
/// safely extending v1 (40 bytes) to v2 (56 bytes) while preserving `TREASURY_OWNER` at `8..40`.
/// Accounts: upgrade authority (signer, writable), config (writable), System Program, ProgramData.
pub fn process_set_limits_ix(accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [authority, config, system, program_data] = &accounts[..] else {
        return Err(VaultError::UnexpectedAccounts.into());
    };
    if data.len() != 16 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let mut s = [0u8; 8];
    let mut t = [0u8; 8];
    s.copy_from_slice(&data[0..8]);
    t.copy_from_slice(&data[8..16]);
    let max_shield = u64::from_le_bytes(s);
    let max_total = u64::from_le_bytes(t);
    if max_shield > max_total {
        return Err(ProgramError::InvalidInstructionData);
    }
    if !authority.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    check_upgrade_authority(program_data, authority)?;
    if !address_eq(config.address(), &CONFIG_PDA) || !config.is_writable() || !config.owned_by(&crate::ID) {
        return Err(VaultError::WrongConfigAccount.into());
    }
    if !address_eq(system.address(), &SYSTEM_PROGRAM) {
        return Err(ProgramError::IncorrectProgramId);
    }
    let len = config.data_len();
    {
        let existing = config.try_borrow().map_err(|_| VaultError::WrongConfigAccount)?;
        let valid = (len == CONFIG_LEN && existing[0] == VERSION_V1)
            || (len == CONFIG_LEN_V2 && existing[0] == VERSION_V2);
        if !valid {
            return Err(VaultError::WrongConfigAccount.into());
        }
    }
    if len == CONFIG_LEN {
        fund_rent(authority, config, system, CONFIG_LEN_V2)?;
        let mut resizable = config.clone();
        resizable.resize(CONFIG_LEN_V2)?;
    }
    let mut config = config.clone();
    let mut bytes = config.try_borrow_mut()?;
    bytes[0] = VERSION_V2;
    bytes[1] = CONFIG_BUMP;
    bytes[MAX_SHIELD].copy_from_slice(&max_shield.to_le_bytes());
    bytes[MAX_TOTAL].copy_from_slice(&max_total.to_le_bytes());
    Ok(())
}

/// `authority` must be the upgrade authority this program's ProgramData account records.
fn check_upgrade_authority(program_data: &AccountView, authority: &AccountView) -> ProgramResult {
    if !address_eq(program_data.address(), &PROGRAM_DATA) || !program_data.owned_by(&BPF_LOADER_UPGRADEABLE) {
        return Err(VaultError::NotUpgradeAuthority.into());
    }
    let data = program_data.try_borrow().map_err(|_| VaultError::NotUpgradeAuthority)?;
    if data.len() < PROGRAM_DATA_HEADER || data[..4] != [3, 0, 0, 0] || data[12] != 1 || data[13..PROGRAM_DATA_HEADER] != authority.address().as_array()[..] {
        return Err(VaultError::NotUpgradeAuthority.into());
    }
    Ok(())
}

#[cfg(any(target_os = "solana", target_arch = "bpf"))]
fn fund_rent(payer: &AccountView, target: &AccountView, system: &AccountView, len: usize) -> ProgramResult {
    use pinocchio::{
        cpi::invoke,
        instruction::{InstructionAccount, InstructionView},
        sysvars::{rent::Rent, Sysvar},
    };
    let missing = Rent::get()?.try_minimum_balance(len)?.saturating_sub(target.lamports());
    if missing > 0 {
        let mut transfer = [0u8; 12];
        transfer[..4].copy_from_slice(&2u32.to_le_bytes());
        transfer[4..].copy_from_slice(&missing.to_le_bytes());
        let metas = [InstructionAccount::writable_signer(payer.address()), InstructionAccount::writable(target.address())];
        invoke(&InstructionView { program_id: system.address(), data: &transfer, accounts: &metas }, &[payer, target])?;
    }
    Ok(())
}

#[cfg(not(any(target_os = "solana", target_arch = "bpf")))]
fn fund_rent(_payer: &AccountView, _target: &AccountView, _system: &AccountView, _len: usize) -> ProgramResult {
    Err(ProgramError::InvalidArgument)
}

/// Funds the PDA to rent exemption, then allocates and assigns it with the
/// PDA's signature (as `state::create` does on mainnet-beta).
#[cfg(any(target_os = "solana", target_arch = "bpf"))]
fn create(payer: &AccountView, config: &AccountView, system: &AccountView) -> ProgramResult {
    use pinocchio::{
        cpi::{invoke_signed, Seed, Signer},
        instruction::{InstructionAccount, InstructionView},
    };
    fund_rent(payer, config, system, CONFIG_LEN)?;
    let bump = [CONFIG_BUMP];
    let seeds = [Seed::from(CONFIG_SEED), Seed::from(&bump)];
    let signer = [Signer::from(&seeds)];
    let metas = [InstructionAccount::writable_signer(config.address())];
    let mut allocate = [0u8; 12];
    allocate[..4].copy_from_slice(&8u32.to_le_bytes());
    allocate[4..].copy_from_slice(&(CONFIG_LEN as u64).to_le_bytes());
    invoke_signed(&InstructionView { program_id: system.address(), data: &allocate, accounts: &metas }, &[config], &signer)?;
    let mut assign = [0u8; 36];
    assign[..4].copy_from_slice(&1u32.to_le_bytes());
    assign[4..].copy_from_slice(crate::ID.as_array());
    invoke_signed(&InstructionView { program_id: system.address(), data: &assign, accounts: &metas }, &[config], &signer)
}

#[cfg(not(any(target_os = "solana", target_arch = "bpf")))]
fn create(_payer: &AccountView, _config: &AccountView, _system: &AccountView) -> ProgramResult {
    Err(ProgramError::InvalidArgument)
}
