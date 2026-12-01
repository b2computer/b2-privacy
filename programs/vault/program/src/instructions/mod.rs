// Modified from zolana sdk-tests/timelock-escrow/program/src/instructions/mod.rs
// at cli-v0.10.0 (Apache-2.0).

pub mod deposit;
pub mod release;
pub mod shared;
#[cfg(feature = "beta-circuits")]
#[path = "transfer_beta.rs"]
pub mod transfer;
#[cfg(not(feature = "beta-circuits"))]
pub mod transfer;

pub use deposit::process_deposit_ix;
pub use release::process_release_ix;
pub use transfer::process_transfer_ix;
