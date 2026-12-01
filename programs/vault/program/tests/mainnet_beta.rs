//! The `mainnet-beta` build: its constants against their derivations, the
//! deposit caps and their arithmetic, and its verifying keys (the single-party
//! keys of docs/SETUP.md, none of them a test key).

use solana_pubkey::Pubkey;
use vault_program::{
    circuits::vault_authority,
    error::VaultError,
    state::{
        total_after_deposit, total_after_release, MAX_DEPOSIT_LAMPORTS, MAX_TOTAL_LAMPORTS, STATE_BUMP, STATE_LEN,
        STATE_PDA, STATE_SEED,
    },
    verifier, VAULT_BUMP, VAULT_OWNER_HASH, VAULT_PDA, VAULT_PDA_SEED,
};

const SOL: u64 = 1_000_000_000;
const SETUP: &str = include_str!("../../../../docs/SETUP.md");

fn program() -> Pubkey {
    Pubkey::new_from_array(*vault_program::ID.as_array())
}

#[test]
fn program_id_is_the_mainnet_beta_id() {
    assert_eq!(program().to_string(), "E8bEh76PeW959PQTa27YkzZhhkPcgBJwegY6QW43zmz6");
}

#[test]
fn vault_pda_bump_and_owner_hash() {
    let (pda, bump) = Pubkey::find_program_address(&[VAULT_PDA_SEED], &program());
    assert_eq!(pda.to_bytes(), *VAULT_PDA.as_array(), "VAULT_PDA should be {pda}");
    assert_eq!(bump, VAULT_BUMP, "VAULT_BUMP should be {bump}");
    assert_eq!(vault_authority().pda().as_array(), VAULT_PDA.as_array());
    let hash = vault_authority().owner_hash().expect("owner hash");
    assert_eq!(hash, VAULT_OWNER_HASH, "VAULT_OWNER_HASH should be {hash:?}");
}

#[test]
fn state_pda_and_bump() {
    let (pda, bump) = Pubkey::find_program_address(&[STATE_SEED], &program());
    assert_eq!(pda.to_bytes(), *STATE_PDA.as_array(), "STATE_PDA should be {pda}");
    assert_eq!(bump, STATE_BUMP, "STATE_BUMP should be {bump}");
    assert_eq!(STATE_LEN, 16);
}

#[test]
fn caps_are_one_sol_per_deposit_and_twenty_five_in_total() {
    assert_eq!(MAX_DEPOSIT_LAMPORTS, SOL);
    assert_eq!(MAX_TOTAL_LAMPORTS, 25 * SOL);
}

#[test]
fn a_deposit_above_one_sol_is_refused() {
    assert_eq!(total_after_deposit(0, SOL), Ok(SOL));
    assert_eq!(total_after_deposit(0, SOL + 1), Err(VaultError::DepositAboveCap));
    assert_eq!(total_after_deposit(0, u64::MAX), Err(VaultError::DepositAboveCap));
}

#[test]
fn deposits_fill_the_total_cap_and_the_next_is_refused() {
    let mut total = 0;
    for _ in 0..25 {
        total = total_after_deposit(total, SOL).expect("within the cap");
    }
    assert_eq!(total, 25 * SOL);
    assert_eq!(total_after_deposit(total, 1), Err(VaultError::VaultCapReached));
    assert_eq!(total_after_deposit(25 * SOL - 1, 1), Ok(25 * SOL));
    assert_eq!(total_after_deposit(25 * SOL - 1, 2), Err(VaultError::VaultCapReached));
}

#[test]
fn a_release_never_fails_and_lowers_the_total() {
    assert_eq!(total_after_release(25 * SOL, SOL), 24 * SOL);
    assert_eq!(total_after_deposit(total_after_release(25 * SOL, SOL), SOL), Ok(25 * SOL));
    // More than the total (SOL the vault holds without a counted deposit): the total stops at zero.
    assert_eq!(total_after_release(SOL, 2 * SOL), 0);
    assert_eq!(total_after_release(0, u64::MAX), 0);
}

#[test]
fn verifying_keys_are_the_recorded_single_party_keys() {
    let keys = [
        ("deposit", verifier::deposit::ZOLANA_VK_SHA256),
        ("release", verifier::release::ZOLANA_VK_SHA256),
        ("shield", verifier::shield::ZOLANA_VK_SHA256),
        ("transfer1", verifier::transfer1::ZOLANA_VK_SHA256),
        ("transfer2", verifier::transfer2::ZOLANA_VK_SHA256),
        ("unshield", verifier::unshield::ZOLANA_VK_SHA256),
    ];
    for (circuit, sha) in keys {
        let line = format!("| {circuit} | `vk.bin` | `{sha}` |");
        assert!(SETUP.contains(&line), "docs/SETUP.md does not record {circuit}'s verifying key {sha}");
    }
}

#[test]
fn no_verifying_key_is_a_test_key() {
    // The `zolana zk compile --test` verifying keys of the localnet build.
    let test_keys = [
        include_str!("../src/verifier/deposit.vk.rs"),
        include_str!("../src/verifier/release.vk.rs"),
        include_str!("../src/verifier/shield.vk.rs"),
        include_str!("../src/verifier/vault_universal.vk.rs"),
        include_str!("../src/verifier/unshield.vk.rs"),
    ];
    let beta = [
        verifier::deposit::ZOLANA_VK_SHA256,
        verifier::release::ZOLANA_VK_SHA256,
        verifier::shield::ZOLANA_VK_SHA256,
        verifier::transfer1::ZOLANA_VK_SHA256,
        verifier::transfer2::ZOLANA_VK_SHA256,
        verifier::unshield::ZOLANA_VK_SHA256,
    ];
    for sha in beta {
        assert!(!test_keys.iter().any(|test| test.contains(sha)), "{sha} is a test key");
    }
}

#[test]
fn state_errors_are_stable() {
    assert_eq!(VaultError::DepositAboveCap as u32, 9011);
    assert_eq!(VaultError::VaultCapReached as u32, 9012);
    assert_eq!(VaultError::AssetNotAllowed as u32, 9013);
    assert_eq!(VaultError::WrongStateAccount as u32, 9014);
}
