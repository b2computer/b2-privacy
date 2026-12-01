//! The vault helper's operations: one CBOR request in, one CBOR response out
//! ([`handle`]). It does the two jobs the vault program's wasm client would
//! do for TypeScript, which `zolana zk compile --skip-wasm` does not build:
//! run the generated client to build a program transaction, and prove it with
//! Xark. It also does the Curve25519 arithmetic of one-time keys, which the
//! SDK's clamped X25519 cannot, the scan and the tree mirror. The native
//! binary (`src/main.rs`) and the WebAssembly build (`prover-wasm`) are two
//! hosts of this one library; neither talks to anything but its caller.

mod base58;
mod mirror;
#[cfg(not(feature = "mainnet-beta"))]
mod universal;
mod websnapshot;
mod wire;
#[cfg(feature = "test-raw")]
mod raw;

use std::{collections::BTreeMap, sync::Arc};

use anyhow::{anyhow, Context, Result};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use solana_address::Address;
use spr_keypair::{x25519::X25519Pubkey, ShieldedAddress, SHIELDED_ADDRESS_LEN};
use spr_program::{
    from_bytes, from_decimal,
    proof::{compressed_proof, SolanaVerifyingKey},
    to_bytes,
    verifier::verify_groth16,
    ClientError, DataUtxo, InputRecords, ProgramTransaction, TransactionOptions,
};
use spr_transaction::WalletUtxo;
#[cfg(feature = "mainnet-beta")]
use vault_program::circuits::{
    Transfer1Client, Transfer1PrivateInputsClient, Transfer1PublicInputsClient, Transfer2Client,
    Transfer2PrivateInputsClient, Transfer2PublicInputsClient,
};
use vault_program::{
    circuits::{
        claim, vault_authority, vault_owner, DepositClient, DepositPrivateInputsClient,
        DepositPublicInputsClient, ReleaseClient, ReleasePrivateInputsClient, ReleasePublicInputsClient,
        ShieldClient, ShieldPrivateInputsClient, ShieldPublicInputsClient, UnshieldClient,
        UnshieldPrivateInputsClient, UnshieldPublicInputsClient, VaultTerms,
    },
    instructions::{deposit::slot as deposit_slot, release::slot as release_slot, transfer::slot as transfer_slot},
    key_fields, onetime, VAULT_OWNER_HASH,
};
use xark::prover::{Fr, ProveInputs};

/// One circuit's artifacts from `zolana zk compile`: its bytecode, proving key and verifying key.
pub struct CircuitFiles {
    pub xbc: Vec<u8>,
    pub pk: Vec<u8>,
    pub vk: Vec<u8>,
}

/// What a host gives the operations: the circuit artifacts and a clock.
pub trait Host {
    fn circuit(&self, name: &str) -> Result<Arc<CircuitFiles>>;
    /// Milliseconds since an arbitrary origin, for `proveMs`.
    fn now_ms(&self) -> f64;
    /// The artifact directory, for the test-only operations.
    #[cfg(feature = "test-raw")]
    fn zk_dir(&self) -> &std::path::Path;
}

