//! Test-only operations (feature `test-raw`, binary `vault-prover-raw`).
//! They skip the helper's own checks so the localnet tests can hand false
//! statements to the circuits and craft one-time keys with small-order parts.
//! No normal or release build compiles this module.

use std::{
    collections::BTreeMap,
    fs,
    panic::{catch_unwind, AssertUnwindSafe},
    path::Path,
    time::Instant,
};

use anyhow::{anyhow, Result};
use rand::{rngs::OsRng, RngCore};
use serde::{Deserialize, Serialize};
use solana_address::Address;
use spr_program::{
    from_decimal,
    proof::{compressed_proof, SolanaVerifyingKey},
    transaction_hash,
    verifier::{public_hash, verify_groth16},
    ClientInputs, InputRecords, ProgramProofInputs, PublicTransfer,
};
use vault_program::{
    circuits::{
        Unshield, UnshieldPrivateInputs, UnshieldPublicInputs, VaultUniversal, VaultUniversalPrivateInputs,
        VaultUniversalPublicInputs,
    },
    key_fields,
    onetime::{self, raw as ot, Key},
    VAULT_OWNER_HASH,
};
use xark::prover::Fr;

use super::{
    decode, encode, field, transfer_parts, unshield_parts, Assignment, ScanKey, ScanMatch, ScanOutput, ScanRequest,
    TransferProgram, TransferRequest, UnshieldRequest,
};

pub const OPS: &[&str] = &[
    "rawProve",
    "rawPublicHash",
    "rawTransfer",
    "rawUnshield",
    "onetimeMod8",
    "onetimeCases",
    "onetimeShared",
    "onetimeBatch",
    "scanTimed",
    "mirrorFixture",
    "mirrorFixtureDeposits",
];

