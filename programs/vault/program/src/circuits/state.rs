// Modified from zolana sdk-tests/timelock-escrow/program/src/circuits/state.rs
// at cli-v0.10.0 (Apache-2.0): `creator` and `unlock` replaced by `claim`,
// with a hand-written encryption codec because `Field` has no Borsh encoding.

use spr_program::{input, Field, UtxoState};

/// The terms in each vault UTXO's `utxo_data`.
#[input]
#[derive(UtxoState, spr_program::ClientInputs)]
#[utxo_state(custom_codec)]
pub struct VaultTerms {
    /// `Poseidon(TAG_CLAIM, secret)`; whoever knows `secret` releases the UTXO.
    pub claim: Field,
}

impl Default for VaultTerms {
    fn default() -> Self {
        Self {
            claim: Field::zero(),
        }
    }
}

impl PartialEq for VaultTerms {
    fn eq(&self, other: &Self) -> bool {
        self.claim == other.claim
    }
}

/// The encrypted payload is the claim's canonical 32-byte big-endian encoding.
impl spr_program::EncryptionCodec for VaultTerms {
    fn serialize_for_encryption(&self) -> borsh::io::Result<Vec<u8>> {
        #[cfg(not(xark))]
        {
            Ok(spr_program::to_bytes(&self.claim).to_vec())
        }
        #[cfg(xark)]
        {
            panic!("vault terms encode only in native execution")
        }
    }

    fn deserialize_after_decryption(bytes: &[u8]) -> borsh::io::Result<Self> {
        #[cfg(not(xark))]
        {
            let invalid = |message: &str| borsh::io::Error::new(borsh::io::ErrorKind::InvalidData, message.to_owned());
            let bytes: &[u8; 32] = bytes
                .try_into()
                .map_err(|_| invalid("vault terms are 32 bytes"))?;
            let claim = spr_program::from_bytes(bytes).map_err(|_| invalid("noncanonical claim"))?;
            Ok(Self { claim })
        }
        #[cfg(xark)]
        {
            let _ = bytes;
            panic!("vault terms decode only in native execution")
        }
    }
}
