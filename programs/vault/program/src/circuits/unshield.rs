//! Unshield: one vault UTXO, part or all of it paid out to a public account
//! (a token account, or a SOL account) in its own asset. Two vault outputs:
//! the B2 fee to the treasury, then the change, both in the spent asset.

use spr_program::circuit::Utxo;
use spr_program::{
    circuit::{require, require_eq, CheckedTransaction, ConfidentialTransaction, DataUtxo, PublicInputs, UtxoTrait},
    CircuitError, TxContext,
};
use spr_program::{input, Field, UtxoOwner, ZkProgram};

use super::{spend::spend_vault_utxo, VaultTerms};

/// The B2 fee on an unshield: at least `ceil(payout · 25 / 10000)`.
pub const UNSHIELD_FEE_BPS: u64 = 25;
const BPS: u64 = 10_000;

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
    pub fee_amount: u64,
    pub change_amount: u64,
    pub change_claim: Field,
}

#[input]
#[derive(PublicInputs)]
pub struct UnshieldPublicInputs {
    pub vault_owner_hash: Field,
    /// Each output's R (`crate::key_fields`): bound, not used.
    pub fee_r_lo: Field,
    pub fee_r_hi: Field,
    pub change_r_lo: Field,
    pub change_r_hi: Field,
    /// The fee output's claim, from the program's config.
    pub treasury_owner: Field,
}

impl Unshield {
    pub fn execute(&self) -> Result<CheckedTransaction, CircuitError> {
        let private = &self.private;
        let owner_hash = self.public.vault_owner_hash;
        require_eq(private.vault_owner.hash()?, owner_hash);
        let mut vault = spend_vault_utxo(&owner_hash, &private.vault, &private.terms, &private.secret)?;
        require(private.payout_amount != 0);
        require(
            (Field::from(private.fee_amount) * Field::from(BPS))
                .ge::<80>(Field::from(private.payout_amount) * Field::from(UNSHIELD_FEE_BPS)),
        );

        // Everything moves into the change; the payout and the fee then leave
        // it, so the change must be exactly what is left.
        let asset = vault.asset();
        let mut change = DataUtxo::<VaultTerms>::new_init(&private.vault_owner).with_asset(&asset)?;
        vault.transfer_all(&mut change)?;
        change.withdraw(&private.payout_amount, &private.recipient)?;
        let mut fee = DataUtxo::<VaultTerms>::new_init(&private.vault_owner).with_asset(&asset)?;
        change.transfer(&mut fee, &private.fee_amount)?;
        require_eq(change.amount()?, private.change_amount);
        fee.claim = self.public.treasury_owner;
        change.claim = private.change_claim;

        ConfidentialTransaction::new(&private.tx_context, &self.public)
            .with(vault)
            .with(fee)
            .with(change)
            .check()
    }
}
