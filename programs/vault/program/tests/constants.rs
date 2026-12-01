//! The program's constants against their derivations: the vault PDA and its
//! bump, the vault's owner hash, and tree 0.

use solana_pubkey::Pubkey;
use vault_program::{circuits::vault_authority, VAULT_BUMP, VAULT_OWNER_HASH, VAULT_PDA, VAULT_PDA_SEED, VAULT_TREE};

#[test]
fn vault_pda_and_bump() {
    let program = Pubkey::new_from_array(*vault_program::ID.as_array());
    let (pda, bump) = Pubkey::find_program_address(&[VAULT_PDA_SEED], &program);
    assert_eq!(pda.to_bytes(), *VAULT_PDA.as_array(), "VAULT_PDA should be {pda}");
    assert_eq!(bump, VAULT_BUMP, "VAULT_BUMP should be {bump}");
    assert_eq!(vault_authority().pda().as_array(), VAULT_PDA.as_array());
}

#[test]
fn vault_owner_hash() {
    let hash = vault_authority().owner_hash().expect("owner hash");
    assert_eq!(hash, VAULT_OWNER_HASH, "VAULT_OWNER_HASH should be {hash:?}");
}

#[test]
fn vault_tree_is_tree_zero() {
    let tree = spr_interface::pda::tree(0);
    assert_eq!(tree.to_bytes(), *VAULT_TREE.as_array(), "VAULT_TREE should be {tree}");
}