pub fn run(zk_dir: &Path, op: &str, body: ciborium::Value) -> Result<ciborium::Value> {
    match op {
        "rawProve" => raw_prove(zk_dir, decode(body)?),
        "rawPublicHash" => raw_public_hash(decode(body)?),
        "rawTransfer" => raw_transfer(decode(body)?),
        "rawUnshield" => raw_unshield(decode(body)?),
        "onetimeMod8" => onetime_mod8(decode(body)?),
        "onetimeCases" => onetime_cases(decode(body)?),
        "onetimeShared" => onetime_shared(decode(body)?),
        "onetimeBatch" => onetime_batch(decode(body)?),
        "scanTimed" => scan_timed(decode(body)?),
        "mirrorFixture" => mirror_fixture(decode(body)?),
        "mirrorFixtureDeposits" => mirror_fixture_deposits(decode(body)?),
        other => Err(anyhow!("unknown operation {other}")),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawProveRequest {
    circuit: String,
    #[serde(with = "serde_bytes")]
    proof_inputs: Vec<u8>,
    /// Replaces the `public_hash` input: the statement the proof would claim.
    #[serde(with = "serde_bytes")]
    public_hash: [u8; 32],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RawProveResponse {
    proved: bool,
    /// Why Xark made no proof: its error, or its panic message. (Not `error`:
    /// the TypeScript client reads a top-level `error` as a failed request.)
    failure: Option<String>,
    /// For a proof that was made: whether it verifies against the circuit's key and `public_hash`.
    verifies: Option<bool>,
    prove_ms: f64,
}

/// Proves an assignment as given: no check before Xark, and the proof is not
/// required to verify (whether it does is reported).
fn raw_prove(zk_dir: &Path, request: RawProveRequest) -> Result<ciborium::Value> {
    if !super::CIRCUITS.contains(&request.circuit.as_str()) {
        return Err(anyhow!("unknown circuit {}", request.circuit));
    }
    let mut fields: BTreeMap<String, String> = ciborium::from_reader(request.proof_inputs.as_slice())
        .map_err(|error| anyhow!("invalid proof inputs: {error}"))?;
    let hash: Fr = field(&request.public_hash)?.into();
    fields.insert("public_hash".into(), hash.to_string());
    let assignment = Assignment(
        fields
            .into_iter()
            .map(|(name, value)| {
                let value = from_decimal(&value).map_err(|error| anyhow!("{name}: {error}"))?;
                Ok((name, value.into()))
            })
            .collect::<Result<_>>()?,
    );
    let dir = zk_dir.join(&request.circuit);
    let started = Instant::now();
    let attempt = catch_unwind(AssertUnwindSafe(|| xark::prover::circuit_at(&dir).prove(assignment)));
    let prove_ms = started.elapsed().as_secs_f64() * 1000.0;
    let response = match attempt {
        Err(panic) => RawProveResponse {
            proved: false,
            failure: Some(format!(
                "panic: {}",
                panic.downcast_ref::<String>().cloned().or_else(|| panic.downcast_ref::<&str>().map(|text| (*text).to_string())).unwrap_or_default()
            )),
            verifies: None,
            prove_ms,
        },
        Ok(Err(error)) => RawProveResponse { proved: false, failure: Some(format!("{error:#}")), verifies: None, prove_ms },
        Ok(Ok(proof)) => {
            let compressed = compressed_proof(&proof.proof).map_err(anyhow::Error::msg)?;
            let key = SolanaVerifyingKey::from_xark(&fs::read(dir.join("vk.bin"))?).map_err(anyhow::Error::msg)?;
            RawProveResponse {
                proved: true,
                failure: None,
                verifies: Some(verify_groth16(&compressed, request.public_hash, &key.as_key()).is_ok()),
                prove_ms,
            }
        }
    };
    encode(&response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawTransferLeg {
    #[serde(with = "serde_bytes")]
    mint: [u8; 32],
    is_deposit: bool,
    amount: u64,
    #[serde(with = "serde_bytes")]
    account: [u8; 32],
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawPublicHashRequest {
    /// The circuit's public fields in declaration order, each 32 bytes.
    fields: Vec<serde_bytes::ByteBuf>,
    #[serde(with = "serde_bytes")]
    private_tx_hash: [u8; 32],
    transfers: Vec<RawTransferLeg>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RawPublicHashResponse {
    #[serde(with = "serde_bytes")]
    public_hash: [u8; 32],
}

/// The public hash the on-chain verifier computes for these public fields,
/// private transaction hash and public legs.
fn raw_public_hash(request: RawPublicHashRequest) -> Result<ciborium::Value> {
    let fields = request
        .fields
        .iter()
        .map(|bytes| <&[u8; 32]>::try_from(bytes.as_slice()).map_err(|_| anyhow!("a public field is 32 bytes")))
        .collect::<Result<Vec<_>>>()?;
    let transfers: Vec<PublicTransfer> = request
        .transfers
        .iter()
        .map(|leg| PublicTransfer {
            mint: Address::new_from_array(leg.mint),
            is_deposit: leg.is_deposit,
            amount: leg.amount,
            account: Address::new_from_array(leg.account),
        })
        .collect();
    let transaction = transaction_hash(&request.private_tx_hash, &transfers).map_err(|error| anyhow!("transaction hash: {error:?}"))?;
    let hashed: Vec<_> = fields.iter().map(|bytes| spr_program::verifier::Field::Hash(bytes)).collect();
    let public_hash = public_hash(&hashed, &transaction).map_err(|error| anyhow!("public hash: {error:?}"))?;
    encode(&RawPublicHashResponse { public_hash })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RawInputsResponse {
    /// The assignment (CBOR map, as `prove` takes it) with a zero `public_hash`.
    #[serde(with = "serde_bytes")]
    proof_inputs: Vec<u8>,
    circuit: &'static str,
    /// The public fields this assignment carries, in declaration order: the
    /// vault owner hash, each output's R as two fields, then the circuit's others.
    public_fields: Vec<serde_bytes::ByteBuf>,
    /// A vault_universal transfer's reveal.
    #[serde(skip_serializing_if = "Option::is_none")]
    reveal: Option<serde_bytes::ByteBuf>,
}

fn proof_inputs<P: xark::Input>(
    program: &P,
    circuit: &'static str,
    keys: [&onetime::Onetime; 2],
    more: &[spr_program::Field],
    reveal: Option<[u8; 64]>,
) -> Result<ciborium::Value> {
    let inputs = ProgramProofInputs::new(program, field(&[0u8; 32])?);
    let mut bytes = Vec::new();
    ciborium::into_writer(&inputs.encoded(), &mut bytes).map_err(|error| anyhow!("cannot encode proof inputs: {error}"))?;
    let mut public_fields = vec![serde_bytes::ByteBuf::from(VAULT_OWNER_HASH.to_vec())];
    for key in keys {
        for half in key_fields(&key.r) {
            public_fields.push(serde_bytes::ByteBuf::from(half.to_vec()));
        }
    }
    for value in more {
        public_fields.push(serde_bytes::ByteBuf::from(spr_program::to_bytes(value).to_vec()));
    }
    let reveal = reveal.map(|bytes| serde_bytes::ByteBuf::from(bytes.to_vec()));
    encode(&RawInputsResponse { proof_inputs: bytes, circuit, public_fields, reveal })
}

/// A transfer's assignment from the request as given: the circuit is not run
/// natively first (`prepare` would), so a false statement reaches Xark.
fn raw_transfer(request: TransferRequest) -> Result<ciborium::Value> {
    let parts = transfer_parts(request)?;
    let mut records = InputRecords::new();
    records.address(&parts.sender)?;
    let TransferProgram::Universal(client) = parts.program;
    let program = VaultUniversal {
        private: <VaultUniversalPrivateInputs as ClientInputs>::from_client(client.private, &mut records)?,
        public: <VaultUniversalPublicInputs as ClientInputs>::from_client(client.public, &mut records)?,
    };
    let public = &program.public;
    let more = [public.reveal_r_lo, public.reveal_r_hi, public.reveal_c, public.slot_bound, public.treasury_owner];
    proof_inputs(&program, "vault_universal", [&parts.payment, &parts.change], &more, parts.reveal)
}

/// An unshield's assignment from the request as given; see `raw_transfer`.
fn raw_unshield(request: UnshieldRequest) -> Result<ciborium::Value> {
    let parts = unshield_parts(request)?;
    let mut records = InputRecords::new();
    records.address(&parts.sender)?;
    let program = Unshield {
        private: <UnshieldPrivateInputs as ClientInputs>::from_client(parts.client.private, &mut records)?,
        public: <UnshieldPublicInputs as ClientInputs>::from_client(parts.client.public, &mut records)?,
    };
    let more = [program.public.treasury_owner];
    proof_inputs(&program, "unshield", [&parts.zero, &parts.change], &more, None)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Mod8Request {
    #[serde(with = "serde_bytes")]
    material: [u8; 64],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Mod8Response {
    mod8: u8,
}

/// The address viewing scalar's residue modulo 8.
fn onetime_mod8(request: Mod8Request) -> Result<ciborium::Value> {
    encode(&Mod8Response { mod8: ot::mod8(&onetime::scalar_from_material(&request.material)) })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CasesRequest {
    /// The recipient's address viewing key.
    #[serde(with = "serde_bytes")]
    base: [u8; 33],
    /// An output's plaintext, from a real UTXO of the recipient.
    #[serde(with = "serde_bytes")]
    plaintext: Vec<u8>,
    #[serde(with = "serde_bytes")]
    salt: [u8; 16],
    slot: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CraftedOutput {
    #[serde(with = "serde_bytes")]
    r: Key,
    #[serde(with = "serde_bytes")]
    key: Key,
    #[serde(with = "serde_bytes")]
    tx_viewing_pk: Key,
    #[serde(with = "serde_bytes")]
    ciphertext: Vec<u8>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CasesResponse {
    honest: CraftedOutput,
    /// R plus the i-th small-order point.
    r: Vec<CraftedOutput>,
    /// The transaction viewing key plus T, with a ciphertext made for those published bytes.
    tx_published: Vec<CraftedOutput>,
    /// The transaction viewing key plus T, with the honest ciphertext.
    tx_honest: Vec<CraftedOutput>,
}

fn random32() -> [u8; 32] {
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    bytes
}

/// One honest output for `base` and its 24 small-order variants.
fn onetime_cases(request: CasesRequest) -> Result<ciborium::Value> {
    let onetime = onetime::derive(&request.base).map_err(|error| anyhow!("no one-time key: {error:?}"))?;
    let tx_secret = random32();
    let tx = ot::tx_public(tx_secret);
    let seal = |published: &Key| {
        ot::seal(tx_secret, published, &onetime.key, &request.salt, request.slot, &request.plaintext).map_err(|error| anyhow!("seal: {error:?}"))
    };
    let honest_ciphertext = seal(&tx)?;
    let torsion = |key: &Key, index: usize| ot::add_torsion(key, index).ok_or_else(|| anyhow!("no Edwards lift"));
    let (mut r, mut tx_published, mut tx_honest) = (Vec::new(), Vec::new(), Vec::new());
    for index in 0..8 {
        r.push(CraftedOutput { r: torsion(&onetime.r, index)?, key: onetime.key, tx_viewing_pk: tx, ciphertext: honest_ciphertext.clone() });
        let published = torsion(&tx, index)?;
        tx_published.push(CraftedOutput { r: onetime.r, key: onetime.key, tx_viewing_pk: published, ciphertext: seal(&published)? });
        tx_honest.push(CraftedOutput { r: onetime.r, key: onetime.key, tx_viewing_pk: published, ciphertext: honest_ciphertext.clone() });
    }
    encode(&CasesResponse {
        honest: CraftedOutput { r: onetime.r, key: onetime.key, tx_viewing_pk: tx, ciphertext: honest_ciphertext },
        r,
        tx_published,
        tx_honest,
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SharedOutput {
    #[serde(with = "serde_bytes")]
    r: Key,
    #[serde(with = "serde_bytes")]
    key: Key,
    #[serde(with = "serde_bytes")]
    tx_viewing_pk: Key,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SharedRequest {
    key: ScanKey,
    outputs: Vec<SharedOutput>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SharedResult {
    /// `recognize`'s shared secret from R.
    #[serde(with = "serde_bytes")]
    r_shared: Option<Vec<u8>>,
    recognized: bool,
    /// `open`'s shared secret from the transaction viewing key, for a recognized output.
    #[serde(with = "serde_bytes")]
    tx_shared: Option<Vec<u8>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SharedResponse {
    results: Vec<SharedResult>,
}

/// The two shared secrets the scan computes for each output.
fn onetime_shared(request: SharedRequest) -> Result<ciborium::Value> {
    let v = request.key.scalar();
    let results = request
        .outputs
        .iter()
        .map(|output| {
            let secret = onetime::recognize(&v, &output.r, &output.key);
            SharedResult {
                r_shared: ot::shared_r(&v, &output.r).map(|bytes| bytes.to_vec()),
                recognized: secret.is_some(),
                tx_shared: secret.and_then(|secret| ot::shared_tx(&secret, &output.tx_viewing_pk)).map(|bytes| bytes.to_vec()),
            }
        })
        .collect();
    encode(&SharedResponse { results })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BatchRequest {
    #[serde(with = "serde_bytes")]
    base: [u8; 33],
    #[serde(with = "serde_bytes")]
    plaintext: Vec<u8>,
    #[serde(with = "serde_bytes")]
    salt: [u8; 16],
    mine: u32,
    others: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BatchOutput {
    #[serde(with = "serde_bytes")]
    r: Key,
    #[serde(with = "serde_bytes")]
    key: Key,
    #[serde(with = "serde_bytes")]
    tx_viewing_pk: Key,
    #[serde(with = "serde_bytes")]
    salt: [u8; 16],
    slot: u32,
    #[serde(with = "serde_bytes")]
    ciphertext: Vec<u8>,
    mine: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BatchResponse {
    outputs: Vec<BatchOutput>,
}

/// `mine` honest outputs for `base` and `others` for fresh random keys,
/// interleaved, each encrypted like a real vault output.
fn onetime_batch(request: BatchRequest) -> Result<ciborium::Value> {
    let total = request.mine + request.others;
    let mut outputs = Vec::with_capacity(total as usize);
    for position in 0..total {
        let mine = request.mine > 0 && position % (total / request.mine).max(1) == 0 && outputs.iter().filter(|output: &&BatchOutput| output.mine).count() < request.mine as usize;
        let base = if mine {
            request.base
        } else {
            let mut wide = [0u8; 64];
            OsRng.fill_bytes(&mut wide);
            onetime::public_key(&onetime::scalar_from_material(&wide))
        };
        let onetime = onetime::derive(&base).map_err(|error| anyhow!("no one-time key: {error:?}"))?;
        let tx_secret = random32();
        let tx = ot::tx_public(tx_secret);
        let ciphertext = ot::seal(tx_secret, &tx, &onetime.key, &request.salt, 0, &request.plaintext).map_err(|error| anyhow!("seal: {error:?}"))?;
        outputs.push(BatchOutput { r: onetime.r, key: onetime.key, tx_viewing_pk: tx, salt: request.salt, slot: 0, ciphertext, mine });
    }
    encode(&BatchResponse { outputs })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ScanTimedRequest {
    /// `current`: the wallet's scan loop (`scan_matches`); `uncleared`: the same
    /// loop with `recognize` and `open` without cofactor clearing.
    variant: String,
    keys: Vec<ScanKey>,
    outputs: Vec<ScanOutput>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ScanTimedResponse {
    matches: u32,
    elapsed_ms: f64,
}

fn uncleared_matches(request: &ScanRequest) -> Vec<ScanMatch> {
    let scalars: Vec<_> = request.keys.iter().map(ScanKey::scalar).collect();
    let mut matches = Vec::new();
    for (output_index, output) in request.outputs.iter().enumerate() {
        for (key_index, v) in scalars.iter().enumerate() {
            let Some(secret) = ot::uncleared::recognize(v, &output.r, &output.key) else {
                continue;
            };
            if let Ok(plaintext) = ot::uncleared::open(&secret, &output.tx_viewing_pk, &output.key, &output.salt, output.slot, &output.ciphertext) {
                matches.push(ScanMatch { output: output_index as u32, key: key_index as u32, plaintext });
            }
        }
    }
    matches
}

/// The scan loop's own time over the given outputs, without process start or I/O.
fn scan_timed(request: ScanTimedRequest) -> Result<ciborium::Value> {
    let scan = ScanRequest { keys: request.keys, outputs: request.outputs };
    let started = Instant::now();
    let matches = match request.variant.as_str() {
        "current" => super::scan_matches(&scan),
        "uncleared" => uncleared_matches(&scan),
        other => return Err(anyhow!("unknown variant {other}")),
    };
    let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
    encode(&ScanTimedResponse { matches: matches.len() as u32, elapsed_ms })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FixtureRequest {
    batches: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FixtureResponse {
    #[serde(with = "serde_bytes")]
    tree_account: Vec<u8>,
    #[serde(with = "serde_bytes")]
    tree: [u8; 32],
    #[serde(with = "serde_bytes")]
    pool_program: [u8; 32],
    transactions: Vec<crate::mirror::Tx>,
    /// Nullifiers a batch update applied to the tree, and ones still queued.
    applied: Vec<serde_bytes::ByteBuf>,
    pending: Vec<serde_bytes::ByteBuf>,
}

/// A synthetic tree account and its transactions with small (10-value)
/// nullifier batches, from `mirror::fixture`.
fn mirror_fixture(request: FixtureRequest) -> Result<ciborium::Value> {
    use crate::mirror::fixture::{fixture, POOL, TREE};
    let built = fixture(request.batches);
    let bufs = |values: &[[u8; 32]]| values.iter().map(|value| serde_bytes::ByteBuf::from(value.to_vec())).collect();
    encode(&FixtureResponse { tree_account: built.account, tree: TREE, pool_program: POOL, transactions: built.txs, applied: bufs(&built.applied), pending: bufs(&built.pending) })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DepositsFixtureRequest {
    transactions: u64,
}

/// A synthetic tree account and `transactions` output-only deposits, from `mirror::fixture::deposits`.
fn mirror_fixture_deposits(request: DepositsFixtureRequest) -> Result<ciborium::Value> {
    use crate::mirror::fixture::{deposits, POOL, TREE};
    let built = deposits(request.transactions);
    encode(&FixtureResponse { tree_account: built.account, tree: TREE, pool_program: POOL, transactions: built.txs, applied: Vec::new(), pending: Vec::new() })
}
