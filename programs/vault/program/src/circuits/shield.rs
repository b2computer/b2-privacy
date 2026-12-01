//! Shield: a public deposit of SOL or one SPL token straight into a vault
//! UTXO. Nothing private is spent, so the first input is an address the
//! vault reserves from a fresh seed: it publishes a nullifier like any spend
//! and seeds every output blinding. Two vault outputs: a zero-value one, then
//! the deposit, both in the deposited asset.

use spr_program::{
    circuit::{
        require, require_eq, CheckedTransaction, ConfidentialTransaction, DataUtxo, NewAddress, PublicInputs,
        UtxoTrait,
    },
    CircuitError, TxContext,
};
use spr_program::{input, Asset, Field, UtxoOwner, ZkProgram};

use super::VaultTerms;

#[input]
#[derive(ZkProgram)]
pub struct Shield {
    pub private: ShieldPrivateInputs,
    pub public: ShieldPublicInputs,
}

#[input]
#[derive(spr_program::ClientInputs)]
pub struct ShieldPrivateInputs {
    pub tx_context: TxContext,
    /// The vault PDA as a UTXO owner; its hash is the public input.
    pub vault_owner: UtxoOwner,
    /// Seed of the reserved address, fresh per shield.
    pub address_seed: Field,
    /// The asset's mint, or 32 zero bytes for SOL; the client takes it as a
    /// `Mint` and records its asset id for the outputs.
    pub asset: Asset,
    /// The public account the deposit comes from: a token account, or a SOL account.
    pub source: [u8; 32],
    pub amount: u64,
    pub claim: Field,
    pub zero_claim: Field,
}

#[input]
#[derive(PublicInputs)]
pub struct ShieldPublicInputs {
    pub vault_owner_hash: Field,
    /// Each output's R (`crate::key_fields`): bound, not used.
    pub zero_r_lo: Field,
    pub zero_r_hi: Field,
    pub vault_r_lo: Field,
    pub vault_r_hi: Field,
}

impl Shield {
    pub fn execute(&self) -> Result<CheckedTransaction, CircuitError> {
        let private = &self.private;
        require_eq(private.vault_owner.hash()?, self.public.vault_owner_hash);
        require(private.amount != 0);
        let address = NewAddress::new(&private.vault_owner, &private.address_seed)?;
        let mut zero = DataUtxo::<VaultTerms>::new_init(&private.vault_owner).with_asset(&private.asset)?;
        zero.claim = private.zero_claim;
        let mut vault = DataUtxo::<VaultTerms>::new_init(&private.vault_owner).with_asset(&private.asset)?;
        vault.deposit(&private.amount, &private.source)?;
        vault.claim = private.claim;

        ConfidentialTransaction::new(&private.tx_context, &self.public)
            .with(address)
            .with(zero)
            .with(vault)
            .check()
    }
}
