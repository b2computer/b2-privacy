use spr_program::circuit::Utxo;
use spr_program::{
    circuit::{require_eq, DataUtxo, UtxoTrait},
    CircuitError, Field,
};

use super::{claim, VaultTerms};

/// Spends one vault UTXO: it must be the vault's, and `secret` must open
/// its claim. Each input of a transfer or release goes through here with its
/// own secret.
pub fn spend_vault_utxo(
    vault_owner_hash: &Field,
    utxo: &Utxo,
    terms: &VaultTerms,
    secret: &Field,
) -> Result<DataUtxo<VaultTerms>, CircuitError> {
    let input = DataUtxo::new_mut(utxo, terms)?.close();
    require_eq(input.owner().hash()?, *vault_owner_hash);
    require_eq(claim(secret)?, input.claim);
    Ok(input)
}
