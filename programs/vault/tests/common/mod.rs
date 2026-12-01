//! Connects the Rust tests to the stack `scripts/localnet.sh` runs.

use std::{env, fs, path::PathBuf};

use anyhow::{anyhow, Result};
use solana_address::Address;
use solana_instruction::Instruction;
use solana_signature::Signature;
use solana_signer::Signer;
use spr_client::{
    ComputeBudgetConfig, HistoryFilters, IndexerRpcConfig, Rpc, SolanaRpc, SprClient,
};
use spr_transaction::ShieldedTransaction;

/// Program transactions verify a Groth16 proof and CPI into the pool.
const TRANSACT_COMPUTE_UNIT_LIMIT: u32 = 1_400_000;

pub struct Localnet {
    pub client: SprClient<SolanaRpc>,
    pub rpc_url: String,
    pub tree: Address,
    pub tree_id: u16,
}

fn loopback(name: &str, default: &str) -> Result<String> {
    let url = env::var(name).unwrap_or_else(|_| default.to_owned());
    let host = url
        .split("://")
        .nth(1)
        .and_then(|rest| rest.split([':', '/']).next())
        .unwrap_or_default();
    if !matches!(host, "127.0.0.1" | "localhost" | "[::1]") {
        return Err(anyhow!("{name} must be a loopback URL"));
    }
    Ok(url)
}

impl Localnet {
    pub fn connect() -> Result<Self> {
        let rpc_url = loopback("ZOLANA_ENDPOINT", "http://127.0.0.1:8899")?;
        let indexer_url = loopback("ZOLANA_INDEXER_URL", "http://127.0.0.1:8784")?;
        let prover_url = loopback("ZOLANA_PROVER_URL", "http://127.0.0.1:3001")?;
        let client =
            SprClient::from_urls(SolanaRpc::new(rpc_url.clone()), indexer_url, prover_url, None)?;
        Ok(Self {
            client,
            rpc_url,
            tree: spr_interface::pda::tree(0),
            tree_id: 0,
        })
    }
}

pub fn airdrop(localnet: &Localnet, to: &Address, lamports: u64) -> Result<Signature> {
    Ok(SolanaRpc::new(localnet.rpc_url.clone()).airdrop(to, lamports)?)
}

/// Sends a v1 transaction paid by `signers[0]` and returns its signature and slot.
pub fn send_with(
    localnet: &Localnet,
    signers: &[&dyn Signer],
    instruction: Instruction,
) -> Result<(Signature, u64)> {
    let payer = signers
        .first()
        .ok_or_else(|| anyhow!("no fee payer"))?
        .pubkey();
    let signature = localnet.client.create_and_send_transaction(
        &[instruction],
        payer,
        signers,
        ComputeBudgetConfig::new(TRANSACT_COMPUTE_UNIT_LIMIT),
    )?;
    let slot = localnet
        .client
        .get_signature_statuses(vec![signature])?
        .first()
        .and_then(|status| status.as_ref())
        .map(|status| status.slot)
        .ok_or_else(|| anyhow!("no status for {signature} after confirmation"))?;
    Ok((signature, slot))
}

#[allow(dead_code)]
pub fn send(
    localnet: &Localnet,
    signer: &dyn Signer,
    instruction: Instruction,
) -> Result<(Signature, u64)> {
    send_with(localnet, &[signer], instruction)
}

pub fn shielded_transactions(
    localnet: &Localnet,
    tags: Vec<[u8; 32]>,
    slot: u64,
) -> Result<Vec<ShieldedTransaction>> {
    Ok(localnet
        .client
        .get_shielded_transactions_by_tags(
            tags,
            None,
            Some(50),
            HistoryFilters::default(),
            Some(IndexerRpcConfig::at_slot(slot)),
        )?
        .data
        .into_iter()
        .flat_map(|item| item.events)
        .collect())
}

/// Public results for the TypeScript suite, under `target/results/<name>.json`.
pub fn write_result(name: &str, value: serde_json::Value) -> Result<()> {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../target/results");
    fs::create_dir_all(&dir)?;
    fs::write(
        dir.join(format!("{name}.json")),
        serde_json::to_string_pretty(&value)?,
    )?;
    Ok(())
}
