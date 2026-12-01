// Modified from zolana sdk-tests/timelock-escrow/program/src/circuits/authority.rs
// at cli-v0.10.0 (Apache-2.0): one vault PDA instead of one per creator.

use spr_keypair::x25519::X25519Pubkey;
use spr_program::{ClientError, InputRecords, ProgramOwner, UtxoOwner};

use crate::{vault_seeds, ID};

pub fn vault_authority() -> ProgramOwner {
    ProgramOwner::find(&vault_seeds(), &ID)
}

/// The vault PDA as the circuits' UTXO owner. Any viewing key gives the same
/// owner: a viewing key only chooses whom a payload is encrypted to.
pub fn vault_owner(viewing_pubkey: X25519Pubkey) -> Result<UtxoOwner, ClientError> {
    Ok(*InputRecords::new().address(&vault_authority().address(viewing_pubkey)?)?.owner())
}
