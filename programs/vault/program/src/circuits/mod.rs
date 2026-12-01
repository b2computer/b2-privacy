// Modified from zolana sdk-tests/timelock-escrow/program/src/circuits/mod.rs
// at cli-v0.10.0 (Apache-2.0): deposit, release and transfer circuits, and
// shield and unshield for public legs.
//
// The mainnet beta keeps the circuits its keys were made for (`*_beta.rs`):
// transfer1, transfer2, and the unshield without a fee. Every other build has
// vault_universal and the unshield with the B2 fee.

#[cfg(all(not(xark), not(xark_client)))]
mod authority;
pub mod babyjub;
mod babyjub_table;
mod claim;
mod deposit;
#[cfg(not(feature = "beta-circuits"))]
pub mod lock;
mod release;
mod shield;
mod spend;
mod state;
#[cfg(feature = "beta-circuits")]
#[path = "transfer_beta.rs"]
mod transfer;
#[cfg(not(feature = "beta-circuits"))]
pub mod universal;
#[cfg(feature = "beta-circuits")]
#[path = "unshield_beta.rs"]
mod unshield;
#[cfg(not(feature = "beta-circuits"))]
mod unshield;

#[cfg(all(not(xark), not(xark_client)))]
pub use authority::{vault_authority, vault_owner};
pub use claim::claim;
pub use deposit::{Deposit, DepositPrivateInputs, DepositPublicInputs, DEPOSIT_TOKEN_INPUTS};
pub use release::{Release, ReleasePrivateInputs, ReleasePublicInputs};
pub use shield::{Shield, ShieldPrivateInputs, ShieldPublicInputs};
pub use unshield::{Unshield, UnshieldPrivateInputs, UnshieldPublicInputs};
pub use state::VaultTerms;
#[cfg(feature = "beta-circuits")]
pub use transfer::{
    Transfer1, Transfer1PrivateInputs, Transfer1PublicInputs, Transfer2, Transfer2PrivateInputs,
    Transfer2PublicInputs,
};
#[cfg(not(feature = "beta-circuits"))]
pub use lock::{lock_owner, LockTerms};
#[cfg(not(feature = "beta-circuits"))]
pub use unshield::UNSHIELD_FEE_BPS;
#[cfg(not(feature = "beta-circuits"))]
pub use universal::{VaultUniversal, VaultUniversalPrivateInputs, VaultUniversalPublicInputs};

#[cfg(all(not(xark), not(xark_client)))]
pub use deposit::{DepositClient, DepositPrivateInputsClient, DepositPublicInputsClient};
#[cfg(all(not(xark), not(xark_client)))]
pub use release::{ReleaseClient, ReleasePrivateInputsClient, ReleasePublicInputsClient};
#[cfg(all(not(xark), not(xark_client)))]
pub use shield::{ShieldClient, ShieldPrivateInputsClient, ShieldPublicInputsClient};
#[cfg(all(not(xark), not(xark_client)))]
pub use unshield::{UnshieldClient, UnshieldPrivateInputsClient, UnshieldPublicInputsClient};
#[cfg(all(feature = "beta-circuits", not(xark), not(xark_client)))]
pub use transfer::{
    Transfer1Client, Transfer1PrivateInputsClient, Transfer1PublicInputsClient, Transfer2Client,
    Transfer2PrivateInputsClient, Transfer2PublicInputsClient,
};
#[cfg(all(not(feature = "beta-circuits"), not(xark), not(xark_client)))]
pub use lock::LockTermsClient;
#[cfg(all(not(feature = "beta-circuits"), not(xark), not(xark_client)))]
pub use universal::{VaultUniversalClient, VaultUniversalPrivateInputsClient, VaultUniversalPublicInputsClient};
