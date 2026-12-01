//! The web wallet's tree snapshot: the same public chain data as a version 1
//! snapshot (docs/SNAPSHOT_FORMAT.md) in a compact binary form, with the
//! mirror's checkpoint at the cut so an import replays only what came after.
//!
//! `encode` takes a version 1 snapshot and the checkpoint of replaying it, and
//! refuses unless the checkpoint's leaves, queue and roots are the snapshot's.
//! `decode` gives back the listing, each transaction as the JSON record b2-core
//! caches (byte for byte what `canonicalRecord` writes), each transaction's
//! events, and the full checkpoint: its trees rebuilt from the leaves and
//! nullifiers the transactions append, and checked against the recorded roots.
//!
//! Layout (integers little-endian; "nodes" is a u32 count, then 32 bytes each):
//!
//! ```text
//! "WEBSNAP1" tree[32] pool_program[32]
//! keys: u32 n, n x 32 bytes                       every account key, first use first
//! listing: u32 n, n x (signature[64], slot u64, ok u8)
//! transactions: u32 n (one per ok listing entry, same order), each:
//!   u16 keys, keys x u32 key index
//!   u16 instructions, each: instruction
//!   u16 groups, each: u16 index, u16 instructions, each: instruction
//! instruction: u16 program index, u16 accounts, accounts x u16, u32 stack height, u32 len, data
//! checkpoint: u32 len, compact checkpoint (mirror::compact_checkpoint: no tree contents)
//! ```

use std::fmt::Write as _;

use anyhow::{anyhow, Result};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use solana_pubkey::Pubkey;
use spr_event_parser::{InstructionGroup, ParsedInstruction};

use crate::base58;
use crate::mirror::{compact_checkpoint, expand_checkpoint, shielded_events_one, tree_contents, CheckpointTrees, TransactionEvents};

const MAGIC: &[u8; 8] = b"WEBSNAP1";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct V1Ix {
    program_id_index: u16,
    accounts: Vec<u16>,
    data: String,
    stack_height: u32,
}

