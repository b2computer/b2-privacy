#[rustfmt::skip]
use spr_program::{verifier::{groth16_solana, public_hash, verify_groth16, Field, VerifyError}, transaction_hash, CompressedProof, PublicTransfer};

include!("vault_universal.vk.rs");

pub struct PublicInputs {
    pub vault_owner_hash: [u8; 32],
    pub payment_r_lo: [u8; 32],
    pub payment_r_hi: [u8; 32],
    pub change_r_lo: [u8; 32],
    pub change_r_hi: [u8; 32],
    pub reveal_r_lo: [u8; 32],
    pub reveal_r_hi: [u8; 32],
    pub reveal_c: [u8; 32],
    pub slot_bound: [u8; 32],
    pub treasury_owner: [u8; 32],
}

#[rustfmt::skip]
impl PublicInputs {
    pub fn hash(&self, transaction_hash: &[u8; 32]) -> Result<[u8; 32], VerifyError> {
        public_hash(&[Field::Hash(&self.vault_owner_hash), Field::Hash(&self.payment_r_lo), Field::Hash(&self.payment_r_hi), Field::Hash(&self.change_r_lo), Field::Hash(&self.change_r_hi), Field::Hash(&self.reveal_r_lo), Field::Hash(&self.reveal_r_hi), Field::Hash(&self.reveal_c), Field::Hash(&self.slot_bound), Field::Hash(&self.treasury_owner)], transaction_hash)
    }
}

pub struct Verifier<'a> {
    pub proof: &'a CompressedProof,
    pub public_inputs: PublicInputs,
    pub private_tx_hash: &'a [u8; 32],
    pub transfers: &'a [PublicTransfer],
}

#[rustfmt::skip]
impl Verifier<'_> {
    pub fn verify(&self) -> Result<(), VerifyError> {
        let transaction_hash = transaction_hash(self.private_tx_hash, self.transfers)
            .map_err(|_| VerifyError::PublicInputs)?;
        verify_groth16(self.proof, self.public_inputs.hash(&transaction_hash)?, &VERIFYINGKEY)
    }
}
