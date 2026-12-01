// Modified from zolana sdk-tests/timelock-escrow/program/src/error.rs at
// cli-v0.10.0 (Apache-2.0): renamed, the timelock error removed, and the
// account checks' errors added.

use solana_program_error::ProgramError;
use spr_hasher::HasherError;
use spr_program::verifier::VerifyError;
use thiserror::Error;

#[derive(Clone, Copy, Debug, Error, PartialEq, Eq)]
#[repr(u32)]
pub enum VaultError {
    #[error("proof verification failed")]
    ProofVerificationFailed = 9000,
    #[error("instruction data is invalid")]
    InvalidInstructionData = 9001,
    #[error("shielded-pool program account is invalid")]
    InvalidShieldedPoolProgram = 9002,
    #[error("vault account is missing from the transact account list")]
    MissingVaultAuthority = 9003,
    #[error("hashing failed")]
    HashingFailed = 9004,
    #[error("a tree account is not the vault's tree")]
    WrongTree = 9005,
    #[error("the vault bump does not derive the vault PDA")]
    WrongVaultBump = 9006,
    #[error("an account signs that must not")]
    UnexpectedSigner = 9007,
    #[error("the account list is not the instruction's exact list")]
    UnexpectedAccounts = 9008,
    #[error("the transaction's shape is not one this instruction accepts")]
    UnsupportedTransaction = 9009,
    #[error("a public leg's token program is not the classic SPL Token program")]
    UnsupportedTokenProgram = 9010,
    #[cfg(feature = "mainnet-id")]
    #[error("a deposit is above the per-deposit cap")]
    DepositAboveCap = 9011,
    #[cfg(feature = "mainnet-id")]
    #[error("the deposit would take the vault above its total cap")]
    VaultCapReached = 9012,
    #[cfg(feature = "mainnet-id")]
    #[error("only SOL deposits with a public amount are accepted")]
    AssetNotAllowed = 9013,
    #[cfg(feature = "mainnet-id")]
    #[error("the vault state account is not this program's")]
    WrongStateAccount = 9014,
    #[cfg(not(feature = "beta-circuits"))]
    #[error("the slot bound is after the current slot")]
    SlotBoundInFuture = 9015,
    #[cfg(not(feature = "beta-circuits"))]
    #[error("the config account is not this program's")]
    WrongConfigAccount = 9016,
    #[cfg(not(feature = "beta-circuits"))]
    #[error("the signer is not the program's upgrade authority")]
    NotUpgradeAuthority = 9017,
    /// A transfer or unshield in the layout of the program before vault_universal (transfer1/transfer2, no config account).
    #[cfg(not(feature = "beta-circuits"))]
    #[error("this transaction is from an outdated client")]
    OutdatedClient = 9018,
}

impl From<VaultError> for ProgramError {
    fn from(error: VaultError) -> Self {
        ProgramError::Custom(error as u32)
    }
}

impl From<VerifyError> for VaultError {
    fn from(error: VerifyError) -> Self {
        match error {
            VerifyError::PublicInputs => Self::HashingFailed,
            VerifyError::Proof => Self::ProofVerificationFailed,
        }
    }
}

impl From<HasherError> for VaultError {
    fn from(_: HasherError) -> Self {
        Self::HashingFailed
    }
}
