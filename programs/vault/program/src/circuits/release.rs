// Modified from zolana sdk-tests/timelock-escrow/program/src/circuits/withdraw.rs
// at cli-v0.10.0 (Apache-2.0): the creator and timelock checks became a
// secret check, the payout goes to a private recipient, and what is not paid
// out stays in the vault as change.

use spr_program::circuit::Utxo;
use spr_program::{
    circuit::{
        require, require_eq, CheckedTransaction, ConfidentialTransaction, DataUtxo, PublicInputs,
        TokenUtxos, UtxoTrait,
    },
    CircuitError, TxContext,
};
use spr_program::{input, Field, ShieldedAddress, UtxoOwner, ZkProgram};

use super::{spend::spend_vault_utxo, VaultTerms};

#[input]
#[derive(ZkProgram)]
pub struct Release {
    pub private: ReleasePrivateInputs,
    pub public: ReleasePublicInputs,
}

#[input]
#[derive(spr_program::ClientInputs)]
pub struct ReleasePrivateInputs {
    pub tx_context: TxContext,
    /// The vault PDA as a UTXO owner; its hash is the public input.
    pub vault_owner: UtxoOwner,
    pub vault: Utxo,
    pub terms: VaultTerms,
    pub secret: Field,
    /// The payout's owner: a one-time key.
    pub recipient: ShieldedAddress,
    pub payout_amount: u64,
    pub change_amount: u64,
    pub change_claim: Field,
}

#[input]
#[derive(PublicInputs)]
pub struct ReleasePublicInputs {
    /// The vault PDA's owner hash, which the program supplies: the spent UTXO
    /// and the change must be the vault's.
    pub vault_owner_hash: Field,
    /// The change output's R (`crate::key_fields`): bound, not used.
    pub change_r_lo: Field,
    pub change_r_hi: Field,
}

impl Release {
    pub fn execute(&self) -> Result<CheckedTransaction, CircuitError> {
        let private = &self.private;
        let owner_hash = self.public.vault_owner_hash;
        require_eq(private.vault_owner.hash()?, owner_hash);
        let mut vault = spend_vault_utxo(&owner_hash, &private.vault, &private.terms, &private.secret)?;
        require(private.payout_amount != 0);

        // Everything moves into the change; the payout then leaves it, so
        // the change must be exactly what is left.
        let mut change = DataUtxo::<VaultTerms>::new_init(&private.vault_owner).with_asset(&vault.asset())?;
        vault.transfer_all(&mut change)?;
        let mut payout = TokenUtxos::new_init(&private.recipient, &vault.asset());
        change.transfer(&mut payout, &private.payout_amount)?;
        require_eq(change.amount()?, private.change_amount);
        change.claim = private.change_claim;

        ConfidentialTransaction::new(&private.tx_context, &self.public)
            .with(vault)
            .with(payout)
            .with(change)
            .check()
    }
}
