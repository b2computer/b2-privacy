use spr_program::{poseidon, CircuitError, Field};

use crate::TAG_CLAIM;

/// `Poseidon(TAG_CLAIM, secret)`: the same code runs in the release circuit
/// and natively, where the recipient computes the claim for its request.
pub fn claim(secret: &Field) -> Result<Field, CircuitError> {
    poseidon(&[Field::from(TAG_CLAIM), *secret])
}
