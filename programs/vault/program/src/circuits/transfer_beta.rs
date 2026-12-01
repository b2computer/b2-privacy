//! Transfers inside the vault: one or two vault UTXOs in, exactly two vault
//! UTXOs out, payment then change. The payment may be zero; the change is
//! always a real output.

use spr_program::circuit::Utxo;
use spr_program::{
    circuit::{
        require, require_eq, CheckedTransaction, ConfidentialTransaction, DataUtxo, PublicInputs,
        UtxoTrait,
    },
    CircuitError, TxContext,
};
use spr_program::{input, Field, UtxoOwner, ZkProgram};

use super::{spend::spend_vault_utxo, VaultTerms};

#[input]
#[derive(ZkProgram)]
pub struct Transfer1 {
    pub private: Transfer1PrivateInputs,
    pub public: Transfer1PublicInputs,
}

#[input]
#[derive(spr_program::ClientInputs)]
pub struct Transfer1PrivateInputs {
    pub tx_context: TxContext,
    /// The vault PDA as a UTXO owner; its hash is the public input.
    pub vault_owner: UtxoOwner,
    pub input: Utxo,
    pub terms: VaultTerms,
    pub secret: Field,
    pub payment_amount: u64,
    pub payment_claim: Field,
    pub change_amount: u64,
    pub change_claim: Field,
}

#[input]
#[derive(PublicInputs)]
pub struct Transfer1PublicInputs {
    /// The vault PDA's owner hash, which the program supplies.
    pub vault_owner_hash: Field,
    /// Each output's R (`crate::key_fields`): bound, not used.
    pub payment_r_lo: Field,
    pub payment_r_hi: Field,
    pub change_r_lo: Field,
    pub change_r_hi: Field,
}

#[input]
#[derive(ZkProgram)]
pub struct Transfer2 {
    pub private: Transfer2PrivateInputs,
    pub public: Transfer2PublicInputs,
}

#[input]
#[derive(spr_program::ClientInputs)]
pub struct Transfer2PrivateInputs {
    pub tx_context: TxContext,
    pub vault_owner: UtxoOwner,
    pub input_a: Utxo,
    pub terms_a: VaultTerms,
    pub secret_a: Field,
    pub input_b: Utxo,
    pub terms_b: VaultTerms,
    pub secret_b: Field,
    pub payment_amount: u64,
    pub payment_claim: Field,
    pub change_amount: u64,
    pub change_claim: Field,
}

#[input]
#[derive(PublicInputs)]
pub struct Transfer2PublicInputs {
    pub vault_owner_hash: Field,
    pub payment_r_lo: Field,
    pub payment_r_hi: Field,
    pub change_r_lo: Field,
    pub change_r_hi: Field,
}

/// The two vault outputs: every input moves into the change, the payment
/// then leaves it, and the change must be exactly what is left. So the
/// outputs sum to the inputs, and a payment larger than them cannot be built.
fn outputs(
    vault_owner: &UtxoOwner,
    inputs: &mut [&mut DataUtxo<VaultTerms>],
    payment_amount: &u64,
    payment_claim: &Field,
    change_amount: &u64,
    change_claim: &Field,
) -> Result<(DataUtxo<VaultTerms>, DataUtxo<VaultTerms>), CircuitError> {
    let asset = inputs[0].asset();
    let mut change = DataUtxo::<VaultTerms>::new_init(vault_owner).with_asset(&asset)?;
    for input in inputs.iter_mut() {
        input.transfer_all(&mut change)?;
    }
    let mut payment = DataUtxo::<VaultTerms>::new_init(vault_owner).with_asset(&asset)?;
    change.transfer(&mut payment, payment_amount)?;
    require_eq(change.amount()?, *change_amount);
    payment.claim = *payment_claim;
    change.claim = *change_claim;
    Ok((payment, change))
}

impl Transfer1 {
    pub fn execute(&self) -> Result<CheckedTransaction, CircuitError> {
        let private = &self.private;
        let owner_hash = self.public.vault_owner_hash;
        require_eq(private.vault_owner.hash()?, owner_hash);
        let mut input = spend_vault_utxo(&owner_hash, &private.input, &private.terms, &private.secret)?;
        let (payment, change) = outputs(
            &private.vault_owner,
            &mut [&mut input],
            &private.payment_amount,
            &private.payment_claim,
            &private.change_amount,
            &private.change_claim,
        )?;

        ConfidentialTransaction::new(&private.tx_context, &self.public)
            .with(input)
            .with(payment)
            .with(change)
            .check()
    }
}

impl Transfer2 {
    pub fn execute(&self) -> Result<CheckedTransaction, CircuitError> {
        let private = &self.private;
        let owner_hash = self.public.vault_owner_hash;
        require_eq(private.vault_owner.hash()?, owner_hash);
        let mut input_a = spend_vault_utxo(&owner_hash, &private.input_a, &private.terms_a, &private.secret_a)?;
        let mut input_b = spend_vault_utxo(&owner_hash, &private.input_b, &private.terms_b, &private.secret_b)?;
        // The same UTXO twice would be one input counted twice.
        match (input_a.spent_input(), input_b.spent_input()) {
            (Some(a), Some(b)) => require(a.hash != b.hash),
            _ => require(false),
        }
        let (payment, change) = outputs(
            &private.vault_owner,
            &mut [&mut input_a, &mut input_b],
            &private.payment_amount,
            &private.payment_claim,
            &private.change_amount,
            &private.change_claim,
        )?;

        ConfidentialTransaction::new(&private.tx_context, &self.public)
            .with(input_a)
            .with(input_b)
            .with(payment)
            .with(change)
            .check()
    }
}
