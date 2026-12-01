// Modified from zolana sdk-tests/timelock-escrow/program/src/circuits/escrow.rs
// at cli-v0.10.0 (Apache-2.0): the escrow UTXO became a vault UTXO whose
// terms hold a private `claim` instead of `creator` and `unlock`, and the
// change output is kept when zero.

use spr_program::circuit::Utxo;
use spr_program::{
    circuit::{
        require, require_eq, CheckedTransaction, ConfidentialTransaction, DataUtxo, PublicInputs,
        TokenUtxos, UtxoTrait,
    },
    CircuitError, TxContext,
};
use spr_program::{input, ArrayVec, Field, ShieldedAddress, ZkProgram};

use super::VaultTerms;

pub const DEPOSIT_TOKEN_INPUTS: usize = 5;

#[input]
#[derive(ZkProgram)]
pub struct Deposit {
    pub private: DepositPrivateInputs,
    pub public: DepositPublicInputs,
}

#[input]
#[derive(spr_program::ClientInputs)]
pub struct DepositPrivateInputs {
    pub tx_context: TxContext,
    pub token_utxos_asset_a: ArrayVec<Utxo, DEPOSIT_TOKEN_INPUTS>,
    pub amount: u64,
    pub claim: Field,
}

#[input]
#[derive(PublicInputs)]
pub struct DepositPublicInputs {
    /// The vault PDA with the viewing key the instruction supplies.
    pub vault_owner: ShieldedAddress,
    /// The depositor signer's identity: the source UTXOs must be its own.
    pub depositor_identity: Field,
    /// The vault output's R (`crate::key_fields`): bound, not used.
    pub vault_r_lo: Field,
    pub vault_r_hi: Field,
}

impl Deposit {
    pub fn execute(&self) -> Result<CheckedTransaction, CircuitError> {
        let private = &self.private;
        require(private.amount != 0);
        // The change is a real output even when zero, so every deposit has the same outputs.
        let mut tokens = TokenUtxos::new_mut(&private.token_utxos_asset_a)?.with_zero_output();
        require_eq(
            tokens.owner().key().identity()?,
            self.public.depositor_identity,
        );
        let mut vault = DataUtxo::<VaultTerms>::new_init(&self.public.vault_owner)
            .with_asset(&tokens.asset())?;
        tokens.transfer(&mut vault, &private.amount)?;
        vault.claim = private.claim;

        ConfidentialTransaction::new(&private.tx_context, &self.public)
            .with(tokens)
            .with(vault)
            .check()
    }
}
