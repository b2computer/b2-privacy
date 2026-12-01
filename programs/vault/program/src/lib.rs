// Modified from zolana sdk-tests/timelock-escrow/program/src/lib.rs at
// cli-v0.10.0 (Apache-2.0): escrow/withdraw became deposit/release/transfer,
// the per-creator escrow authority became one vault PDA, and the verifying
// keys load by feature.

#[cfg(any(feature = "circuits", feature = "wasm"))]
pub mod circuits;
#[cfg(all(
    any(feature = "circuits", feature = "wasm"),
    feature = "test-keys",
    not(feature = "build-circuits"),
    not(xark),
    not(xark_client)
))]
pub mod client;
#[cfg(all(
    any(feature = "test-keys", feature = "mainnet"),
    not(feature = "beta-circuits"),
    not(feature = "build-circuits"),
    not(xark),
    not(xark_client)
))]
pub mod config;
pub mod error;
#[cfg(all(feature = "circuits", not(feature = "build-circuits"), not(xark), not(xark_client)))]
pub mod onetime;
#[cfg(all(
    any(feature = "test-keys", feature = "mainnet-id"),
    not(feature = "build-circuits"),
    not(xark),
    not(xark_client)
))]
pub mod instructions;
#[cfg(all(
    feature = "test-keys",
    not(feature = "build-circuits"),
    not(xark),
    not(xark_client)
))]
pub mod verifier;

// The program's verifying keys load by feature. Circuit compilation
// (`build-circuits`, and Xark's own `xark`/`xark_client` builds) needs none.
// Only `test-keys` has verifiers so far: ceremony keys do not exist yet, so
// the program itself compiles with `test-keys` alone.
#[cfg(all(not(feature = "build-circuits"), not(xark), not(xark_client)))]
mod key_selection {
    #[cfg(not(any(feature = "test-keys", feature = "ceremony-keys", feature = "mainnet-id")))]
    compile_error!(
        "select the verifying keys: build with `--features test-keys` (insecure, localnet and tests only) or `--features ceremony-keys`"
    );
    #[cfg(all(feature = "test-keys", feature = "ceremony-keys"))]
    compile_error!("`test-keys` and `ceremony-keys` are mutually exclusive");
    #[cfg(all(feature = "mainnet", feature = "test-keys"))]
    compile_error!("a `mainnet` build must not contain the insecure test keys: drop `test-keys`");
    #[cfg(feature = "ceremony-keys")]
    compile_error!(
        "no ceremony verifying keys exist yet: the trusted setup ceremony is an open production gate (docs/PRODUCTION_GATES.md)"
    );
}

#[cfg(all(
    any(feature = "test-keys", feature = "mainnet-id"),
    not(feature = "build-circuits"),
    not(xark),
    not(xark_client)
))]
use pinocchio::{address::address_eq, error::ProgramError, AccountView, ProgramResult};

#[cfg(all(
    feature = "test-keys",
    not(feature = "build-circuits"),
    not(xark),
    not(xark_client)
))]
use crate::instructions::{process_deposit_ix, process_release_ix, process_transfer_ix};

use pinocchio::Address;

pub mod tag {
    pub const DEPOSIT: u8 = 0;
    pub const RELEASE: u8 = 1;
    pub const TRANSFER: u8 = 2;
}

/// Every vault UTXO is owned by the one PDA these seeds derive.
pub const VAULT_PDA_SEED: &[u8] = b"vault";

pub fn vault_seeds() -> [&'static [u8]; 1] {
    [VAULT_PDA_SEED]
}

/// `find_program_address([b"vault"], ID)`; `tests/constants.rs` derives it again.
#[cfg(not(feature = "mainnet-id"))] pub const VAULT_PDA: Address = Address::from_str_const("6XnFPBm5htqd7TcxZ6MPV58JEVg7vnLpzfwWZDAunWyE");
#[cfg(not(feature = "mainnet-id"))] pub const VAULT_BUMP: u8 = 254;

/// The owner hash of every vault UTXO: `PdaOwner::new(VAULT_PDA).owner_hash()`,
/// the public input of the transfer and release proofs.
#[cfg(not(feature = "mainnet-id"))] pub const VAULT_OWNER_HASH: [u8; 32] = [
    48, 9, 14, 168, 185, 110, 114, 248, 19, 132, 96, 248, 211, 2, 97, 88, 160, 218, 240, 127, 74, 211, 93, 22,
    102, 122, 243, 118, 188, 110, 21, 0,
];

/// The privacy pool's tree 0, `spr_interface::pda::tree(0)`: vault UTXOs are
/// read from and written to it only.
pub const VAULT_TREE: Address = Address::from_str_const("777pvSGe5LaBd9nCczvE2FXEauiwtfGJ5XRpjKyniGor");

/// The two field elements a vault output's 33-byte R is split into for a
/// circuit's public inputs: bytes 0..16 and 16..33, each right-aligned in 32
/// big-endian bytes.
pub fn key_fields(key: &[u8; 33]) -> [[u8; 32]; 2] {
    let mut lo = [0u8; 32];
    lo[16..].copy_from_slice(&key[..16]);
    let mut hi = [0u8; 32];
    hi[15..].copy_from_slice(&key[16..]);
    [lo, hi]
}

