//! The program transaction as the TypeScript SDK's `bindProgramTransaction`
//! reads it. The field mapping follows spr-program 0.10.0 `wasm/types.rs`
//! (Apache-2.0), which serializes the same values for the wasm client. The
//! helper points vault outputs at their one-time keys here (see `main.rs`)
//! and adds `onetime_keys`, which TypeScript removes before binding.

use serde::Serialize;
use spr_keypair::ShieldedAddress;
use spr_transaction::{
    instructions::transact::{FinalizedTransaction, ResolvedOwnerTag, SettlementTransfer},
    utxo::SppProofInputUtxo,
    SppProofOutputUtxo,
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgramTransaction {
    pub finalized_tx: Finalized,
    /// CBOR of the circuit assignment (name -> decimal field element), opaque
    /// to TypeScript and handed back to the `prove` operation.
    #[serde(with = "serde_bytes")]
    pub proof_inputs: Vec<u8>,
    #[serde(with = "serde_bytes")]
    pub public_hash: [u8; 32],
    pub onetime_keys: Vec<OnetimeKey>,
    /// A vault_universal transfer's reveal (R, c), for the instruction.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reveal: Option<serde_bytes::ByteBuf>,
}

/// A vault output's one-time key: the slot, R (published in a message) and V'.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OnetimeKey {
    pub slot: u32,
    #[serde(with = "serde_bytes")]
    pub r: [u8; 33],
    #[serde(with = "serde_bytes")]
    pub key: [u8; 33],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Finalized {
    pub input_utxos: Vec<SppProofInputUtxo>,
    pub output_utxos: Vec<SppProofOutputUtxo>,
    pub output_hashes: Vec<serde_bytes::ByteBuf>,
    pub owner_tags: Vec<OwnerTagEntry>,
    pub interface_transfers: Vec<SettlementTransfer>,
    #[serde(with = "serde_bytes")]
    pub first_nullifier: [u8; 32],
    #[serde(with = "serde_bytes")]
    pub blinding_seed: [u8; 32],
    #[serde(with = "serde_bytes")]
    pub private_tx_blinding: [u8; 32],
    #[serde(with = "serde_bytes")]
    pub padding_independent_private_tx_hash: [u8; 32],
    pub output_tree_id: u16,
    pub payer: String,
    pub sender: ShieldedAddress,
}

#[derive(Serialize)]
pub struct OwnerTagEntry {
    pub tag: OwnerTag,
    #[serde(with = "serde_bytes")]
    pub resolved: [u8; 32],
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum OwnerTag {
    Inline {
        #[serde(with = "serde_bytes")]
        value: [u8; 32],
    },
    Account {
        index: u8,
    },
}

impl From<&ResolvedOwnerTag> for OwnerTagEntry {
    fn from(entry: &ResolvedOwnerTag) -> Self {
        use spr_interface::instruction::instruction_data::transact::OwnerTag as Raw;
        Self {
            tag: match entry.tag {
                Raw::Inline(value) => OwnerTag::Inline { value },
                Raw::Account(index) => OwnerTag::Account { index },
            },
            resolved: entry.resolved,
        }
    }
}

impl Finalized {
    pub fn new(finalized: &FinalizedTransaction) -> anyhow::Result<Self> {
        Ok(Self {
            input_utxos: finalized.input_utxos().to_vec(),
            output_utxos: finalized.output_utxos().to_vec(),
            output_hashes: finalized
                .output_hashes()?
                .into_iter()
                .map(|hash| serde_bytes::ByteBuf::from(hash.to_vec()))
                .collect(),
            owner_tags: finalized.owner_tags().iter().map(OwnerTagEntry::from).collect(),
            interface_transfers: finalized.interface_transfers().to_vec(),
            first_nullifier: finalized.first_nullifier()?,
            blinding_seed: *finalized.blinding_seed(),
            private_tx_blinding: finalized.private_tx_blinding()?,
            padding_independent_private_tx_hash: finalized.padding_independent_private_tx_hash()?,
            output_tree_id: finalized.output_tree_id(),
            payer: finalized.payer().to_string(),
            sender: *finalized.sender(),
        })
    }
}