#[derive(Deserialize)]
struct V1Group {
    index: u16,
    instructions: Vec<V1Ix>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct V1Tx {
    version: u32,
    signature: String,
    slot: String,
    err: serde_json::Value,
    account_keys: Vec<String>,
    instructions: Vec<V1Ix>,
    inner_instructions: Vec<V1Group>,
}

#[derive(Deserialize)]
struct V1Listing {
    signature: String,
    ok: bool,
    slot: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct V1Utxo {
    root: String,
    leaves: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct V1Nullifier {
    root: String,
    queue: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct V1 {
    format: String,
    version: u32,
    tree: String,
    pool_program: String,
    utxo_tree: V1Utxo,
    nullifier_tree: V1Nullifier,
    listing: Vec<V1Listing>,
    transactions: Vec<V1Tx>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EncodeRequest {
    /// A version 1 snapshot, as `TreeMirror.snapshot` writes it.
    pub snapshot: serde_bytes::ByteBuf,
    /// The mirror's checkpoint after replaying exactly that snapshot's transactions.
    pub checkpoint: serde_bytes::ByteBuf,
}

#[derive(Serialize)]
pub struct EncodeResponse {
    pub bytes: serde_bytes::ByteBuf,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecodeRequest {
    pub bytes: serde_bytes::ByteBuf,
}

#[derive(Serialize)]
pub struct ListingEntry {
    pub signature: String,
    pub ok: bool,
    pub slot: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DecodeResponse {
    #[serde(with = "serde_bytes")]
    pub tree: [u8; 32],
    #[serde(with = "serde_bytes")]
    pub pool_program: [u8; 32],
    pub listing: Vec<ListingEntry>,
    /// One JSON record per successful listing entry, in listing order, newline-separated.
    pub records: serde_bytes::ByteBuf,
    /// Each record's events, as the `events` operation gives them.
    pub events: Vec<TransactionEvents>,
    pub checkpoint: serde_bytes::ByteBuf,
}

fn b58_fixed<const N: usize>(text: &str) -> Result<[u8; N]> {
    let mut out = [0u8; N];
    let len = bs58::decode(text).onto(&mut out).map_err(|error| anyhow!("base58: {error}"))?;
    if len != N {
        return Err(anyhow!("base58 value of {len} bytes, expected {N}"));
    }
    Ok(out)
}

fn hex32(text: &str) -> Result<[u8; 32]> {
    if text.len() != 64 {
        return Err(anyhow!("not 32 bytes of hex"));
    }
    let mut out = [0u8; 32];
    for (index, byte) in out.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&text[index * 2..index * 2 + 2], 16).map_err(|error| anyhow!("hex: {error}"))?;
    }
    Ok(out)
}

struct Writer(Vec<u8>);

impl Writer {
    fn u16(&mut self, value: usize) -> Result<()> {
        self.0.extend_from_slice(&u16::try_from(value).map_err(|_| anyhow!("{value} does not fit the snapshot's u16"))?.to_le_bytes());
        Ok(())
    }
    fn u32(&mut self, value: usize) -> Result<()> {
        self.0.extend_from_slice(&u32::try_from(value).map_err(|_| anyhow!("{value} does not fit the snapshot's u32"))?.to_le_bytes());
        Ok(())
    }
    fn u64(&mut self, value: u64) {
        self.0.extend_from_slice(&value.to_le_bytes());
    }
    fn bytes(&mut self, bytes: &[u8]) {
        self.0.extend_from_slice(bytes);
    }
    fn ix(&mut self, ix: &V1Ix) -> Result<()> {
        self.u16(ix.program_id_index as usize)?;
        self.u16(ix.accounts.len())?;
        for &account in &ix.accounts {
            self.u16(account as usize)?;
        }
        self.u32(ix.stack_height as usize)?;
        let data = base58::decode(&ix.data).map_err(|error| anyhow!("instruction data base58: {error}"))?;
        self.u32(data.len())?;
        self.bytes(&data);
        Ok(())
    }
}

pub fn encode(request: EncodeRequest) -> Result<EncodeResponse> {
    let v1: V1 = serde_json::from_slice(&request.snapshot).map_err(|error| anyhow!("the snapshot is not version 1 JSON: {error}"))?;
    if v1.format != "tree-mirror-snapshot" || v1.version != 1 {
        return Err(anyhow!("not a version 1 tree mirror snapshot"));
    }
    let tree: [u8; 32] = b58_fixed(&v1.tree)?;
    let trees: CheckpointTrees = crate::mirror::checkpoint_trees(&request.checkpoint)?;
    let leaves = v1.utxo_tree.leaves.iter().map(|leaf| hex32(leaf)).collect::<Result<Vec<_>>>()?;
    let queue = v1.nullifier_tree.queue.iter().map(|value| hex32(value)).collect::<Result<Vec<_>>>()?;
    if trees.leaves != leaves || trees.queue != queue {
        return Err(anyhow!("the checkpoint's leaves or queue differ from the snapshot's"));
    }
    if trees.utxo_root != hex32(&v1.utxo_tree.root)? || trees.nullifier_root != hex32(&v1.nullifier_tree.root)? {
        return Err(anyhow!("the checkpoint's roots differ from the snapshot's"));
    }

    let mut w = Writer(Vec::with_capacity(request.snapshot.len() / 2));
    w.bytes(MAGIC);
    w.bytes(&tree);
    w.bytes(&b58_fixed::<32>(&v1.pool_program)?);

    let mut index = std::collections::HashMap::<&str, usize>::new();
    let mut keys: Vec<&str> = Vec::new();
    for tx in &v1.transactions {
        for key in &tx.account_keys {
            index.entry(key.as_str()).or_insert_with(|| {
                keys.push(key.as_str());
                keys.len() - 1
            });
        }
    }
    w.u32(keys.len())?;
    for key in &keys {
        w.bytes(&b58_fixed::<32>(key)?);
    }

    w.u32(v1.listing.len())?;
    let mut ok = Vec::new();
    for entry in &v1.listing {
        w.bytes(&b58_fixed::<64>(&entry.signature)?);
        w.u64(entry.slot.parse().map_err(|error| anyhow!("listing slot: {error}"))?);
        w.bytes(&[u8::from(entry.ok)]);
        if entry.ok {
            ok.push(entry);
        }
    }

    if v1.transactions.len() != ok.len() {
        return Err(anyhow!("the listing has {} successful transactions, the snapshot holds {}", ok.len(), v1.transactions.len()));
    }
    w.u32(v1.transactions.len())?;
    for (tx, entry) in v1.transactions.iter().zip(&ok) {
        if tx.version != 2 || !tx.err.is_null() || tx.signature != entry.signature || tx.slot != entry.slot {
            return Err(anyhow!("a transaction is not its listing entry's successful version 2 record"));
        }
        w.u16(tx.account_keys.len())?;
        for key in &tx.account_keys {
            w.u32(index[key.as_str()])?;
        }
        w.u16(tx.instructions.len())?;
        for ix in &tx.instructions {
            w.ix(ix)?;
        }
        w.u16(tx.inner_instructions.len())?;
        for group in &tx.inner_instructions {
            w.u16(group.index as usize)?;
            w.u16(group.instructions.len())?;
            for ix in &group.instructions {
                w.ix(ix)?;
            }
        }
    }

    let compact = compact_checkpoint(&request.checkpoint)?;
    w.u32(compact.len())?;
    w.bytes(&compact);
    Ok(EncodeResponse { bytes: serde_bytes::ByteBuf::from(w.0) })
}

struct Reader<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn take(&mut self, len: usize) -> Result<&'a [u8]> {
        let end = self.pos.checked_add(len).filter(|&end| end <= self.bytes.len()).ok_or_else(|| anyhow!("the snapshot is cut short"))?;
        let out = &self.bytes[self.pos..end];
        self.pos = end;
        Ok(out)
    }
    fn u8(&mut self) -> Result<u8> {
        Ok(self.take(1)?[0])
    }
    fn u16(&mut self) -> Result<usize> {
        Ok(u16::from_le_bytes(self.take(2)?.try_into().expect("2 bytes")) as usize)
    }
    fn u32(&mut self) -> Result<usize> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().expect("4 bytes")) as usize)
    }
    fn u64(&mut self) -> Result<u64> {
        Ok(u64::from_le_bytes(self.take(8)?.try_into().expect("8 bytes")))
    }
    fn array<const N: usize>(&mut self) -> Result<[u8; N]> {
        Ok(self.take(N)?.try_into().expect("N bytes"))
    }
}