#[derive(Deserialize)]
struct Envelope {
    op: String,
    body: ciborium::Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ClaimRequest {
    #[serde(with = "serde_bytes")]
    secret: [u8; 32],
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DepositRequest {
    #[serde(with = "serde_bytes")]
    sender: Vec<u8>,
    payer: String,
    #[serde(with = "serde_bytes")]
    blinding_seed: [u8; 32],
    output_tree_id: u16,
    inputs: Vec<WalletUtxo>,
    amount: u64,
    #[serde(with = "serde_bytes")]
    claim: [u8; 32],
    /// The recipient's address or request viewing key; the vault output gets a one-time key from it.
    #[serde(with = "serde_bytes")]
    recipient_viewing_pubkey: [u8; 33],
}

/// A vault UTXO to spend, with its claim and the secret that opens it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultInput {
    utxo: WalletUtxo,
    #[serde(with = "serde_bytes")]
    claim: [u8; 32],
    #[serde(with = "serde_bytes")]
    secret: [u8; 32],
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReleaseRequest {
    /// The vault address with the change key's viewing key: the change
    /// resolves to it, and the transaction is encrypted with its keys.
    #[serde(with = "serde_bytes")]
    sender: Vec<u8>,
    payer: String,
    #[serde(with = "serde_bytes")]
    blinding_seed: [u8; 32],
    output_tree_id: u16,
    vault: VaultInput,
    /// The payout's owner: a one-time key's shielded address.
    #[serde(with = "serde_bytes")]
    recipient: Vec<u8>,
    payout_amount: u64,
    change_amount: u64,
    #[serde(with = "serde_bytes")]
    change_claim: [u8; 32],
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TransferRequest {
    /// The vault address with the change key's viewing key; see `ReleaseRequest`.
    #[serde(with = "serde_bytes")]
    sender: Vec<u8>,
    payer: String,
    #[serde(with = "serde_bytes")]
    blinding_seed: [u8; 32],
    output_tree_id: u16,
    inputs: Vec<VaultInput>,
    payment_amount: u64,
    #[serde(with = "serde_bytes")]
    payment_claim: [u8; 32],
    /// The recipient's address or request viewing key; the payment gets a one-time key from it.
    #[serde(with = "serde_bytes")]
    payment_viewing_pubkey: [u8; 33],
    change_amount: u64,
    #[serde(with = "serde_bytes")]
    change_claim: [u8; 32],
    /// Another viewing key for the change, which then gets its one-time key
    /// from it instead of the sender's: a B2 fee encrypted to the treasury.
    #[cfg(not(feature = "mainnet-beta"))]
    #[serde(default)]
    change_viewing_pubkey: Option<serde_bytes::ByteBuf>,
    /// A slot no later than the current one (vault_universal).
    #[cfg(not(feature = "mainnet-beta"))]
    slot_bound: u64,
    /// The program config's `TREASURY_OWNER` (vault_universal).
    #[cfg(not(feature = "mainnet-beta"))]
    #[serde(with = "serde_bytes")]
    treasury_owner: [u8; 32],
    /// Spends the one input, a lock note, by a lock path instead of TRANSFER.
    #[cfg(not(feature = "mainnet-beta"))]
    #[serde(default)]
    lock: Option<universal::LockSpend>,
}

/// A shield: a public deposit from `source` into a vault UTXO for the payee.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ShieldRequest {
    /// A vault address; both outputs resolve to it before they get one-time keys.
    #[serde(with = "serde_bytes")]
    sender: Vec<u8>,
    payer: String,
    #[serde(with = "serde_bytes")]
    blinding_seed: [u8; 32],
    output_tree_id: u16,
    #[serde(with = "serde_bytes")]
    address_seed: [u8; 32],
    /// The asset: its mint (32 zero bytes for SOL) and asset id.
    asset: spr_transaction::Mint,
    /// The public account the deposit comes from: a token account, or a SOL account.
    #[serde(with = "serde_bytes")]
    source: [u8; 32],
    amount: u64,
    #[serde(with = "serde_bytes")]
    claim: [u8; 32],
    #[serde(with = "serde_bytes")]
    zero_claim: [u8; 32],
    /// The payee's address or request viewing key; both outputs get one-time keys from it.
    #[serde(with = "serde_bytes")]
    recipient_viewing_pubkey: [u8; 33],
}

/// An unshield: a payout from one vault UTXO to a public account.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UnshieldRequest {
    /// The vault address with the change key's viewing key; see `ReleaseRequest`.
    #[serde(with = "serde_bytes")]
    sender: Vec<u8>,
    payer: String,
    #[serde(with = "serde_bytes")]
    blinding_seed: [u8; 32],
    output_tree_id: u16,
    vault: VaultInput,
    /// A token account of the spent mint, or a SOL account.
    #[serde(with = "serde_bytes")]
    recipient: [u8; 32],
    payout_amount: u64,
    change_amount: u64,
    #[serde(with = "serde_bytes")]
    change_claim: [u8; 32],
    #[cfg(feature = "mainnet-beta")]
    #[serde(with = "serde_bytes")]
    zero_claim: [u8; 32],
    /// The B2 fee, at least `ceil(payout · 25 / 10000)`.
    #[cfg(not(feature = "mainnet-beta"))]
    fee_amount: u64,
    /// The treasury's viewing key: the fee gets its one-time key from it instead of the sender's.
    #[cfg(not(feature = "mainnet-beta"))]
    #[serde(default)]
    fee_viewing_pubkey: Option<serde_bytes::ByteBuf>,
    #[cfg(not(feature = "mainnet-beta"))]
    #[serde(with = "serde_bytes")]
    treasury_owner: [u8; 32],
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProveRequest {
    circuit: String,
    #[serde(with = "serde_bytes")]
    proof_inputs: Vec<u8>,
    #[serde(with = "serde_bytes")]
    public_hash: [u8; 32],
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultUtxoRequest {
    utxo: WalletUtxo,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AddressKeyRequest {
    #[serde(with = "serde_bytes")]
    material: [u8; 64],
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OnetimeRequest {
    #[serde(with = "serde_bytes")]
    viewing_pubkey: [u8; 33],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OnetimeResponse {
    #[serde(with = "serde_bytes")]
    r: [u8; 33],
    #[serde(with = "serde_bytes")]
    key: [u8; 33],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AddressKeyResponse {
    #[serde(with = "serde_bytes")]
    viewing_pubkey: [u8; 33],
}

/// A viewing secret the scan tries: an address's seed material, or a request's X25519 secret.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
enum ScanKey {
    Material {
        #[serde(with = "serde_bytes")]
        secret: [u8; 64],
    },
    X25519 {
        #[serde(with = "serde_bytes")]
        secret: [u8; 32],
    },
}

/// A vault output as the chain shows it: R from its message, its clear viewing key, its ciphertext.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ScanOutput {
    #[serde(with = "serde_bytes")]
    r: [u8; 33],
    #[serde(with = "serde_bytes")]
    key: [u8; 33],
    #[serde(with = "serde_bytes")]
    tx_viewing_pk: [u8; 33],
    #[serde(with = "serde_bytes")]
    salt: [u8; 16],
    slot: u32,
    #[serde(with = "serde_bytes")]
    ciphertext: Vec<u8>,
}

impl ScanKey {
    fn scalar(&self) -> onetime::Scalar {
        match self {
            ScanKey::Material { secret } => onetime::scalar_from_material(secret),
            ScanKey::X25519 { secret } => onetime::scalar_from_x25519_secret(secret),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ScanRequest {
    keys: Vec<ScanKey>,
    outputs: Vec<ScanOutput>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ScanMatch {
    output: u32,
    key: u32,
    #[serde(with = "serde_bytes")]
    plaintext: Vec<u8>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ScanResponse {
    matches: Vec<ScanMatch>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ClaimResponse {
    #[serde(with = "serde_bytes")]
    claim: [u8; 32],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProveResponse {
    #[serde(with = "serde_bytes")]
    a: [u8; 32],
    #[serde(with = "serde_bytes")]
    b: [u8; 64],
    #[serde(with = "serde_bytes")]
    c: [u8; 32],
    prove_ms: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VaultUtxoResponse {
    utxo: WalletUtxo,
    #[serde(with = "serde_bytes")]
    claim: [u8; 32],
}

#[derive(Serialize)]
struct ErrorBody {
    name: String,
    code: String,
    message: String,
}

#[derive(Serialize)]
struct ErrorResponse {
    error: ErrorBody,
}

/// A failure TypeScript can tell apart: a circuit requirement, an input the
/// builder refuses, or anything else.
struct Failure {
    name: &'static str,
    code: &'static str,
    message: String,
}

impl From<anyhow::Error> for Failure {
    fn from(error: anyhow::Error) -> Self {
        if let Some(client) = error.downcast_ref::<ClientError>() {
            let (name, code) = match client {
                ClientError::DataHashMismatch => ("ClientError.DataHashMismatch", "TRANSACTION_OUTPUT_DATA_MISMATCH"),
                ClientError::TooManyInputs { .. } => ("ClientError.TooManyInputs", "TRANSACTION_TOO_MANY_INPUTS"),
                ClientError::InvalidInput(_) => ("ClientError.InvalidInput", "TRANSACTION_INVALID_INPUT"),
                ClientError::Circuit(circuit) => match circuit.kind() {
                    spr_program::CircuitErrorKind::RequirementFailed { .. } => {
                        ("CircuitError.RequirementFailed", "PROGRAM_REQUIREMENT_FAILED")
                    }
                    _ => ("CircuitError", "PROGRAM_CIRCUIT_ERROR"),
                },
            };
            return Self { name, code, message: client.to_string() };
        }
        Self {
            name: "VaultProverError",
            code: "VAULT_PROVER_FAILED",
            message: format!("{error:#}"),
        }
    }
}

fn decode<T: DeserializeOwned>(value: ciborium::Value) -> Result<T> {
    value.deserialized().map_err(|error| anyhow!("invalid request body: {error}"))
}

fn encode<T: Serialize>(value: &T) -> Result<ciborium::Value> {
    ciborium::Value::serialized(value).map_err(|error| anyhow!("cannot encode the response: {error}"))
}

fn shielded_address(bytes: &[u8]) -> Result<ShieldedAddress> {
    let bytes: &[u8; SHIELDED_ADDRESS_LEN] = bytes
        .try_into()
        .map_err(|_| anyhow!("a shielded address is {SHIELDED_ADDRESS_LEN} bytes"))?;
    Ok(ShieldedAddress::from_bytes(bytes)?)
}

fn field(bytes: &[u8; 32]) -> Result<spr_program::Field> {
    from_bytes(bytes).map_err(|error| anyhow!("not a canonical field element: {error}"))
}

fn context(blinding_seed: [u8; 32], output_tree_id: u16) -> TransactionOptions {
    TransactionOptions {
        blinding_seed: Some(blinding_seed),
        output_tree_id: Some(output_tree_id),
    }
}

fn encode_program_transaction(
    transaction: ProgramTransaction,
    finalized_tx: wire::Finalized,
    onetime_keys: Vec<wire::OnetimeKey>,
) -> Result<ciborium::Value> {
    encode_with_reveal(transaction, finalized_tx, onetime_keys, None)
}

fn encode_with_reveal(
    transaction: ProgramTransaction,
    finalized_tx: wire::Finalized,
    onetime_keys: Vec<wire::OnetimeKey>,
    reveal: Option<[u8; 64]>,
) -> Result<ciborium::Value> {
    let mut proof_inputs = Vec::new();
    ciborium::into_writer(&transaction.proof_inputs.encoded(), &mut proof_inputs)
        .map_err(|error| anyhow!("cannot encode proof inputs: {error}"))?;
    encode(&wire::ProgramTransaction {
        finalized_tx,
        proof_inputs,
        public_hash: transaction.public_hash,
        onetime_keys,
        reveal: reveal.map(|bytes| serde_bytes::ByteBuf::from(bytes.to_vec())),
    })
}

fn onetime_key(base: &[u8; 33]) -> Result<onetime::Onetime> {
    onetime::derive(base).map_err(|error| anyhow!("no one-time key for this viewing key: {error:?}"))
}

/// `chosen` when given (33 bytes), else `default`.
#[cfg(not(feature = "mainnet-beta"))]
fn viewing_key_or(chosen: &Option<serde_bytes::ByteBuf>, default: &[u8; 33]) -> Result<[u8; 33]> {
    match chosen {
        Some(bytes) => bytes.as_slice().try_into().map_err(|_| anyhow!("a viewing key is 33 bytes")),
        None => Ok(*default),
    }
}

/// A fresh one-time key (R, V') for a viewing key: what a vault output to it publishes.
fn onetime_op(request: OnetimeRequest) -> Result<ciborium::Value> {
    let derived = onetime_key(&request.viewing_pubkey)?;
    encode(&OnetimeResponse { r: derived.r, key: derived.key })
}

/// The two public inputs of a one-time key's R.
fn r_fields(onetime: &onetime::Onetime) -> Result<[spr_program::Field; 2]> {
    let [lo, hi] = key_fields(&onetime.r);
    Ok([field(&lo)?, field(&hi)?])
}

/// Points a vault output at its one-time key. A vault output resolves to the
/// transaction's sender, and the viewing key is not part of a commitment:
/// set it, and check nothing else moved.
fn repoint(finalized: &mut wire::Finalized, slot: usize, onetime: &onetime::Onetime, tree_id: u16) -> Result<wire::OnetimeKey> {
    let output = finalized
        .output_utxos
        .get_mut(slot)
        .ok_or_else(|| anyhow!("the transaction has no output {slot}"))?;
    let before = output.hash(tree_id)?;
    let address = output
        .owner_address
        .as_mut()
        .ok_or_else(|| anyhow!("output {slot} has no owner address"))?;
    address.viewing_pubkey = X25519Pubkey::from_bytes(onetime.key)?;
    if output.hash(tree_id)? != before {
        return Err(anyhow!("pointing output {slot} at its one-time key changed its commitment"));
    }
    Ok(wire::OnetimeKey {
        slot: slot as u32,
        r: onetime.r,
        key: onetime.key,
    })
}

/// The sender of a transfer or release must be a vault address: its
/// viewing key is the change key's.
fn vault_sender(bytes: &[u8]) -> Result<ShieldedAddress> {
    let sender = shielded_address(bytes)?;
    if sender.owner_hash()? != VAULT_OWNER_HASH {
        return Err(anyhow!("the sender must be the vault address with the change key"));
    }
    Ok(sender)
}

fn vault_owner_hash() -> Result<spr_program::Field> {
    field(&VAULT_OWNER_HASH)
}

fn deposit(request: DepositRequest) -> Result<ciborium::Value> {
    let sender = shielded_address(&request.sender)?;
    let payer: Address = request.payer.parse().context("payer")?;
    let depositor = *InputRecords::new().address(&sender)?.owner();
    let onetime = onetime_key(&request.recipient_viewing_pubkey)?;
    let [vault_r_lo, vault_r_hi] = r_fields(&onetime)?;
    let transaction = DepositClient {
        private: DepositPrivateInputsClient {
            tx_context: context(request.blinding_seed, request.output_tree_id),
            token_utxos_asset_a: request.inputs,
            amount: request.amount,
            claim: field(&request.claim)?,
        },
        public: DepositPublicInputsClient {
            vault_owner: vault_authority().address(X25519Pubkey::from_bytes(onetime.key)?)?,
            depositor_identity: depositor.key().identity()?,
            vault_r_lo,
            vault_r_hi,
        },
    }
    .prepare(&sender, payer)?;
    let finalized = wire::Finalized::new(&transaction.finalized)?;
    let onetime_keys = vec![wire::OnetimeKey {
        slot: vault_program::instructions::deposit::slot::VAULT as u32,
        r: onetime.r,
        key: onetime.key,
    }];
    encode_program_transaction(transaction, finalized, onetime_keys)
}

fn release(request: ReleaseRequest) -> Result<ciborium::Value> {
    let sender = vault_sender(&request.sender)?;
    let recipient = shielded_address(&request.recipient)?;
    let payer: Address = request.payer.parse().context("payer")?;
    let change = onetime_key(sender.viewing_pubkey.as_bytes())?;
    let [change_r_lo, change_r_hi] = r_fields(&change)?;
    let transaction = ReleaseClient {
        private: ReleasePrivateInputsClient {
            tx_context: context(request.blinding_seed, request.output_tree_id),
            vault_owner: vault_owner(sender.viewing_pubkey)?,
            vault: request.vault.utxo,
            terms: VaultTerms {
                claim: field(&request.vault.claim)?,
            }
            .into(),
            secret: field(&request.vault.secret)?,
            recipient,
            payout_amount: request.payout_amount,
            change_amount: request.change_amount,
            change_claim: field(&request.change_claim)?,
        },
        public: ReleasePublicInputsClient {
            vault_owner_hash: vault_owner_hash()?,
            change_r_lo,
            change_r_hi,
        },
    }
    .prepare(&sender, payer)?;
    let mut finalized = wire::Finalized::new(&transaction.finalized)?;
    let onetime_keys = vec![repoint(&mut finalized, release_slot::CHANGE, &change, request.output_tree_id)?];
    encode_program_transaction(transaction, finalized, onetime_keys)
}

/// A transfer's client inputs, before the client checks or runs them.
enum TransferProgram {
    #[cfg(feature = "mainnet-beta")]
    One(Transfer1Client),
    #[cfg(feature = "mainnet-beta")]
    Two(Transfer2Client),
    #[cfg(not(feature = "mainnet-beta"))]
    Universal(vault_program::circuits::VaultUniversalClient),
}

struct TransferParts {
    sender: ShieldedAddress,
    payer: Address,
    tree_id: u16,
    payment: onetime::Onetime,
    change: onetime::Onetime,
    program: TransferProgram,
    reveal: Option<[u8; 64]>,
}

#[cfg(not(feature = "mainnet-beta"))]
fn transfer_parts(request: TransferRequest) -> Result<TransferParts> {
    let sender = vault_sender(&request.sender)?;
    let payer: Address = request.payer.parse().context("payer")?;
    let payment = onetime_key(&request.payment_viewing_pubkey)?;
    let change = onetime_key(&viewing_key_or(&request.change_viewing_pubkey, sender.viewing_pubkey.as_bytes())?)?;
    let built = universal::build(
        &request.inputs,
        request.lock,
        universal::Common {
            tx_context: context(request.blinding_seed, request.output_tree_id),
            vault_owner: vault_owner(sender.viewing_pubkey)?,
            vault_owner_hash: vault_owner_hash()?,
            payment_amount: request.payment_amount,
            payment_claim: field(&request.payment_claim)?,
            payment_r: r_fields(&payment)?,
            change_amount: request.change_amount,
            change_claim: field(&request.change_claim)?,
            change_r: r_fields(&change)?,
            slot_bound: request.slot_bound,
            treasury_owner: field(&request.treasury_owner)?,
        },
    )?;
    Ok(TransferParts {
        sender,
        payer,
        tree_id: request.output_tree_id,
        payment,
        change,
        program: TransferProgram::Universal(built.client),
        reveal: Some(built.reveal),
    })
}

#[cfg(feature = "mainnet-beta")]
fn transfer_parts(request: TransferRequest) -> Result<TransferParts> {
    let sender = vault_sender(&request.sender)?;
    let payer: Address = request.payer.parse().context("payer")?;
    let payment = onetime_key(&request.payment_viewing_pubkey)?;
    let change = onetime_key(sender.viewing_pubkey.as_bytes())?;
    let ([payment_r_lo, payment_r_hi], [change_r_lo, change_r_hi]) = (r_fields(&payment)?, r_fields(&change)?);
    let owner = vault_owner(sender.viewing_pubkey)?;
    let tx_context = context(request.blinding_seed, request.output_tree_id);
    let (payment_claim, change_claim) = (field(&request.payment_claim)?, field(&request.change_claim)?);
    let terms = |input: &VaultInput| -> Result<_> { Ok(VaultTerms { claim: field(&input.claim)? }.into()) };
    let program = match request.inputs.as_slice() {
        [a] => TransferProgram::One(Transfer1Client {
            private: Transfer1PrivateInputsClient {
                tx_context,
                vault_owner: owner,
                input: a.utxo.clone(),
                terms: terms(a)?,
                secret: field(&a.secret)?,
                payment_amount: request.payment_amount,
                payment_claim,
                change_amount: request.change_amount,
                change_claim,
            },
            public: Transfer1PublicInputsClient {
                vault_owner_hash: vault_owner_hash()?,
                payment_r_lo,
                payment_r_hi,
                change_r_lo,
                change_r_hi,
            },
        }),
        [a, b] => TransferProgram::Two(Transfer2Client {
            private: Transfer2PrivateInputsClient {
                tx_context,
                vault_owner: owner,
                input_a: a.utxo.clone(),
                terms_a: terms(a)?,
                secret_a: field(&a.secret)?,
                input_b: b.utxo.clone(),
                terms_b: terms(b)?,
                secret_b: field(&b.secret)?,
                payment_amount: request.payment_amount,
                payment_claim,
                change_amount: request.change_amount,
                change_claim,
            },
            public: Transfer2PublicInputsClient {
                vault_owner_hash: vault_owner_hash()?,
                payment_r_lo,
                payment_r_hi,
                change_r_lo,
                change_r_hi,
            },
        }),
        inputs => return Err(anyhow!("a transfer spends 1 or 2 vault UTXOs, not {}", inputs.len())),
    };
    Ok(TransferParts { sender, payer, tree_id: request.output_tree_id, payment, change, program, reveal: None })
}

fn transfer(request: TransferRequest) -> Result<ciborium::Value> {
    let parts = transfer_parts(request)?;
    let transaction = match parts.program {
        #[cfg(feature = "mainnet-beta")]
        TransferProgram::One(client) => client.prepare(&parts.sender, parts.payer)?,
        #[cfg(feature = "mainnet-beta")]
        TransferProgram::Two(client) => client.prepare(&parts.sender, parts.payer)?,
        #[cfg(not(feature = "mainnet-beta"))]
        TransferProgram::Universal(client) => client.prepare(&parts.sender, parts.payer)?,
    };
    // Both outputs are the vault's, so the client resolves both to the
    // sender, the change key; each gets its own one-time key.
    let mut finalized = wire::Finalized::new(&transaction.finalized)?;
    let onetime_keys = vec![
        repoint(&mut finalized, transfer_slot::PAYMENT, &parts.payment, parts.tree_id)?,
        repoint(&mut finalized, transfer_slot::CHANGE, &parts.change, parts.tree_id)?,
    ];
    encode_with_reveal(transaction, finalized, onetime_keys, parts.reveal)
}

fn shield(request: ShieldRequest) -> Result<ciborium::Value> {
    let sender = vault_sender(&request.sender)?;
    let payer: Address = request.payer.parse().context("payer")?;
    let zero = onetime_key(&request.recipient_viewing_pubkey)?;
    let deposited = onetime_key(&request.recipient_viewing_pubkey)?;
    let ([zero_r_lo, zero_r_hi], [vault_r_lo, vault_r_hi]) = (r_fields(&zero)?, r_fields(&deposited)?);
    let transaction = ShieldClient {
        private: ShieldPrivateInputsClient {
            tx_context: context(request.blinding_seed, request.output_tree_id),
            vault_owner: vault_owner(sender.viewing_pubkey)?,
            address_seed: field(&request.address_seed)?,
            asset: request.asset,
            source: request.source,
            amount: request.amount,
            claim: field(&request.claim)?,
            zero_claim: field(&request.zero_claim)?,
        },
        public: ShieldPublicInputsClient {
            vault_owner_hash: vault_owner_hash()?,
            zero_r_lo,
            zero_r_hi,
            vault_r_lo,
            vault_r_hi,
        },
    }
    .prepare(&sender, payer)?;
    let mut finalized = wire::Finalized::new(&transaction.finalized)?;
    let onetime_keys = vec![
        repoint(&mut finalized, deposit_slot::ZERO, &zero, request.output_tree_id)?,
        repoint(&mut finalized, deposit_slot::VAULT, &deposited, request.output_tree_id)?,
    ];
    encode_program_transaction(transaction, finalized, onetime_keys)
}

struct UnshieldParts {
    sender: ShieldedAddress,
    payer: Address,
    tree_id: u16,
    zero: onetime::Onetime,
    change: onetime::Onetime,
    client: UnshieldClient,
}

fn unshield_parts(request: UnshieldRequest) -> Result<UnshieldParts> {
    let sender = vault_sender(&request.sender)?;
    let payer: Address = request.payer.parse().context("payer")?;
    #[cfg(not(feature = "mainnet-beta"))]
    let zero = onetime_key(&viewing_key_or(&request.fee_viewing_pubkey, sender.viewing_pubkey.as_bytes())?)?;
    #[cfg(feature = "mainnet-beta")]
    let zero = onetime_key(sender.viewing_pubkey.as_bytes())?;
    let change = onetime_key(sender.viewing_pubkey.as_bytes())?;
    let ([zero_r_lo, zero_r_hi], [change_r_lo, change_r_hi]) = (r_fields(&zero)?, r_fields(&change)?);
    let client = UnshieldClient {
        private: UnshieldPrivateInputsClient {
            tx_context: context(request.blinding_seed, request.output_tree_id),
            vault_owner: vault_owner(sender.viewing_pubkey)?,
            vault: request.vault.utxo,
            terms: VaultTerms {
                claim: field(&request.vault.claim)?,
            }
            .into(),
            secret: field(&request.vault.secret)?,
            recipient: request.recipient,
            payout_amount: request.payout_amount,
            change_amount: request.change_amount,
            change_claim: field(&request.change_claim)?,
            #[cfg(feature = "mainnet-beta")]
            zero_claim: field(&request.zero_claim)?,
            #[cfg(not(feature = "mainnet-beta"))]
            fee_amount: request.fee_amount,
        },
        #[cfg(feature = "mainnet-beta")]
        public: UnshieldPublicInputsClient {
            vault_owner_hash: vault_owner_hash()?,
            zero_r_lo,
            zero_r_hi,
            change_r_lo,
            change_r_hi,
        },
        #[cfg(not(feature = "mainnet-beta"))]
        public: UnshieldPublicInputsClient {
            vault_owner_hash: vault_owner_hash()?,
            fee_r_lo: zero_r_lo,
            fee_r_hi: zero_r_hi,
            change_r_lo,
            change_r_hi,
            treasury_owner: field(&request.treasury_owner)?,
        },
    };
    Ok(UnshieldParts { sender, payer, tree_id: request.output_tree_id, zero, change, client })
}

fn unshield(request: UnshieldRequest) -> Result<ciborium::Value> {
    let parts = unshield_parts(request)?;
    let transaction = parts.client.prepare(&parts.sender, parts.payer)?;
    let mut finalized = wire::Finalized::new(&transaction.finalized)?;
    let onetime_keys = vec![
        repoint(&mut finalized, release_slot::ZERO, &parts.zero, parts.tree_id)?,
        repoint(&mut finalized, release_slot::CHANGE, &parts.change, parts.tree_id)?,
    ];
    encode_program_transaction(transaction, finalized, onetime_keys)
}

struct Assignment(Vec<(String, Fr)>);

impl ProveInputs for Assignment {
    fn into_inputs(self) -> Vec<(String, Fr)> {
        self.0
    }
}

/// Xark's Groth16 prover over in-memory artifacts: the steps of
/// `xark::prover::Circuit::prove`, which reads them from a directory.
/// Returns the compressed proof.
fn prove_circuit(name: &str, files: &CircuitFiles, inputs: impl ProveInputs) -> Result<Vec<u8>> {
    use ark_serialize::CanonicalSerialize;
    use xark_groth16::PkSource;
    use xark_ir::primitive::VarRole;
    let fail = |what: &str, error: &dyn std::fmt::Display| anyhow!("circuit `{name}`: {what}: {error}");
    let program = xark_ir::function_decode::expand_function_blob(&files.xbc).map_err(|error| fail("expanding circuit.xbc", &error))?;
    let primitive = program.to_primitive();
    let by_name: BTreeMap<&str, xark_ir::VarId> = primitive
        .vars
        .iter()
        .filter(|var| matches!(var.role, VarRole::PublicInput | VarRole::PrivateInput))
        .map(|var| (var.name.as_str(), var.id))
        .collect();
    let pairs = inputs.into_inputs();
    if pairs.len() != by_name.len() {
        return Err(anyhow!("circuit `{name}` expects {} input leaves, got {}", by_name.len(), pairs.len()));
    }
    let mut id_inputs = BTreeMap::new();
    for (leaf, value) in pairs {
        let id = by_name.get(leaf.as_str()).ok_or_else(|| anyhow!("unknown circuit input `{leaf}`"))?;
        id_inputs.insert(*id, ark_ff::PrimeField::into_bigint(value).to_string());
    }
    let assign = xark_ir::solver::solve_and_check_recorded(name, &primitive, &id_inputs)
        .map_err(|error| anyhow!(xark_ir::diagnose::describe_unsatisfied(&error, &program.to_r1cs(), None)))?;
    let mut pk = xark_groth16::SerializedPk::from_bytes(&files.pk).map_err(|error| fail("reading the proving key", &error))?;
    let rows = xark::prover::rows_for_key(&files.xbc, pk.header().a_len, None).map_err(|error| fail("rows", &error))?;
    let z = rows.layout().assignment(|id| {
        assign
            .get(&id)
            .map(|value| value.as_bn254_fr().unwrap_or_else(|| xark::prover::fr_from_decimal(&value.to_decimal())))
    });
    let proof = xark_groth16::prove(&*rows, &z, &mut pk, &mut rand::rngs::OsRng, &xark_groth16::ProverConfig::default())
        .map_err(|error| fail("proving", &error))?;
    let mut bytes = Vec::new();
    proof.serialize_compressed(&mut bytes).map_err(|error| fail("encoding the proof", &error))?;
    Ok(bytes)
}

/// The circuits this build proves: the mainnet beta's transfer1 and transfer2,
/// or vault_universal.
#[cfg(feature = "mainnet-beta")]
pub const CIRCUITS: &[&str] = &["deposit", "release", "transfer1", "transfer2", "shield", "unshield"];
#[cfg(not(feature = "mainnet-beta"))]
pub const CIRCUITS: &[&str] = &["deposit", "release", "vault_universal", "shield", "unshield"];

fn prove(host: &dyn Host, request: ProveRequest) -> Result<ciborium::Value> {
    if !CIRCUITS.contains(&request.circuit.as_str()) {
        return Err(anyhow!("unknown circuit {}", request.circuit));
    }
    let fields: BTreeMap<String, String> = ciborium::from_reader(request.proof_inputs.as_slice())
        .map_err(|error| anyhow!("invalid proof inputs: {error}"))?;
    let assignment = Assignment(
        fields
            .into_iter()
            .map(|(name, value)| {
                let value = from_decimal(&value).map_err(|error| anyhow!("{name}: {error}"))?;
                Ok((name, value.into()))
            })
            .collect::<Result<_>>()?,
    );
    let files = host.circuit(&request.circuit)?;
    let started = host.now_ms();
    let proof = prove_circuit(&request.circuit, &files, assignment)?;
    let prove_ms = host.now_ms() - started;
    let compressed = compressed_proof(&proof).map_err(anyhow::Error::msg)?;
    // The program's own check: the proof verifies with the circuit's key and
    // its one public input is the transaction's public hash.
    let key = SolanaVerifyingKey::from_xark(&files.vk).map_err(anyhow::Error::msg)?;
    verify_groth16(&compressed, request.public_hash, &key.as_key())
        .map_err(|error| anyhow!("the proof fails verification: {error:?}"))?;
    encode(&ProveResponse {
        a: compressed.a,
        b: compressed.b,
        c: compressed.c,
        prove_ms,
    })
}

/// A decrypted vault output, accepted only if its fields recompute to its
/// commitment on chain (`DataUtxo::try_from` hashes them all) and it is an
/// ordinary data UTXO.
fn vault_utxo(request: VaultUtxoRequest) -> Result<ciborium::Value> {
    let decoded = DataUtxo::<VaultTerms>::try_from(request.utxo)?;
    if decoded.address.is_some() {
        return Err(anyhow!("a vault UTXO is not a unique data UTXO"));
    }
    encode(&VaultUtxoResponse {
        claim: to_bytes(&decoded.data.claim),
        utxo: decoded.utxo,
    })
}

fn address_key(request: AddressKeyRequest) -> Result<ciborium::Value> {
    encode(&AddressKeyResponse {
        viewing_pubkey: onetime::public_key(&onetime::scalar_from_material(&request.material)),
    })
}

/// Every (output, key) pair where the key derives the output's clear viewing
/// key from its R, with the output decrypted by that one-time secret.
fn scan_matches(request: &ScanRequest) -> Vec<ScanMatch> {
    let scalars: Vec<_> = request.keys.iter().map(ScanKey::scalar).collect();
    let mut matches = Vec::new();
    for (output_index, output) in request.outputs.iter().enumerate() {
        for (key_index, v) in scalars.iter().enumerate() {
            let Some(secret) = onetime::recognize(v, &output.r, &output.key) else {
                continue;
            };
            if let Ok(plaintext) = onetime::open(&secret, &output.tx_viewing_pk, &output.key, &output.salt, output.slot, &output.ciphertext) {
                matches.push(ScanMatch {
                    output: output_index as u32,
                    key: key_index as u32,
                    plaintext,
                });
            }
        }
    }
    matches
}

fn scan(request: ScanRequest) -> Result<ciborium::Value> {
    encode(&ScanResponse { matches: scan_matches(&request) })
}

fn claim_op(request: ClaimRequest) -> Result<ciborium::Value> {
    let value = claim(&field(&request.secret)?)?;
    encode(&ClaimResponse {
        claim: to_bytes(&value),
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PoseidonRequest {
    inputs: Vec<serde_bytes::ByteBuf>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PoseidonResponse {
    #[serde(with = "serde_bytes")]
    hash: [u8; 32],
}

/// The pool's Poseidon (circom parameters, big-endian 32-byte inputs), as the tree and the claim use it.
fn poseidon(request: PoseidonRequest) -> Result<ciborium::Value> {
    use spr_hasher::Hasher;
    let inputs: Vec<&[u8]> = request.inputs.iter().map(|input| input.as_slice()).collect();
    let hash = spr_hasher::Poseidon::hashv(&inputs).map_err(|error| anyhow!("poseidon: {error:?}"))?;
    encode(&PoseidonResponse { hash })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OnetimeDeriveRequest {
    #[serde(with = "serde_bytes")]
    base: [u8; 33],
    /// Seeds the randomness of r, so the derivation can be repeated.
    #[serde(with = "serde_bytes")]
    seed: [u8; 32],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OnetimeDeriveResponse {
    #[serde(with = "serde_bytes")]
    r: [u8; 33],
    #[serde(with = "serde_bytes")]
    key: [u8; 33],
}

/// A one-time key for `base` with r from a ChaCha20 stream seeded by `seed`.
fn onetime_derive(request: OnetimeDeriveRequest) -> Result<ciborium::Value> {
    use rand_chacha::rand_core::SeedableRng;
    let mut rng = rand_chacha::ChaCha20Rng::from_seed(request.seed);
    let onetime = onetime::derive_with(&request.base, &mut rng).map_err(|error| anyhow!("no one-time key for this viewing key: {error:?}"))?;
    encode(&OnetimeDeriveResponse { r: onetime.r, key: onetime.key })
}

fn run(host: &dyn Host, input: &[u8]) -> Result<ciborium::Value> {
    let envelope: Envelope = ciborium::from_reader(input).map_err(|error| anyhow!("invalid request: {error}"))?;
    match envelope.op.as_str() {
        "claim" => claim_op(decode(envelope.body)?),
        "deposit" => deposit(decode(envelope.body)?),
        "release" => release(decode(envelope.body)?),
        "transfer" => transfer(decode(envelope.body)?),
        "shield" => shield(decode(envelope.body)?),
        "unshield" => unshield(decode(envelope.body)?),
        "prove" => prove(host, decode(envelope.body)?),
        "vaultUtxo" => vault_utxo(decode(envelope.body)?),
        "addressKey" => address_key(decode(envelope.body)?),
        "onetimeKey" => onetime_op(decode(envelope.body)?),
        "scan" => scan(decode(envelope.body)?),
        "mirror" => encode(&mirror::mirror(decode(envelope.body)?)?),
        "replayTreeAccount" => encode(&mirror::replay_tree_account(decode(envelope.body)?)?),
        "events" => encode(&mirror::events(decode(envelope.body)?)?),
        "poseidon" => poseidon(decode(envelope.body)?),
        "treeRoots" => encode(&mirror::tree_roots(decode(envelope.body)?)?),
        "onetimeDerive" => onetime_derive(decode(envelope.body)?),
        "webSnapshotEncode" => encode(&websnapshot::encode(decode(envelope.body)?)?),
        "webSnapshotDecode" => encode(&websnapshot::decode(decode(envelope.body)?)?),
        #[cfg(not(feature = "mainnet-beta"))]
        "lockPoint" => universal::lock_point(decode(envelope.body)?),
        #[cfg(not(feature = "mainnet-beta"))]
        "lockHash" => universal::lock_hash(decode(envelope.body)?),
        #[cfg(not(feature = "mainnet-beta"))]
        "revealOpen" => universal::reveal_open(decode(envelope.body)?),
        #[cfg(feature = "test-raw")]
        other if raw::OPS.contains(&other) => raw::run(host.zk_dir(), other, envelope.body),
        other => Err(anyhow!("unknown operation {other}")),
    }
}

/// One CBOR request to one CBOR response; `false` when the response is an
/// error (`{ error: { name, code, message } }`).
pub fn handle(host: &dyn Host, input: &[u8]) -> (Vec<u8>, bool) {
    let (value, ok) = match run(host, input) {
        Ok(value) => (value, true),
        Err(error) => {
            let failure = Failure::from(error);
            let body = ErrorResponse {
                error: ErrorBody {
                    name: failure.name.into(),
                    code: failure.code.into(),
                    message: failure.message,
                },
            };
            match encode(&body) {
                Ok(value) => (value, false),
                Err(_) => (ciborium::Value::Null, false),
            }
        }
    };
    let mut output = Vec::new();
    if ciborium::into_writer(&value, &mut output).is_err() {
        output.clear();
    }
    (output, ok)
}

#[cfg(test)]
mod checkpoint_tests {
    use num_bigint::BigUint;
    use spr_hasher::Poseidon;
    use spr_merkle_tree::MerkleTree;
    use spr_tree::UTXO_TREE_HEIGHT;

    use crate::mirror::{
        append_merkle_leaves, apply_nullifier_batch, build_merkle_tree, empty_nullifier_tree,
        fixture::{field, fixture, POOL, TREE},
        mirror, MirrorRequest,
    };

    fn buf(bytes: &[u8; 32]) -> serde_bytes::ByteBuf {
        serde_bytes::ByteBuf::from(bytes.to_vec())
    }

    #[test]
    fn level_len_is_the_shift_and_never_overflows() {
        use crate::mirror::{level_len, NULLIFIER_TREE_HEIGHT};
        for n in [1usize, 2, 3, 1_000, 43_327, u32::MAX as usize] {
            for level in 0..=NULLIFIER_TREE_HEIGHT + 30 {
                let expected = ((n as u128 - 1) >> level) as usize + 1;
                assert_eq!(level_len(n, level), expected, "n {n} level {level}");
            }
        }
    }

    #[test]
    fn bottom_up_and_batch_trees_equal_sequential_append() {
        let leaves: Vec<[u8; 32]> = (0..65).map(|i| field(10_000 + i)).collect();
        let mut seq_utxo = MerkleTree::<Poseidon>::new(UTXO_TREE_HEIGHT, 0);
        for leaf in &leaves[..37] {
            seq_utxo.append(leaf).unwrap();
        }
        let mut fast_utxo = build_merkle_tree(&leaves[..37], UTXO_TREE_HEIGHT).unwrap();
        assert_eq!(fast_utxo.layers, seq_utxo.layers);
        assert_eq!(fast_utxo.root(), seq_utxo.root());
        for leaf in &leaves[37..] {
            seq_utxo.append(leaf).unwrap();
        }
        append_merkle_leaves(&mut fast_utxo, &leaves[37..]).unwrap();
        assert_eq!(fast_utxo.layers, seq_utxo.layers);
        assert_eq!(fast_utxo.root(), seq_utxo.root());

        let mut seq_imt = empty_nullifier_tree().unwrap();
        let mut fast_imt = empty_nullifier_tree().unwrap();
        for chunk in leaves.chunks(17) {
            for v in chunk {
                seq_imt.append(&BigUint::from_bytes_be(v)).unwrap();
            }
            apply_nullifier_batch(&mut fast_imt, chunk).unwrap();
            assert_eq!(fast_imt.merkle_tree.layers, seq_imt.merkle_tree.layers);
            assert_eq!(fast_imt.root(), seq_imt.root());
        }
    }

    #[test]
    fn checkpoint_incremental_replay_matches_full_replay() {
        let fx = fixture(2);
        let fresh = field(99);
        let full = mirror(MirrorRequest {
            tree_account: fx.account.clone(),
            tree: TREE,
            pool_program: POOL,
            transactions: fx.txs.clone(),
            raw_transactions: None,
            leaves: vec![buf(&field(1000))],
            values: vec![buf(&fresh), buf(&fx.applied[5]), buf(&fx.pending[1])],
            trees: true,
            checkpoint: None,
            want_checkpoint: false,
            want_events: false,
        })
        .unwrap();
        assert_eq!(full.status, "match");

        let n = fx.txs.len();
        let cuts = [0..8, 8..(n - 1), (n - 1)..n];
        let mut cp: Option<serde_bytes::ByteBuf> = None;
        let mut last = None;
        for (idx, range) in cuts.iter().enumerate() {
            let is_last = idx + 1 == cuts.len();
            let resp = mirror(MirrorRequest {
                tree_account: fx.account.clone(),
                tree: TREE,
                pool_program: POOL,
                transactions: fx.txs[range.clone()].to_vec(),
                raw_transactions: None,
                leaves: if is_last { vec![buf(&field(1000))] } else { vec![] },
                values: if is_last { vec![buf(&fresh), buf(&fx.applied[5]), buf(&fx.pending[1])] } else { vec![] },
                trees: is_last,
                checkpoint: cp.take(),
                want_checkpoint: true,
                want_events: false,
            })
            .unwrap();
            assert!(resp.checkpoint.is_some(), "step {idx} emitted checkpoint");
            cp = resp.checkpoint.clone();
            last = Some(resp);
        }
        let inc = last.unwrap();
        assert_eq!(inc.status, "match", "{}", inc.detail);
        assert_eq!(inc.utxo.mirror_root, full.utxo.mirror_root);
        assert_eq!(inc.nullifier.mirror_root, full.nullifier.mirror_root);
        assert!(inc.utxo.history_equal && inc.nullifier.history_equal);
        assert_eq!(inc.counts.transactions, full.counts.transactions);
        assert_eq!(inc.counts.outputs, full.counts.outputs);
        assert_eq!(inc.counts.nullifiers, full.counts.nullifiers);
        assert_eq!(inc.counts.batch_updates, full.counts.batch_updates);
        assert_eq!(inc.trees.as_ref().unwrap().leaves, full.trees.as_ref().unwrap().leaves);
        assert_eq!(inc.trees.as_ref().unwrap().queue, full.trees.as_ref().unwrap().queue);
        assert_eq!(inc.inclusion[0].as_ref().unwrap().path, full.inclusion[0].as_ref().unwrap().path);
        assert_eq!(inc.non_inclusion[0].path, full.non_inclusion[0].path);
        assert!(inc.non_inclusion[1].spent && inc.non_inclusion[2].spent);
    }

    mod erased {
        pub trait Encode {
            fn cbor(&self) -> Vec<u8>;
        }
        impl<T: serde::Serialize> Encode for T {
            fn cbor(&self) -> Vec<u8> {
                let mut out = Vec::new();
                ciborium::into_writer(self, &mut out).unwrap();
                out
            }
        }
    }

    fn fixture_checkpoint() -> (Vec<u8>, crate::mirror::MirrorResponse) {
        let fx = fixture(2);
        let response = mirror(MirrorRequest {
            tree_account: fx.account.clone(),
            tree: TREE,
            pool_program: POOL,
            transactions: fx.txs.clone(),
            raw_transactions: None,
            leaves: vec![],
            values: vec![],
            trees: true,
            checkpoint: None,
            want_checkpoint: true,
            want_events: false,
        })
        .unwrap();
        assert_eq!(response.status, "match", "{}", response.detail);
        (response.checkpoint.clone().unwrap().into_vec(), response)
    }

    #[test]
    fn a_compact_checkpoint_expands_to_the_same_bytes_and_refuses_a_changed_leaf_or_nullifier() {
        use crate::mirror::{checkpoint_trees, compact_checkpoint, expand_checkpoint};
        let (checkpoint, _) = fixture_checkpoint();
        let trees = checkpoint_trees(&checkpoint).unwrap();
        let compact = compact_checkpoint(&checkpoint).unwrap();
        assert!(compact.len() < checkpoint.len());
        assert_eq!(expand_checkpoint(&compact, TREE, &trees.leaves, trees.queue.clone()).unwrap(), checkpoint);

        let mut leaves = trees.leaves.clone();
        leaves[3][31] ^= 1;
        assert!(expand_checkpoint(&compact, TREE, &leaves, trees.queue.clone()).unwrap_err().to_string().contains("do not give its root"));
        let mut queue = trees.queue.clone();
        queue[0][31] ^= 1;
        assert!(expand_checkpoint(&compact, TREE, &trees.leaves, queue).unwrap_err().to_string().contains("nullifier root"));
        assert!(expand_checkpoint(&compact, TREE, &trees.leaves[1..], trees.queue.clone()).is_err());
    }

    #[test]
    fn a_web_snapshot_round_trips_to_the_records_b2_core_writes() {
        use crate::websnapshot::{decode, encode, DecodeRequest, EncodeRequest};
        let fx = fixture(2);
        let (checkpoint, response) = fixture_checkpoint();
        let trees = response.trees.as_ref().unwrap();
        let hex = |bytes: &[u8]| bytes.iter().map(|byte| format!("{byte:02x}")).collect::<String>();
        let signature = |index: usize| bs58::encode([index as u8 + 1; 64]).into_string();
        // The fixture's pool transactions as the JSON records b2-core caches.
        let records: Vec<String> = fx
            .txs
            .iter()
            .enumerate()
            .map(|(index, tx)| {
                let mut keys: Vec<[u8; 32]> = Vec::new();
                let mut at = |key: &[u8]| -> usize {
                    let key: [u8; 32] = key.try_into().unwrap();
                    keys.iter().position(|known| *known == key).unwrap_or_else(|| {
                        keys.push(key);
                        keys.len() - 1
                    })
                };
                let mut ix = |ix: &crate::mirror::Ix| {
                    let program = at(&ix.program_id);
                    let accounts = ix.accounts.iter().map(|account| at(account).to_string()).collect::<Vec<_>>().join(",");
                    format!("{{\"programIdIndex\":{program},\"accounts\":[{accounts}],\"data\":\"{}\",\"stackHeight\":{}}}", bs58::encode(&ix.data).into_string(), ix.stack_height)
                };
                let outer = tx.groups.iter().map(|group| ix(&group.outer)).collect::<Vec<_>>().join(",");
                let inner = tx
                    .groups
                    .iter()
                    .enumerate()
                    .filter(|(_, group)| !group.inner.is_empty())
                    .map(|(position, group)| format!("{{\"index\":{position},\"instructions\":[{}]}}", group.inner.iter().map(&mut ix).collect::<Vec<_>>().join(",")))
                    .collect::<Vec<_>>()
                    .join(",");
                let keys = keys.iter().map(|key| format!("\"{}\"", bs58::encode(key).into_string())).collect::<Vec<_>>().join(",");
                format!("{{\"version\":2,\"signature\":\"{}\",\"slot\":\"{}\",\"err\":null,\"accountKeys\":[{keys}],\"instructions\":[{outer}],\"innerInstructions\":[{inner}]}}", signature(index), tx.slot)
            })
            .collect();
        let mut listing: Vec<String> = fx.txs.iter().enumerate().map(|(index, tx)| format!("{{\"signature\":\"{}\",\"ok\":true,\"slot\":\"{}\"}}", signature(index), tx.slot)).collect();
        listing.insert(1, format!("{{\"signature\":\"{}\",\"ok\":false,\"slot\":\"{}\"}}", signature(200), fx.txs[0].slot));
        let v1 = format!(
            "{{\"format\":\"tree-mirror-snapshot\",\"version\":1,\"tree\":\"{}\",\"poolProgram\":\"{}\",\"position\":{{}},\"utxoTree\":{{\"nextIndex\":{},\"root\":\"{}\",\"leaves\":[{}]}},\"nullifierTree\":{{\"nextIndex\":{},\"sequence\":{},\"root\":\"{}\",\"queue\":[{}]}},\"listing\":[{}],\"transactions\":[{}]}}\n",
            bs58::encode(TREE).into_string(),
            bs58::encode(POOL).into_string(),
            trees.leaves.len(),
            hex(&response.utxo.mirror_root),
            trees.leaves.iter().map(|leaf| format!("\"{}\"", hex(leaf))).collect::<Vec<_>>().join(","),
            response.nullifier.mirror_next_index,
            response.nullifier.mirror_sequence,
            hex(&response.nullifier.mirror_root),
            trees.queue.iter().map(|value| format!("\"{}\"", hex(value))).collect::<Vec<_>>().join(","),
            listing.join(","),
            records.join(","),
        );
        let encoded = encode(EncodeRequest { snapshot: v1.clone().into_bytes().into(), checkpoint: checkpoint.clone().into() }).unwrap().bytes.into_vec();
        let decoded = decode(DecodeRequest { bytes: encoded.clone().into() }).unwrap();
        assert_eq!((decoded.tree, decoded.pool_program), (TREE, POOL));
        assert_eq!(decoded.listing.len(), fx.txs.len() + 1);
        assert_eq!(decoded.listing.iter().filter(|entry| !entry.ok).map(|entry| entry.signature.clone()).collect::<Vec<_>>(), vec![signature(200)]);
        let records_bytes = decoded.records.clone();
        assert_eq!(String::from_utf8(decoded.records.into_vec()).unwrap(), format!("{}\n", records.join("\n")));
        assert_eq!(decoded.checkpoint.into_vec(), checkpoint);
        let parsed = crate::mirror::events(crate::mirror::EventsRequest { pool_program: POOL, transactions: vec![], raw_transactions: Some(records_bytes) }).unwrap();
        let cbor = |value: &dyn erased::Encode| value.cbor();
        assert_eq!(cbor(&decoded.events), cbor(&parsed.transactions));
        assert!(decoded.events.iter().any(|tx| !tx.events.is_empty()));

        // A snapshot whose leaves are not the checkpoint's is refused.
        let other = v1.replacen(&hex(&trees.leaves[0]), &"ab".repeat(32), 1);
        assert!(encode(EncodeRequest { snapshot: other.into_bytes().into(), checkpoint: checkpoint.clone().into() }).is_err());
        // Cut short, it does not decode.
        assert!(decode(DecodeRequest { bytes: encoded[..encoded.len() - 1].to_vec().into() }).is_err());
        // Without its first transaction, the transactions do not give the checkpoint's trees.
        let fewer = v1.replacen(&format!("[{},", records[0]), "[", 1).replacen(&format!("[{},", listing[0]), "[", 1);
        assert_ne!(fewer, v1);
        let Err(error) = decode(DecodeRequest { bytes: encode(EncodeRequest { snapshot: fewer.into_bytes().into(), checkpoint: checkpoint.into() }).unwrap().bytes }) else { panic!("decoded without its first transaction") };
        assert!(error.to_string().contains("leaves jump"), "{error}");
    }
}