/// Domain of `claim = Poseidon(TAG_CLAIM, secret)`, ASCII "vltclaim".
pub const TAG_CLAIM: u64 = 0x766c_7463_6c61_696d;

/// Domain of a lock note's claim (`circuits::lock_owner`), ASCII "vltlockh".
pub const DOMAIN_LOCK: u64 = 0x766c_746c_6f63_6b68;

#[cfg(all(
    feature = "bpf-entrypoint",
    not(feature = "no-entrypoint"),
    any(feature = "test-keys", feature = "mainnet-id"),
    not(feature = "build-circuits"),
    not(xark),
    not(xark_client)
))]
mod entrypoint {
    pinocchio::entrypoint!(crate::process_instruction);
}

#[cfg(not(feature = "mainnet-id"))] pinocchio::address::declare_id!("793brjEpE1QmwpK9FxuxNfVdNEzmEdii4ao7FBZ12TPE");

#[cfg(all(
    any(feature = "test-keys", feature = "mainnet-id"),
    not(feature = "build-circuits"),
    not(xark),
    not(xark_client)
))]
pub fn process_instruction(
    program_id: &Address,
    accounts: &mut [AccountView],
    instruction_data: &[u8],
) -> ProgramResult {
    if !address_eq(program_id, &crate::ID) {
        return Err(ProgramError::IncorrectProgramId);
    }

    let (ix_tag, ix_data) = instruction_data
        .split_first()
        .ok_or(ProgramError::InvalidInstructionData)?;

    match *ix_tag {
        tag::DEPOSIT => process_deposit_ix(accounts, ix_data),
        tag::RELEASE => process_release_ix(accounts, ix_data),
        tag::TRANSFER => process_transfer_ix(accounts, ix_data),
        #[cfg(feature = "mainnet-id")] state::INIT_STATE => state::process_init_state_ix(accounts, ix_data),
        #[cfg(not(feature = "beta-circuits"))] config::INIT_CONFIG => config::process_init_config_ix(accounts, ix_data),
        #[cfg(not(feature = "beta-circuits"))] config::SET_LIMITS => config::process_set_limits_ix(accounts, ix_data),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

// The capped mainnet beta (feature `mainnet-beta`, docs/PRODUCTION_GATES.md):
// the single-party keys of docs/SETUP.md, the mainnet program ID, and the
// deposit caps of `state`. Everything it changes is below this line or a
// `cfg` on the line it applies to, so a build without it is the same binary.
#[cfg(feature = "mainnet-id")]
pub mod state;

#[cfg(all(feature = "mainnet-beta", not(feature = "build-circuits"), not(xark), not(xark_client)))]
#[path = "verifier/mainnet_beta/mod.rs"]
pub mod verifier;

#[cfg(all(feature = "mainnet-id", not(feature = "build-circuits"), not(xark), not(xark_client)))]
mod beta_key_selection {
    #[cfg(any(feature = "test-keys", feature = "ceremony-keys"))]
    compile_error!("a mainnet build carries its own keys (docs/SETUP.md, docs/mainnet-rollout.md): drop `test-keys` and `ceremony-keys`");
    #[cfg(all(feature = "mainnet", feature = "mainnet-beta"))]
    compile_error!("`mainnet` and `mainnet-beta` are two builds of the same program: select one");
}

// The program after the S5c upgrade: vault_universal's verifiers with the keys of docs/mainnet-rollout.md.
#[cfg(all(feature = "mainnet", not(feature = "mainnet-beta"), not(feature = "build-circuits"), not(xark), not(xark_client)))]
#[path = "verifier/mainnet/mod.rs"]
pub mod verifier;

// Deposits and releases go through the caps; transfers inside the vault do not change the total.
#[cfg(all(feature = "mainnet-id", not(feature = "build-circuits"), not(xark), not(xark_client)))]
use crate::{
    instructions::process_transfer_ix,
    state::{process_capped_deposit_ix as process_deposit_ix, process_capped_release_ix as process_release_ix},
};

#[cfg(feature = "mainnet-id")]
pinocchio::address::declare_id!("E8bEh76PeW959PQTa27YkzZhhkPcgBJwegY6QW43zmz6");

/// `find_program_address([b"vault"], ID)`; `tests/mainnet_beta.rs` derives it again.
#[cfg(feature = "mainnet-id")]
pub const VAULT_PDA: Address = Address::from_str_const("H1i7Fpy9LydKCLScP9YYwUfpnfa6Cxf7Z4Dzpfrc5U22");
#[cfg(feature = "mainnet-id")]
pub const VAULT_BUMP: u8 = 251;
#[cfg(feature = "mainnet-id")]
pub const VAULT_OWNER_HASH: [u8; 32] = [
    41, 8, 86, 155, 33, 27, 20, 252, 209, 48, 54, 188, 156, 211, 28, 210, 243, 105, 65, 59, 239, 25, 42, 229, 107,
    63, 198, 112, 230, 167, 158, 206,
];