/// One instruction as `canonicalRecord` writes it (`{"programIdIndex":…,"accounts":[…],"data":"…","stackHeight":…}`), and as the event parser takes it.
fn write_ix(r: &mut Reader, keys: &[Pubkey], out: &mut String) -> Result<ParsedInstruction> {
    let program = r.u16()?;
    let program_id = *keys.get(program).ok_or_else(|| anyhow!("a program index is past the transaction's keys"))?;
    write!(out, "{{\"programIdIndex\":{program},\"accounts\":[").expect("string");
    let count = r.u16()?;
    let mut accounts = Vec::with_capacity(count);
    for position in 0..count {
        let account = r.u16()?;
        accounts.push(*keys.get(account).ok_or_else(|| anyhow!("an account index is past the transaction's keys"))?);
        if position > 0 {
            out.push(',');
        }
        write!(out, "{account}").expect("string");
    }
    let stack_height = r.u32()?;
    let len = r.u32()?;
    let data = r.take(len)?;
    write!(out, "],\"data\":\"{}\",\"stackHeight\":{stack_height}}}", base58::encode(data)).expect("string");
    Ok(ParsedInstruction::new(program_id, accounts, data.to_vec(), u32::try_from(stack_height).expect("read as u32")))
}

pub fn decode(request: DecodeRequest) -> Result<DecodeResponse> {
    let mut r = Reader { bytes: &request.bytes, pos: 0 };
    if r.take(8)? != MAGIC {
        return Err(anyhow!("not a web snapshot"));
    }
    let tree: [u8; 32] = r.array()?;
    let pool_program: [u8; 32] = r.array()?;

    let key_count = r.u32()?;
    let key_bytes = (0..key_count).map(|_| r.array::<32>()).collect::<Result<Vec<_>>>()?;
    let keys: Vec<String> = key_bytes.iter().map(|key| base58::encode(key)).collect();
    let pubkeys: Vec<Pubkey> = key_bytes.iter().map(|key| Pubkey::new_from_array(*key)).collect();

    let listed = r.u32()?;
    let mut listing = Vec::with_capacity(listed);
    for _ in 0..listed {
        let signature = base58::encode(r.take(64)?);
        let slot = r.u64()?.to_string();
        let ok = match r.u8()? {
            0 => false,
            1 => true,
            _ => return Err(anyhow!("a listing entry's status is not 0 or 1")),
        };
        listing.push(ListingEntry { signature, ok, slot });
    }

    let count = r.u32()?;
    let ok: Vec<&ListingEntry> = listing.iter().filter(|entry| entry.ok).collect();
    if count != ok.len() {
        return Err(anyhow!("the listing has {} successful transactions, the snapshot holds {count}", ok.len()));
    }
    let mut records = String::with_capacity(request.bytes.len() * 2);
    let mut transactions: Vec<(u64, Vec<InstructionGroup>)> = Vec::with_capacity(count);
    for entry in ok {
        let tx_keys = (0..r.u16()?).map(|_| r.u32()).collect::<Result<Vec<_>>>()?;
        if tx_keys.iter().any(|&key| key >= keys.len()) {
            return Err(anyhow!("a key index is past the key table"));
        }
        let resolved: Vec<Pubkey> = tx_keys.iter().map(|&key| pubkeys[key]).collect();
        write!(records, "{{\"version\":2,\"signature\":\"{}\",\"slot\":\"{}\",\"err\":null,\"accountKeys\":[", entry.signature, entry.slot).expect("string");
        for (position, &key) in tx_keys.iter().enumerate() {
            if position > 0 {
                records.push(',');
            }
            write!(records, "\"{}\"", keys[key]).expect("string");
        }
        records.push_str("],\"instructions\":[");
        let mut outer = Vec::new();
        for position in 0..r.u16()? {
            if position > 0 {
                records.push(',');
            }
            outer.push(write_ix(&mut r, &resolved, &mut records)?);
        }
        records.push_str("],\"innerInstructions\":[");
        let mut inner: Vec<(usize, Vec<ParsedInstruction>)> = Vec::new();
        for position in 0..r.u16()? {
            if position > 0 {
                records.push(',');
            }
            let index = r.u16()?;
            write!(records, "{{\"index\":{index},\"instructions\":[").expect("string");
            let mut group = Vec::new();
            for at in 0..r.u16()? {
                if at > 0 {
                    records.push(',');
                }
                group.push(write_ix(&mut r, &resolved, &mut records)?);
            }
            inner.push((index, group));
            records.push_str("]}");
        }
        records.push_str("]}\n");
        transactions.push((
            entry.slot.parse().expect("written from a u64"),
            outer
                .into_iter()
                .enumerate()
                .map(|(index, outer)| InstructionGroup { outer, inner: inner.iter().find(|(at, _)| *at == index).map(|(_, group)| group.clone()).unwrap_or_default() })
                .collect(),
        ));
    }

    let compact_len = r.u32()?;
    let compact = r.take(compact_len)?;
    if r.pos != request.bytes.len() {
        return Err(anyhow!("trailing bytes after the snapshot"));
    }
    let pool = Pubkey::new_from_array(pool_program);
    let (leaves, queue) = tree_contents(pool, tree, &transactions)?;
    let checkpoint = expand_checkpoint(compact, tree, &leaves, queue)?;
    let events = transactions.par_iter().map(|(_, groups)| shielded_events_one(pool, groups)).collect();
    Ok(DecodeResponse { tree, pool_program, listing, records: serde_bytes::ByteBuf::from(records.into_bytes()), events, checkpoint: serde_bytes::ByteBuf::from(checkpoint) })
}
