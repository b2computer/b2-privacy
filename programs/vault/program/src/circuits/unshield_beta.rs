//! Unshield: one vault UTXO, part or all of it paid out to a public account
//! (a token account, or a SOL account) in its own asset. Two vault outputs:
//! a zero-value one, then the change, both in the spent asset.

use spr_program::circuit::Utxo;
use spr_program::{
    circuit::{require, require_eq, CheckedTransaction, ConfidentialTransaction, DataUtxo, PublicInputs, UtxoTrait},
    CircuitError, TxContext,
};
use spr_program::{input, Field, UtxoOwner, ZkProgram};

use super::{spend::spend_vault_utxo, VaultTerms};

#[input]
#[derive(ZkProgram)]
pub struct Unshield {
    pub private: UnshieldPrivateInputs,
    pub public: UnshieldPublicInputs,
}

#[input]
#[derive(spr_program::ClientInputs)]
pub struct UnshieldPrivateInputs {
    pub tx_context: TxContext,
    /// The vault PDA as a UTXO owner; its hash is the public input.
    pub vault_owner: UtxoOwner,
    pub vault: Utxo,
    pub terms: VaultTerms,
    pub secret: Field,
    /// The public account paid: a token account of the spent mint, or a SOL account.
    pub recipient: [u8; 32],
    pub payout_amount: u64,
    pub change_amount: u64,
    pub change_claim: Field,
    pub zero_claim: Field,
}

#[input]
#[derive(PublicInputs)]
pub struct UnshieldPublicInputs {
    pub vault_owner_hash: Field,
    /// Each output's R (`crate::key_fields`): bound, not used.
    pub zero_r_lo: Field,
    pub zero_r_hi: Field,
    pub change_r_lo: Field,
    pub change_r_hi: Field,
}

impl Unshield {
    pub fn execute(&self) -> Result<CheckedTransaction, CircuitError> {
        let private = &self.private;
        let owner_hash = self.public.vault_owner_hash;
        require_eq(private.vault_owner.hash()?, owner_hash);
        let mut vault = spend_vault_utxo(&owner_hash, &private.vault, &private.terms, &private.secret)?;
        require(private.payout_amount != 0);

        // Everything moves into the change; the payout then leaves it, so
        // the change must be exactly what is left.
        let asset = vault.asset();
        let mut change = DataUtxo::<VaultTerms>::new_init(&private.vault_owner).with_asset(&asset)?;
        vault.transfer_all(&mut change)?;
        change.withdraw(&private.payout_amount, &private.recipient)?;
        require_eq(change.amount()?, private.change_amount);
        change.claim = private.change_claim;
        let mut zero = DataUtxo::<VaultTerms>::new_init(&private.vault_owner).with_asset(&asset)?;
        zero.claim = private.zero_claim;

        ConfidentialTransaction::new(&private.tx_context, &self.public)
            .with(vault)
            .with(zero)
            .with(change)
            .check()
    }
}
