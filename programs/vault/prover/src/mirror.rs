//! A local mirror of the pool tree account's two trees, rebuilt from the
//! transactions that wrote to it with the pool's own code: `spr-event-parser`
//! finds and rebuilds each event, `spr-tree` appends outputs and keeps the
//! state tree's root history exactly as the program does, and
//! `spr-merkle-tree`'s reference trees give the inclusion paths and the
//! indexed nullifier tree. The result is compared with the tree account read
//! through `spr-tree`'s own loader.
//!
//! With `want_checkpoint`, a replay without problems returns a binary
//! checkpoint of both trees, their root histories and the nullifier queue; a
//! later call with `checkpoint` applies only the transactions after it.

use anyhow::{anyhow, Result};
use borsh::BorshDeserialize;
use num_bigint::BigUint;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use solana_pubkey::Pubkey;
use spr_event::{tag, EventKind, NullifierTreeUpdateEvent};
use spr_event_parser::{
    event_kind_from_indexed, event_parent, general_event_from_indexed, indexed_events_from_instruction_groups,
    InstructionGroup, ParsedInstruction,
};
use spr_hasher::{Hasher, Poseidon};
use spr_merkle_tree::{indexed::IndexedMerkleTree, MerkleTree};
use spr_tree::{nullifier_tree::constants::NULLIFIER_TREE_INIT_ROOT_40, TreeAccount, UTXO_TREE_HEIGHT};

/// Height of the indexed nullifier tree (`spr-tree`'s default, the only one the pool creates).
pub const NULLIFIER_TREE_HEIGHT: usize = 40;
/// The BN254 scalar field modulus minus one: the indexed tree's sentinel next value.
const SENTINEL: &str = "21888242871839275222246405745257275088548364400416034343698204186575808495616";

const CHECKPOINT_MAGIC: &[u8; 8] = b"MIRRCHKP";
const CHECKPOINT_VERSION: u32 = 1;

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Ix {
    #[serde(with = "serde_bytes")]
    pub program_id: [u8; 32],
    pub accounts: Vec<serde_bytes::ByteBuf>,
    #[serde(with = "serde_bytes")]
    pub data: Vec<u8>,
    pub stack_height: u32,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Group {
    pub outer: Ix,
    pub inner: Vec<Ix>,
}

/// One successful transaction that wrote to the tree, with its instructions
/// resolved to addresses.
#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Tx {
    pub slot: u64,
    pub groups: Vec<Group>,
}

/// JSON transaction record (`RawTransactionRecord` in b2-core), decoded in
/// parallel in Rust when `raw_transactions` is given instead of `transactions`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawJsonIx {
    program_id_index: usize,
    accounts: Vec<usize>,
    data: String,
    stack_height: u32,
}

#[derive(Deserialize)]
struct RawJsonInnerGroup {
    index: usize,
    instructions: Vec<RawJsonIx>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawJsonRecord {
    slot: String,
    account_keys: Vec<String>,
    instructions: Vec<RawJsonIx>,
    inner_instructions: Vec<RawJsonInnerGroup>,
}

fn decode_pubkey_b58(text: &str) -> Result<Pubkey> {
    let mut out = [0u8; 32];
    let len = bs58::decode(text).onto(&mut out).map_err(|error| anyhow!("base58 address: {error}"))?;
    if len != 32 {
        return Err(anyhow!("address decoded to {len} bytes"));
    }
    Ok(Pubkey::new_from_array(out))
}

fn decode_raw_record(line: &[u8]) -> Result<(u64, Vec<InstructionGroup>)> {
    let rec: RawJsonRecord = serde_json::from_slice(line).map_err(|error| anyhow!("raw tx json: {error}"))?;
    let slot: u64 = rec.slot.parse().map_err(|error| anyhow!("slot: {error}"))?;
    let keys: Vec<Pubkey> = rec.account_keys.iter().map(|key| decode_pubkey_b58(key)).collect::<Result<_>>()?;
    let to_ix = |entry: &RawJsonIx| -> Result<ParsedInstruction> {
        let program = *keys.get(entry.program_id_index).ok_or_else(|| anyhow!("programIdIndex out of bounds"))?;
        let accounts = entry
            .accounts
            .iter()
            .map(|&idx| keys.get(idx).copied().ok_or_else(|| anyhow!("account index out of bounds")))
            .collect::<Result<_>>()?;
        let data = crate::base58::decode(&entry.data).map_err(|error| anyhow!("ix data base58: {error}"))?;
        Ok(ParsedInstruction::new(program, accounts, data, entry.stack_height))
    };
    let mut groups = Vec::with_capacity(rec.instructions.len());
    for (index, outer) in rec.instructions.iter().enumerate() {
        let inner = rec
            .inner_instructions
            .iter()
            .find(|group| group.index == index)
            .map(|group| group.instructions.iter().map(to_ix).collect::<Result<Vec<_>>>())
            .transpose()?
            .unwrap_or_default();
        groups.push(InstructionGroup { outer: to_ix(outer)?, inner });
    }
    Ok((slot, groups))
}

fn decode_tx_groups(tx: &Tx) -> Result<(u64, Vec<InstructionGroup>)> {
    let groups = tx
        .groups
        .iter()
        .map(|group| {
            Ok(InstructionGroup {
                outer: parsed(&group.outer)?,
                inner: group.inner.iter().map(parsed).collect::<Result<_>>()?,
            })
        })
        .collect::<Result<_>>()?;
    Ok((tx.slot, groups))
}

fn resolve_inputs(txs: &[Tx], raw: Option<&serde_bytes::ByteBuf>) -> Result<Vec<(u64, Vec<InstructionGroup>)>> {
    if let Some(bytes) = raw {
        let lines: Vec<&[u8]> = bytes.split(|&b| b == b'\n').filter(|line| !line.is_empty()).collect();
        if !txs.is_empty() && !lines.is_empty() {
            return Err(anyhow!("pass transactions or rawTransactions, not both"));
        }
        return lines.par_iter().map(|line| decode_raw_record(line)).collect();
    }
    txs.par_iter().map(decode_tx_groups).collect()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MirrorRequest {
    #[serde(with = "serde_bytes")]
    pub tree_account: Vec<u8>,
    #[serde(with = "serde_bytes")]
    pub tree: [u8; 32],
    #[serde(with = "serde_bytes")]
    pub pool_program: [u8; 32],
    #[serde(default)]
    pub transactions: Vec<Tx>,
    /// Optional newline-delimited JSON `RawTransactionRecord`s (decoded in parallel in Rust).
    #[serde(default)]
    pub raw_transactions: Option<serde_bytes::ByteBuf>,
    /// Output commitments to prove included.
    #[serde(default)]
    pub leaves: Vec<serde_bytes::ByteBuf>,
    /// Values to prove absent from the nullifier tree.
    #[serde(default)]
    pub values: Vec<serde_bytes::ByteBuf>,
    /// Also return every replayed leaf and queued value (for a snapshot).
    #[serde(default)]
    pub trees: bool,
    /// The replayed state after earlier transactions (`MirrorResponse::checkpoint`):
    /// `transactions` / `raw_transactions` are then only the ones after those.
    #[serde(default)]
    pub checkpoint: Option<serde_bytes::ByteBuf>,
    /// Return the replayed state after these transactions.
    #[serde(default)]
    pub want_checkpoint: bool,
    /// Also return the parsed general events of the passed transactions.
    #[serde(default)]
    pub want_events: bool,
}

/// The replayed trees' contents: every leaf in leaf order, every queued
/// nullifier in queue order (the first `nullifier.mirror_next_index - 1` of
/// them applied by batch updates).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeContents {
    pub leaves: Vec<serde_bytes::ByteBuf>,
    pub queue: Vec<serde_bytes::ByteBuf>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UtxoState {
    #[serde(with = "serde_bytes")]
    pub mirror_root: [u8; 32],
    #[serde(with = "serde_bytes")]
    pub chain_root: [u8; 32],
    pub mirror_next_index: u64,
    pub chain_next_index: u64,
    /// The chain's newest history position and the slot that wrote it.
    pub root_index: u16,
    pub root_slot: u64,
    pub history_equal: bool,
    /// Where the mirror's root sits in the chain's history, if anywhere: a
    /// replay of a prefix can match an older entry.
    pub mirror_root_in_history: Option<u16>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct NullifierState {
    #[serde(with = "serde_bytes")]
    pub mirror_root: [u8; 32],
    #[serde(with = "serde_bytes")]
    pub chain_root: [u8; 32],
    pub mirror_next_index: u64,
    pub chain_next_index: u64,
    pub mirror_sequence: u64,
    pub chain_sequence: u64,
    /// Values queued (by transactions) but not yet applied by a batch update.
    pub queued: u64,
    pub chain_queue_next_index: u64,
    pub root_index: u32,
    pub history_equal: bool,
    pub batch_updates: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Inclusion {
    #[serde(with = "serde_bytes")]
    pub leaf: [u8; 32],
    pub leaf_index: u64,
    pub path: Vec<serde_bytes::ByteBuf>,
    #[serde(with = "serde_bytes")]
    pub root: [u8; 32],
    pub root_index: u16,
    pub root_seq: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NonInclusion {
    #[serde(with = "serde_bytes")]
    pub value: [u8; 32],
    /// In the indexed tree, or queued by a transaction: either way spent.
    pub spent: bool,
    pub in_tree: bool,
    pub queued: bool,
    #[serde(with = "serde_bytes")]
    pub low_element: [u8; 32],
    pub low_element_index: u64,
    #[serde(with = "serde_bytes")]
    pub high_element: [u8; 32],
    pub high_element_index: u64,
    pub path: Vec<serde_bytes::ByteBuf>,
    #[serde(with = "serde_bytes")]
    pub root: [u8; 32],
    pub root_index: u32,
    pub root_seq: u64,
}

#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Counts {
    pub transactions: u64,
    pub output_events: u64,
    pub outputs: u64,
    pub nullifiers: u64,
    pub batch_updates: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MirrorResponse {
    /// `match`: both trees equal the account; `behind`: the transactions end
    /// before the account's state; `mismatch`: they disagree.
    pub status: &'static str,
    pub detail: String,
    pub utxo: UtxoState,
    pub nullifier: NullifierState,
    pub inclusion: Vec<Option<Inclusion>>,
    pub non_inclusion: Vec<NonInclusion>,
    pub counts: Counts,
    pub trees: Option<TreeContents>,
    /// With `want_checkpoint` and all passed events cleanly applied: the binary
    /// replayed state to continue from with only later transactions.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checkpoint: Option<serde_bytes::ByteBuf>,
    /// With `want_events`: the general events of the passed transactions.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub events: Option<Vec<TransactionEvents>>,
}

struct BinaryWriter {
    buf: Vec<u8>,
}

impl BinaryWriter {
    fn with_capacity(cap: usize) -> Self {
        Self { buf: Vec::with_capacity(cap) }
    }
    fn u32(&mut self, v: u32) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }
    fn u64(&mut self, v: u64) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }
    fn bytes(&mut self, slice: &[u8]) {
        self.buf.extend_from_slice(slice);
    }
    fn nodes(&mut self, slice: &[[u8; 32]]) {
        self.u32(slice.len() as u32);
        for item in slice {
            self.buf.extend_from_slice(item);
        }
    }
    fn tree<H: Hasher>(&mut self, tree: &MerkleTree<H>) {
        self.u32(tree.height as u32);
        self.u64(tree.rightmost_index as u64);
        self.u64(tree.sequence_number as u64);
        self.bytes(&tree.root());
        for layer in &tree.layers {
            self.nodes(layer);
        }
    }
}

struct BinaryReader<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> BinaryReader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, pos: 0 }
    }
    fn take(&mut self, len: usize) -> Result<&'a [u8]> {
        if self.pos + len > self.bytes.len() {
            return Err(anyhow!("truncated checkpoint"));
        }
        let out = &self.bytes[self.pos..self.pos + len];
        self.pos += len;
        Ok(out)
    }
    fn u32(&mut self) -> Result<u32> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().expect("4 bytes")))
    }
    fn u64(&mut self) -> Result<u64> {
        Ok(u64::from_le_bytes(self.take(8)?.try_into().expect("8 bytes")))
    }
    fn array32(&mut self) -> Result<[u8; 32]> {
        Ok(self.take(32)?.try_into().expect("32 bytes"))
    }
    fn nodes(&mut self) -> Result<Vec<[u8; 32]>> {
        let count = self.u32()? as usize;
        let raw = self.take(count.checked_mul(32).ok_or_else(|| anyhow!("checkpoint overflow"))?)?;
        Ok(raw.chunks_exact(32).map(|c| c.try_into().expect("32 bytes")).collect())
    }
    fn tree<H: Hasher>(&mut self, expected_height: usize) -> Result<MerkleTree<H>> {
        let height = self.u32()? as usize;
        if height != expected_height {
            return Err(anyhow!("checkpoint tree height {height} != {expected_height}"));
        }
        let rightmost_index = self.u64()? as usize;
        let sequence_number = self.u64()? as usize;
        let root = self.array32()?;
        let mut tree = MerkleTree::<H>::new(height, 0);
        for level in 0..height {
            tree.layers[level] = self.nodes()?;
        }
        tree.rightmost_index = rightmost_index;
        tree.sequence_number = sequence_number;
        tree.roots = vec![root];
        Ok(tree)
    }
}

struct LoadedCheckpoint {
    replica_bytes: Vec<u8>,
    reference: MerkleTree<Poseidon>,
    nullifier_merkle: MerkleTree<Poseidon>,
    queue: Vec<[u8; 32]>,
    counts: Counts,
    applied_updates: u64,
}

fn encode_checkpoint(
    replica_bytes: &[u8],
    reference: &MerkleTree<Poseidon>,
    nullifier_merkle: &MerkleTree<Poseidon>,
    queue: &[[u8; 32]],
    counts: &Counts,
    applied_updates: u64,
) -> serde_bytes::ByteBuf {
    let mut w = BinaryWriter::with_capacity(replica_bytes.len() + (reference.rightmost_index + nullifier_merkle.rightmost_index) * 64 + queue.len() * 32 + 512);
    w.bytes(CHECKPOINT_MAGIC);
    w.u32(CHECKPOINT_VERSION);
    w.bytes(replica_bytes);
    w.u64(counts.transactions);
    w.u64(counts.output_events);
    w.u64(counts.outputs);
    w.u64(counts.nullifiers);
    w.u64(counts.batch_updates);
    w.u64(applied_updates);
    w.tree(reference);
    w.tree(nullifier_merkle);
    w.nodes(queue);
    serde_bytes::ByteBuf::from(w.buf)
}

fn decode_checkpoint(bytes: &[u8]) -> Result<LoadedCheckpoint> {
    let mut r = BinaryReader::new(bytes);
    if r.take(8)? != CHECKPOINT_MAGIC {
        return Err(anyhow!("bad checkpoint magic"));
    }
    if r.u32()? != CHECKPOINT_VERSION {
        return Err(anyhow!("unsupported checkpoint version"));
    }
    let replica_bytes = r.take(TreeAccount::account_size())?.to_vec();
    let counts = Counts {
        transactions: r.u64()?,
        output_events: r.u64()?,
        outputs: r.u64()?,
        nullifiers: r.u64()?,
        batch_updates: r.u64()?,
    };
    let applied_updates = r.u64()?;
    let reference = r.tree::<Poseidon>(UTXO_TREE_HEIGHT)?;
    let nullifier_merkle = r.tree::<Poseidon>(NULLIFIER_TREE_HEIGHT)?;
    let queue = r.nodes()?;
    if r.pos != bytes.len() {
        return Err(anyhow!("trailing bytes in checkpoint"));
    }
    Ok(LoadedCheckpoint { replica_bytes, reference, nullifier_merkle, queue, counts, applied_updates })
}

const COMPACT_CHECKPOINT_MAGIC: &[u8; 8] = b"MIRRCMPT";

/// What a checkpoint holds of the trees: every leaf, every queued value and both roots.
pub(crate) struct CheckpointTrees {
    pub leaves: Vec<[u8; 32]>,
    pub queue: Vec<[u8; 32]>,
    pub utxo_root: [u8; 32],
    pub nullifier_root: [u8; 32],
}

pub(crate) fn checkpoint_trees(bytes: &[u8]) -> Result<CheckpointTrees> {
    let cp = decode_checkpoint(bytes)?;
    Ok(CheckpointTrees { utxo_root: cp.reference.root(), nullifier_root: cp.nullifier_merkle.root(), leaves: cp.reference.layers[0].clone(), queue: cp.queue })
}

/// A checkpoint without its trees: the replica, the counts and both roots.
/// `expand_checkpoint` rebuilds the trees from the leaves and the queue of the
/// transactions it was replayed from (`tree_contents`).
pub(crate) fn compact_checkpoint(bytes: &[u8]) -> Result<Vec<u8>> {
    let cp = decode_checkpoint(bytes)?;
    let mut w = BinaryWriter::with_capacity(cp.replica_bytes.len() + 256);
    w.bytes(COMPACT_CHECKPOINT_MAGIC);
    w.u32(CHECKPOINT_VERSION);
    w.bytes(&cp.replica_bytes);
    for count in [cp.counts.transactions, cp.counts.output_events, cp.counts.outputs, cp.counts.nullifiers, cp.counts.batch_updates, cp.applied_updates] {
        w.u64(count);
    }
    for tree in [&cp.reference, &cp.nullifier_merkle] {
        w.u64(tree.rightmost_index as u64);
        w.u64(tree.sequence_number as u64);
        w.bytes(&tree.root());
    }
    w.u64(cp.reference.layers[0].len() as u64);
    w.u64(cp.queue.len() as u64);
    Ok(w.buf)
}

/// Every leaf and every queued nullifier the transactions append, in tree and queue order.
pub(crate) fn tree_contents(pool: Pubkey, tree: [u8; 32], resolved: &[(u64, Vec<InstructionGroup>)]) -> Result<(Vec<[u8; 32]>, Vec<[u8; 32]>)> {
    let mut events = collect_resolved(pool, tree, resolved);
    if let Some(entry) = events.undecodable.first() {
        return Err(anyhow!("undecodable event: {entry}"));
    }
    events.outputs.sort_by_key(|event| event.first_leaf);
    let mut leaves: Vec<[u8; 32]> = Vec::with_capacity(events.outputs.iter().map(|event| event.hashes.len()).sum());
    for event in &events.outputs {
        if event.first_leaf != leaves.len() as u64 {
            return Err(anyhow!("output leaves jump from {} to {}", leaves.len(), event.first_leaf));
        }
        leaves.extend_from_slice(&event.hashes);
    }
    events.nullifiers.sort_by_key(|entry| entry.0);
    events.nullifiers.dedup();
    let mut queue = Vec::with_capacity(events.nullifiers.len());
    for (seq, value) in &events.nullifiers {
        if *seq != queue.len() as u64 + 1 {
            return Err(anyhow!("nullifier queue jumps from {} to {seq}", queue.len() + 1));
        }
        queue.push(*value);
    }
    Ok((leaves, queue))
}

/// The full checkpoint of `compact_checkpoint`'s output, with the state tree
/// built from `leaves` and the nullifier tree from the applied part of
/// `queue`, each refused unless it gives the recorded root.
pub(crate) fn expand_checkpoint(bytes: &[u8], tree: [u8; 32], leaves: &[[u8; 32]], queue: Vec<[u8; 32]>) -> Result<Vec<u8>> {
    let mut r = BinaryReader::new(bytes);
    if r.take(8)? != COMPACT_CHECKPOINT_MAGIC {
        return Err(anyhow!("bad compact checkpoint magic"));
    }
    if r.u32()? != CHECKPOINT_VERSION {
        return Err(anyhow!("unsupported checkpoint version"));
    }
    let replica_bytes = r.take(TreeAccount::account_size())?.to_vec();
    let counts = Counts { transactions: r.u64()?, output_events: r.u64()?, outputs: r.u64()?, nullifiers: r.u64()?, batch_updates: r.u64()? };
    let applied_updates = r.u64()?;
    let mut headers = [(0usize, 0usize, [0u8; 32]); 2];
    for header in &mut headers {
        *header = (r.u64()? as usize, r.u64()? as usize, r.array32()?);
    }
    let (leaf_count, queue_count) = (r.u64()?, r.u64()?);
    if r.pos != bytes.len() {
        return Err(anyhow!("trailing bytes in compact checkpoint"));
    }
    if leaf_count != leaves.len() as u64 || queue_count != queue.len() as u64 {
        return Err(anyhow!("the transactions give {} leaves and {} queued nullifiers, the checkpoint {leaf_count} and {queue_count}", leaves.len(), queue.len()));
    }

    let mut reference = build_merkle_tree(leaves, UTXO_TREE_HEIGHT)?;
    if reference.root() != headers[0].2 {
        return Err(anyhow!("the checkpoint's state tree leaves do not give its root"));
    }
    (reference.rightmost_index, reference.sequence_number) = (headers[0].0, headers[0].1);

    let mut account = replica_bytes.clone();
    let next_index = TreeAccount::from_bytes(&mut account, tree).map_err(|error| anyhow!("checkpoint replica: {error:?}"))?.nullifier_tree().next_index;
    let applied = usize::try_from(next_index.checked_sub(1).ok_or_else(|| anyhow!("checkpoint nullifier next index is 0"))?)?;
    if applied > queue.len() {
        return Err(anyhow!("checkpoint next_index exceeds queue"));
    }
    let mut imt = empty_nullifier_tree()?;
    apply_nullifier_batch(&mut imt, &queue[..applied])?;
    let mut nullifier_merkle = imt.merkle_tree;
    if nullifier_merkle.root() != headers[1].2 {
        return Err(anyhow!("the checkpoint's applied nullifiers do not give its nullifier root"));
    }
    (nullifier_merkle.rightmost_index, nullifier_merkle.sequence_number) = (headers[1].0, headers[1].1);
    Ok(encode_checkpoint(&replica_bytes, &reference, &nullifier_merkle, &queue, &counts, applied_updates).into_vec())
}

/// Nodes at `level` of a tree whose leaf layer holds `n` (> 0) entries:
/// `((n - 1) >> level) + 1`. The nullifier tree is 40 levels deep; a shift
/// past `usize`'s width (32 bits in WebAssembly) means 0, not a panic.
pub(crate) fn level_len(n: usize, level: usize) -> usize {
    (n - 1).checked_shr(u32::try_from(level).unwrap_or(u32::MAX)).unwrap_or(0) + 1
}

/// Builds a reference `MerkleTree<Poseidon>` of `height` from `leaves` bottom-up
/// in parallel across cores, producing the exact same `layers` and `root()` as
/// `leaves.len()` sequential `MerkleTree::append` calls (`O(n)` hashes instead
/// of `O(n * height)`).
pub(crate) fn build_merkle_tree(leaves: &[[u8; 32]], height: usize) -> Result<MerkleTree<Poseidon>> {
    let mut tree = MerkleTree::<Poseidon>::new(height, 0);
    let n = leaves.len();
    if n == 0 {
        return Ok(tree);
    }
    let zeros = Poseidon::zero_bytes();
    tree.layers[0] = leaves.to_vec();
    for level in 1..height {
        let len = level_len(n, level);
        let prev = &tree.layers[level - 1];
        let zero = zeros[level - 1];
        tree.layers[level] = (0..len)
            .into_par_iter()
            .map(|i| {
                let left = prev[2 * i];
                let right = prev.get(2 * i + 1).copied().unwrap_or(zero);
                Poseidon::hashv(&[&left, &right]).map_err(|error| anyhow!("poseidon: {error:?}"))
            })
            .collect::<Result<Vec<_>>>()?;
    }
    let top = &tree.layers[height - 1];
    let left = top.first().copied().unwrap_or(zeros[height - 1]);
    let right = top.get(1).copied().unwrap_or(zeros[height - 1]);
    let root = Poseidon::hashv(&[&left, &right]).map_err(|error| anyhow!("poseidon: {error:?}"))?;
    tree.rightmost_index = n;
    tree.sequence_number = n;
    tree.roots = vec![root];
    Ok(tree)
}

/// Appends a slice of leaves to an existing `MerkleTree<Poseidon>`, updating
/// only the dirty nodes at each level in parallel when `new_leaves` is large.
pub(crate) fn append_merkle_leaves(tree: &mut MerkleTree<Poseidon>, new_leaves: &[[u8; 32]]) -> Result<()> {
    if new_leaves.is_empty() {
        return Ok(());
    }
    if new_leaves.len() <= 8 {
        for leaf in new_leaves {
            tree.append(leaf).map_err(|error| anyhow!("reference append: {error:?}"))?;
        }
        return Ok(());
    }
    let height = tree.height;
    let start = tree.layers[0].len();
    tree.layers[0].extend_from_slice(new_leaves);
    let n = tree.layers[0].len();
    let zeros = Poseidon::zero_bytes();
    let (mut lo, mut hi) = (start, n - 1);
    for level in 1..height {
        lo >>= 1;
        hi >>= 1;
        let needed = level_len(n, level);
        let prev_hashes: Vec<[u8; 32]> = {
            let prev = &tree.layers[level - 1];
            let zero = zeros[level - 1];
            (lo..=hi)
                .into_par_iter()
                .map(|i| {
                    let left = prev[2 * i];
                    let right = prev.get(2 * i + 1).copied().unwrap_or(zero);
                    Poseidon::hashv(&[&left, &right]).map_err(|error| anyhow!("poseidon: {error:?}"))
                })
                .collect::<Result<_>>()?
        };
        if tree.layers[level].len() < needed {
            tree.layers[level].resize(needed, [0u8; 32]);
        }
        for (offset, hash) in prev_hashes.into_iter().enumerate() {
            tree.layers[level][lo + offset] = hash;
        }
    }
    let top = &tree.layers[height - 1];
    let left = top.first().copied().unwrap_or(zeros[height - 1]);
    let right = top.get(1).copied().unwrap_or(zeros[height - 1]);
    let root = Poseidon::hashv(&[&left, &right]).map_err(|error| anyhow!("poseidon: {error:?}"))?;
    tree.rightmost_index = n;
    tree.sequence_number += new_leaves.len();
    tree.roots = vec![root];
    Ok(())
}

/// Applies one ZKP batch of `values` to `imt`: updates the indexed array
/// sequentially, then hashes only the touched leaves and internal nodes in
/// parallel across cores, producing the exact same tree and root as sequential
/// `imt.append` calls.
pub(crate) fn apply_nullifier_batch(imt: &mut IndexedMerkleTree<Poseidon, usize>, values: &[[u8; 32]]) -> Result<()> {
    if values.is_empty() {
        return Ok(());
    }
    let mut dirty = Vec::with_capacity(values.len() * 2);
    for value in values {
        let bundle = imt.indexed_array.append(&BigUint::from_bytes_be(value)).map_err(|error| anyhow!("nullifier append: {error:?}"))?;
        dirty.push(bundle.new_low_element.index());
        dirty.push(bundle.new_element.index());
    }
    dirty.sort_unstable();
    dirty.dedup();

    let new_len = imt.indexed_array.elements.len();
    let leaf_hashes: Vec<[u8; 32]> = dirty
        .par_iter()
        .map(|&idx| {
            let el = &imt.indexed_array.elements[idx];
            let next_val = if el.next_index() == 0 {
                &imt.indexed_array.highest_value
            } else {
                &imt.indexed_array.elements[el.next_index()].value
            };
            el.hash::<Poseidon>(next_val).map_err(|error| anyhow!("nullifier leaf hash: {error:?}"))
        })
        .collect::<Result<_>>()?;

    let tree = &mut imt.merkle_tree;
    let height = tree.height;
    if tree.layers[0].len() < new_len {
        tree.layers[0].resize(new_len, [0u8; 32]);
    }
    for (&idx, hash) in dirty.iter().zip(leaf_hashes) {
        tree.layers[0][idx] = hash;
    }

    let zeros = Poseidon::zero_bytes();
    for level in 1..height {
        for idx in &mut dirty {
            *idx >>= 1;
        }
        dirty.dedup();
        let needed = level_len(new_len, level);
        let hashes: Vec<[u8; 32]> = {
            let prev = &tree.layers[level - 1];
            let zero = zeros[level - 1];
            dirty
                .par_iter()
                .map(|&i| {
                    let left = prev[2 * i];
                    let right = prev.get(2 * i + 1).copied().unwrap_or(zero);
                    Poseidon::hashv(&[&left, &right]).map_err(|error| anyhow!("poseidon: {error:?}"))
                })
                .collect::<Result<_>>()?
        };
        if tree.layers[level].len() < needed {
            tree.layers[level].resize(needed, [0u8; 32]);
        }
        for (&i, hash) in dirty.iter().zip(hashes) {
            tree.layers[level][i] = hash;
        }
    }
    let top = &tree.layers[height - 1];
    let left = top.first().copied().unwrap_or(zeros[height - 1]);
    let right = top.get(1).copied().unwrap_or(zeros[height - 1]);
    let root = Poseidon::hashv(&[&left, &right]).map_err(|error| anyhow!("poseidon: {error:?}"))?;
    tree.rightmost_index = new_len;
    tree.sequence_number += values.len() * 2;
    tree.roots = vec![root];
    Ok(())
}

/// Rebuilds an `IndexedMerkleTree` whose `merkle_tree` is already restored from
/// a checkpoint by populating `indexed_array` from the applied queue slice
/// (`0` Poseidon hashes).
fn restore_indexed_tree(merkle_tree: MerkleTree<Poseidon>, applied_queue: &[[u8; 32]]) -> Result<IndexedMerkleTree<Poseidon, usize>> {
    let mut imt = empty_nullifier_tree()?;
    for value in applied_queue {
        imt.indexed_array.append(&BigUint::from_bytes_be(value)).map_err(|error| anyhow!("restore nullifier array: {error:?}"))?;
    }
    imt.merkle_tree = merkle_tree;
    Ok(imt)
}

#[derive(Clone)]
struct OutputEvent {
    first_leaf: u64,
    hashes: Vec<[u8; 32]>,
    slot: u64,
}

#[derive(Default)]
struct Events {
    outputs: Vec<OutputEvent>,
    nullifiers: Vec<(u64, [u8; 32])>,
    updates: Vec<NullifierTreeUpdateEvent>,
    undecodable: Vec<String>,
}

fn pubkey(bytes: &[u8]) -> Result<Pubkey> {
    Ok(Pubkey::new_from_array(bytes.try_into().map_err(|_| anyhow!("an address is 32 bytes"))?))
}

fn parsed(ix: &Ix) -> Result<ParsedInstruction> {
    Ok(ParsedInstruction::new(
        pubkey(&ix.program_id)?,
        ix.accounts.iter().map(|account| pubkey(account)).collect::<Result<_>>()?,
        ix.data.clone(),
        ix.stack_height,
    ))
}

fn collect_one(pool: Pubkey, tree: [u8; 32], slot: u64, groups: &[InstructionGroup]) -> Events {
    let mut events = Events::default();
    for event in indexed_events_from_instruction_groups(pool, groups) {
        match event_kind_from_indexed(&event) {
            Some(EventKind::Deposit | EventKind::Transact | EventKind::Merge) => match general_event_from_indexed(&event) {
                Ok(general) => {
                    if general.output_tree == tree && !general.outputs.is_empty() {
                        events.outputs.push(OutputEvent {
                            first_leaf: general.first_output_leaf_index,
                            hashes: general.outputs.iter().map(|output| output.utxo_hash).collect(),
                            slot,
                        });
                    }
                    for input in &general.inputs {
                        if input.tree == tree {
                            events.nullifiers.push((input.input_queue_seq, input.nullifier));
                        }
                    }
                }
                Err(error) => events.undecodable.push(format!("slot {slot}: {error:?}")),
            },
            _ => {}
        }
    }
    // `indexed_events_from_instruction_groups` keeps general events only; a
    // batch update's event is an `EMIT_EVENT` whose parent is the pool's
    // `BATCH_UPDATE_NULLIFIER_TREE` instruction.
    for group in groups {
        for (index, inner) in group.inner.iter().enumerate() {
            if inner.program_id != pool || inner.data.first() != Some(&tag::EMIT_EVENT) || inner.data.get(1) != Some(&(EventKind::NullifierTreeUpdate as u8)) {
                continue;
            }
            let Some(parent) = event_parent(group, index) else { continue };
            if parent.program_id != pool || parent.data.first() != Some(&tag::BATCH_UPDATE_NULLIFIER_TREE) {
                continue;
            }
            match NullifierTreeUpdateEvent::try_from_slice(&inner.data[2..]) {
                Ok(update) if update.merkle_tree_pubkey == tree => events.updates.push(update),
                Ok(_) => {}
                Err(error) => events.undecodable.push(format!("slot {slot}: nullifier update: {error}")),
            }
        }
    }
    events
}

fn collect_resolved(pool: Pubkey, tree: [u8; 32], resolved: &[(u64, Vec<InstructionGroup>)]) -> Events {
    let per_tx: Vec<Events> = resolved.par_iter().map(|(slot, groups)| collect_one(pool, tree, *slot, groups)).collect();
    let mut out = Events::default();
    for item in per_tx {
        out.outputs.extend(item.outputs);
        out.nullifiers.extend(item.nullifiers);
        out.updates.extend(item.updates);
        out.undecodable.extend(item.undecodable);
    }
    out
}

pub(crate) fn shielded_events_one(pool: Pubkey, groups: &[InstructionGroup]) -> TransactionEvents {
    let mut out = TransactionEvents { events: Vec::new(), undecodable: Vec::new() };
    for event in indexed_events_from_instruction_groups(pool, groups) {
        let kind = match event_kind_from_indexed(&event) {
            Some(EventKind::Deposit) => "deposit",
            Some(EventKind::Transact) => "transact",
            Some(EventKind::Merge) => "merge",
            _ => continue,
        };
        let general = match general_event_from_indexed(&event) {
            Ok(general) => general,
            Err(error) => {
                out.undecodable.push(format!("{kind}: {error:?}"));
                continue;
            }
        };
        out.events.push(ShieldedEvent {
            kind,
            inputs: general.inputs.iter().map(|input| EventInput { tree: input.tree, queue_seq: input.input_queue_seq, nullifier: input.nullifier }).collect(),
            outputs: general
                .outputs
                .iter()
                .enumerate()
                .map(|(position, output)| EventOutput {
                    view_tag: output.view_tag,
                    utxo_hash: output.utxo_hash,
                    data: output.data.clone(),
                    leaf_index: general.first_output_leaf_index + position as u64,
                })
                .collect(),
            messages: general.messages.iter().map(|message| EventMessage { view_tag: message.view_tag, data: message.data.clone() }).collect(),
            tx_viewing_pk: general.tx_viewing_pk,
            salt: general.salt,
            output_tree: general.output_tree,
            spl_transfers: general
                .spl_transfers
                .iter()
                .map(|transfer| EventSplTransfer { is_deposit: transfer.is_deposit, amount: transfer.amount, asset: transfer.asset.map(|asset| serde_bytes::ByteBuf::from(asset.to_vec())) })
                .collect(),
        });
    }
    out
}

/// The tree account as the pool's loader reads it.
struct Chain {
    utxo_next: u64,
    utxo_root: [u8; 32],
    utxo_cursor: u16,
    utxo_len: u16,
    utxo_last_slot: u64,
    utxo_history: Vec<[u8; 32]>,
    n_sequence: u64,
    n_next: u64,
    n_queue_next: u64,
    n_current_index: u64,
    n_roots: Vec<[u8; 32]>,
    zkp_batch_size: u64,
}

fn read_chain(account: &[u8], tree: [u8; 32]) -> Result<Chain> {
    let mut bytes = account.to_vec();
    let mut loaded = TreeAccount::from_bytes(&mut bytes, tree).map_err(|error| anyhow!("tree account: {error:?}"))?;
    let utxo = loaded.utxo_tree();
    let (utxo_next, utxo_root, utxo_cursor, utxo_len, utxo_last_slot, utxo_history) =
        (utxo.next_index(), utxo.root(), utxo.root_history_cursor, utxo.root_history_len, utxo.last_update_slot, utxo.root_history.to_vec());
    let nullifier = loaded.nullifier_tree();
    Ok(Chain {
        utxo_next,
        utxo_root,
        utxo_cursor,
        utxo_len,
        utxo_last_slot,
        utxo_history,
        n_sequence: nullifier.sequence_number,
        n_next: nullifier.next_index,
        n_queue_next: nullifier.queue_next_index,
        n_current_index: nullifier.root_history.current_index,
        n_roots: nullifier.root_history.roots.to_vec(),
        zkp_batch_size: nullifier.zkp_batch_size,
    })
}

fn sentinel() -> BigUint {
    SENTINEL.parse().expect("the sentinel is a decimal integer")
}

/// An empty indexed nullifier tree as the pool initializes it: one leaf `H(0, p-1)`.
pub fn empty_nullifier_tree() -> Result<IndexedMerkleTree<Poseidon, usize>> {
    IndexedMerkleTree::<Poseidon, usize>::new_with_next_value(NULLIFIER_TREE_HEIGHT, 0, sentinel()).map_err(|error| anyhow!("nullifier tree: {error:?}"))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TreeRootsRequest {
    pub leaves: Vec<serde_bytes::ByteBuf>,
    pub values: Vec<serde_bytes::ByteBuf>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeRootsResponse {
    pub utxo_height: u32,
    pub utxo_capacity: u64,
    pub utxo_root: serde_bytes::ByteBuf,
    pub nullifier_height: u32,
    pub nullifier_capacity: u64,
    pub nullifier_root: serde_bytes::ByteBuf,
}

/// The pool's two reference trees as the mirror builds them (state tree of
/// height 32, indexed nullifier tree of height 40), after appending `leaves`
/// and `values`: their capacities and roots.
pub fn tree_roots(request: TreeRootsRequest) -> Result<TreeRootsResponse> {
    let leaves: Vec<[u8; 32]> = request.leaves.iter().map(array).collect::<Result<_>>()?;
    let utxo = build_merkle_tree(&leaves, UTXO_TREE_HEIGHT)?;
    let values: Vec<[u8; 32]> = request.values.iter().map(array).collect::<Result<_>>()?;
    let mut nullifiers = empty_nullifier_tree()?;
    apply_nullifier_batch(&mut nullifiers, &values)?;
    Ok(TreeRootsResponse {
        utxo_height: UTXO_TREE_HEIGHT as u32,
        utxo_capacity: utxo.capacity as u64,
        utxo_root: buf(&utxo.root()),
        nullifier_height: NULLIFIER_TREE_HEIGHT as u32,
        nullifier_capacity: nullifiers.merkle_tree.capacity as u64,
        nullifier_root: buf(&nullifiers.root()),
    })
}

fn buf(bytes: &[u8; 32]) -> serde_bytes::ByteBuf {
    serde_bytes::ByteBuf::from(bytes.to_vec())
}

fn array(bytes: &serde_bytes::ByteBuf) -> Result<[u8; 32]> {
    bytes.as_slice().try_into().map_err(|_| anyhow!("a value is 32 bytes"))
}

pub fn mirror(request: MirrorRequest) -> Result<MirrorResponse> {
    let pool = pubkey(&request.pool_program)?;
    let chain = read_chain(&request.tree_account, request.tree)?;
    let resolved = resolve_inputs(&request.transactions, request.raw_transactions.as_ref())?;
    let parsed_events = request
        .want_events
        .then(|| resolved.par_iter().map(|(_, groups)| shielded_events_one(pool, groups)).collect::<Vec<_>>());
    let mut events = collect_resolved(pool, request.tree, &resolved);

    let loaded = request
        .checkpoint
        .as_ref()
        .map(|bytes| decode_checkpoint(bytes))
        .transpose()?;

    let delta_counts = Counts {
        transactions: resolved.len() as u64,
        output_events: events.outputs.len() as u64,
        outputs: events.outputs.iter().map(|event| event.hashes.len() as u64).sum(),
        nullifiers: events.nullifiers.len() as u64,
        batch_updates: events.updates.len() as u64,
    };
    let mut counts = if let Some(ref cp) = loaded {
        Counts {
            transactions: cp.counts.transactions + delta_counts.transactions,
            output_events: cp.counts.output_events + delta_counts.output_events,
            outputs: cp.counts.outputs + delta_counts.outputs,
            nullifiers: cp.counts.nullifiers + delta_counts.nullifiers,
            batch_updates: cp.counts.batch_updates + delta_counts.batch_updates,
        }
    } else {
        delta_counts
    };

    let mut problems: Vec<String> = events.undecodable.iter().map(|entry| format!("undecodable event: {entry}")).collect();
    let mut behind: Vec<String> = Vec::new();
    let mut all_events_applied = true;

    events.outputs.sort_by_key(|event| event.first_leaf);
    events.nullifiers.sort_by_key(|entry| entry.0);
    events.nullifiers.dedup();
    events.updates.sort_by_key(|update| update.start_sequence_number);

    let capacity = chain.n_roots.len();
    let need_indexed_array = !request.values.is_empty() || events.updates.iter().any(|u| u.start_sequence_number <= chain.n_sequence);

    let (
        mut account,
        reference,
        mut imt_opt,
        nullifier_merkle,
        queue,
        roots,
        current_index,
        sequence,
        next_index,
        applied_updates,
        next_leaf,
    ) = if let Some(cp) = loaded {
        // Incremental path: verify checkpoint internal consistency first, then apply delta events.
        let mut account = cp.replica_bytes;
        let (mut sequence, mut next_index, mut current_index, mut roots) = {
            let mut replica = TreeAccount::from_bytes(&mut account, request.tree).map_err(|error| anyhow!("checkpoint replica: {error:?}"))?;
            let utxo = replica.utxo_tree();
            if utxo.root() != cp.reference.root() || utxo.next_index() != cp.reference.rightmost_index as u64 {
                problems.push("checkpoint state tree disagrees with its replica header".into());
            }
            let nt = replica.nullifier_tree();
            let cp_cap = nt.root_history.roots.len();
            let cp_latest = (nt.root_history.current_index as usize + cp_cap - 1) % cp_cap;
            if nt.root_history.roots[cp_latest] != cp.nullifier_merkle.root() {
                problems.push("checkpoint nullifier tree disagrees with its replica header".into());
            }
            (nt.sequence_number, nt.next_index, nt.root_history.current_index, nt.root_history.roots.to_vec())
        };
        let mut reference = cp.reference;
        let mut next_leaf = reference.layers[0].len() as u64;
        let mut new_leaves: Vec<[u8; 32]> = Vec::new();
        {
            let mut replica = TreeAccount::from_bytes(&mut account, request.tree).map_err(|error| anyhow!("checkpoint replica: {error:?}"))?;
            for event in &events.outputs {
                if next_leaf >= chain.utxo_next {
                    all_events_applied = false;
                    break;
                }
                if event.first_leaf != next_leaf {
                    problems.push(format!("output leaves jump from {next_leaf} to {}", event.first_leaf));
                    break;
                }
                let end = event.first_leaf + event.hashes.len() as u64;
                if end > chain.utxo_next {
                    problems.push(format!("an output event spans the account's next index {}", chain.utxo_next));
                    break;
                }
                replica.utxo_tree().append_batch(event.hashes.iter(), event.slot).map_err(|error| anyhow!("append: {error:?}"))?;
                new_leaves.extend_from_slice(&event.hashes);
                next_leaf += event.hashes.len() as u64;
            }
        }
        append_merkle_leaves(&mut reference, &new_leaves)?;

        let mut queue = cp.queue;
        for (seq, value) in &events.nullifiers {
            if *seq >= chain.n_queue_next {
                all_events_applied = false;
                break;
            }
            if *seq != queue.len() as u64 + 1 {
                problems.push(format!("nullifier queue jumps from {} to {seq}", queue.len() + 1));
                break;
            }
            queue.push(*value);
        }

        let mut applied_updates = cp.applied_updates;
        let (imt_opt, nullifier_merkle) = if need_indexed_array {
            let applied_len = (next_index - 1) as usize;
            if applied_len > queue.len() {
                return Err(anyhow!("checkpoint next_index exceeds queue"));
            }
            let mut imt = restore_indexed_tree(cp.nullifier_merkle, &queue[..applied_len])?;
            for update in &events.updates {
                if update.start_sequence_number > chain.n_sequence {
                    all_events_applied = false;
                    break;
                }
                if update.start_sequence_number != sequence + 1 || update.old_next_index != next_index {
                    problems.push(format!(
                        "nullifier update starts at sequence {} index {}, the mirror is at {} and {}",
                        update.start_sequence_number,
                        update.old_next_index,
                        sequence + 1,
                        next_index
                    ));
                    break;
                }
                let size = u64::from(update.zkp_batch_size);
                let mut missing_queue = false;
                for _ in 0..update.num_update {
                    let (from, to) = ((next_index - 1) as usize, (next_index - 1 + size) as usize);
                    let Some(values) = queue.get(from..to) else {
                        behind.push(format!("a batch update needs queue values {}..{} the mirror lacks", from + 1, to + 1));
                        all_events_applied = false;
                        missing_queue = true;
                        break;
                    };
                    apply_nullifier_batch(&mut imt, values)?;
                    next_index += size;
                    sequence += 1;
                    roots[current_index as usize] = imt.root();
                    current_index = (current_index + 1) % capacity as u64;
                }
                if missing_queue {
                    break;
                }
                if imt.root() != update.new_root {
                    problems.push(format!("batch update at sequence {}: replayed root differs from the event's new root", update.start_sequence_number));
                    break;
                }
                applied_updates += 1;
            }
            let mt = imt.merkle_tree.clone();
            (Some(imt), mt)
        } else {
            if !events.updates.is_empty() {
                all_events_applied = false;
            }
            (None, cp.nullifier_merkle)
        };

        (
            account,
            reference,
            imt_opt,
            nullifier_merkle,
            queue,
            roots,
            current_index,
            sequence,
            next_index,
            applied_updates,
            next_leaf,
        )
    } else {
        // Full replay from empty: UTXO state tree and nullifier tree run concurrently across cores.
        let mut account = request.tree_account.clone();
        let outputs_ref = &events.outputs;
        let nullifiers_ref = &events.nullifiers;
        let updates_ref = &events.updates;
        let tree_bytes = request.tree;

        let (utxo_res, nullifier_res) = rayon::join(
            || -> Result<(Vec<u8>, MerkleTree<Poseidon>, u64, Vec<String>, bool)> {
                let mut problems = Vec::new();
                let mut all_applied = true;
                let mut replica = TreeAccount::from_bytes(&mut account, tree_bytes).map_err(|error| anyhow!("tree account: {error:?}"))?;
                replica.utxo_tree().init(UTXO_TREE_HEIGHT).map_err(|error| anyhow!("state tree init: {error:?}"))?;
                let mut ordered_leaves: Vec<[u8; 32]> = Vec::with_capacity(chain.utxo_next as usize);
                let mut next_leaf = 0u64;
                for event in outputs_ref {
                    if next_leaf >= chain.utxo_next {
                        all_applied = false;
                        break;
                    }
                    if event.first_leaf != next_leaf {
                        problems.push(format!("output leaves jump from {next_leaf} to {}", event.first_leaf));
                        break;
                    }
                    let end = event.first_leaf + event.hashes.len() as u64;
                    if end > chain.utxo_next {
                        problems.push(format!("an output event spans the account's next index {}", chain.utxo_next));
                        break;
                    }
                    replica.utxo_tree().append_batch(event.hashes.iter(), event.slot).map_err(|error| anyhow!("append: {error:?}"))?;
                    ordered_leaves.extend_from_slice(&event.hashes);
                    next_leaf += event.hashes.len() as u64;
                }
                let reference = build_merkle_tree(&ordered_leaves, UTXO_TREE_HEIGHT)?;
                Ok((account, reference, next_leaf, problems, all_applied))
            },
            || -> Result<(IndexedMerkleTree<Poseidon, usize>, Vec<[u8; 32]>, Vec<[u8; 32]>, u64, u64, u64, u64, Vec<String>, Vec<String>, bool)> {
                let mut problems = Vec::new();
                let mut behind = Vec::new();
                let mut all_applied = true;
                let mut queue: Vec<[u8; 32]> = Vec::new();
                for (seq, value) in nullifiers_ref {
                    if *seq >= chain.n_queue_next {
                        all_applied = false;
                        break;
                    }
                    if *seq != queue.len() as u64 + 1 {
                        problems.push(format!("nullifier queue jumps from {} to {seq}", queue.len() + 1));
                        break;
                    }
                    queue.push(*value);
                }
                let mut imt = empty_nullifier_tree()?;
                if imt.root() != NULLIFIER_TREE_INIT_ROOT_40 {
                    problems.push("the empty indexed tree differs from the pool's initial root".into());
                }
                let mut roots = vec![[0u8; 32]; capacity];
                roots[0] = NULLIFIER_TREE_INIT_ROOT_40;
                let mut current_index = 1u64 % capacity as u64;
                let (mut sequence, mut next_index) = (0u64, 1u64);
                let mut applied_updates = 0u64;
                for update in updates_ref {
                    if update.start_sequence_number > chain.n_sequence {
                        all_applied = false;
                        break;
                    }
                    if update.start_sequence_number != sequence + 1 || update.old_next_index != next_index {
                        problems.push(format!(
                            "nullifier update starts at sequence {} index {}, the mirror is at {} and {}",
                            update.start_sequence_number,
                            update.old_next_index,
                            sequence + 1,
                            next_index
                        ));
                        break;
                    }
                    let size = u64::from(update.zkp_batch_size);
                    let mut missing_queue = false;
                    for _ in 0..update.num_update {
                        let (from, to) = ((next_index - 1) as usize, (next_index - 1 + size) as usize);
                        let Some(values) = queue.get(from..to) else {
                            behind.push(format!("a batch update needs queue values {}..{} the mirror lacks", from + 1, to + 1));
                            all_applied = false;
                            missing_queue = true;
                            break;
                        };
                        apply_nullifier_batch(&mut imt, values)?;
                        next_index += size;
                        sequence += 1;
                        roots[current_index as usize] = imt.root();
                        current_index = (current_index + 1) % capacity as u64;
                    }
                    if missing_queue {
                        break;
                    }
                    if imt.root() != update.new_root {
                        problems.push(format!("batch update at sequence {}: replayed root differs from the event's new root", update.start_sequence_number));
                        break;
                    }
                    applied_updates += 1;
                }
                Ok((imt, queue, roots, current_index, sequence, next_index, applied_updates, problems, behind, all_applied))
            },
        );

        let (account, reference, next_leaf, utxo_problems, utxo_applied) = utxo_res?;
        let (imt, queue, roots, current_index, sequence, next_index, applied_updates, null_problems, null_behind, null_applied) = nullifier_res?;
        problems.extend(utxo_problems);
        problems.extend(null_problems);
        behind.extend(null_behind);
        all_events_applied = all_events_applied && utxo_applied && null_applied;
        let mt = imt.merkle_tree.clone();
        (
            account,
            reference,
            Some(imt),
            mt,
            queue,
            roots,
            current_index,
            sequence,
            next_index,
            applied_updates,
            next_leaf,
        )
    };

    if next_leaf < chain.utxo_next && problems.is_empty() {
        behind.push(format!("state tree: {next_leaf} of {} leaves", chain.utxo_next));
    }
    if (queue.len() as u64) + 1 < chain.n_queue_next && problems.is_empty() {
        behind.push(format!("nullifier queue: {} of {} values", queue.len(), chain.n_queue_next - 1));
    }
    if sequence < chain.n_sequence && problems.is_empty() {
        behind.push(format!("nullifier tree: {sequence} of {} batch updates", chain.n_sequence));
    }

    // Write the replayed nullifier state into `account` as well, so the replica
    // inside `checkpoint` holds both trees' complete on-chain headers and histories.
    let utxo_state = {
        let mut replica = TreeAccount::from_bytes(&mut account, request.tree).map_err(|error| anyhow!("tree account: {error:?}"))?;
        {
            let nt = replica.nullifier_tree();
            nt.sequence_number = sequence;
            nt.next_index = next_index;
            nt.queue_next_index = queue.len() as u64 + 1;
            nt.root_history.current_index = current_index;
            if nt.root_history.roots.len() == roots.len() {
                nt.root_history.roots.copy_from_slice(&roots);
            }
        }
        let utxo = replica.utxo_tree();
        let mirror_history = utxo.root_history.to_vec();
        UtxoState {
            mirror_root: utxo.root(),
            chain_root: chain.utxo_root,
            mirror_next_index: utxo.next_index(),
            chain_next_index: chain.utxo_next,
            root_index: chain.utxo_cursor,
            root_slot: chain.utxo_last_slot,
            history_equal: mirror_history == chain.utxo_history
                && utxo.root_history_cursor == chain.utxo_cursor
                && utxo.root_history_len == chain.utxo_len
                && utxo.last_update_slot == chain.utxo_last_slot,
            mirror_root_in_history: chain.utxo_history.iter().position(|root| *root == utxo.root() && *root != [0u8; 32]).map(|index| index as u16),
        }
    };
    if reference.root() != utxo_state.mirror_root {
        problems.push("the reference tree and the pool's layout disagree".into());
    }

    counts.batch_updates = counts.batch_updates.max(applied_updates);
    let chain_latest = (chain.n_current_index as usize + capacity - 1) % capacity;
    let nullifier_state = NullifierState {
        mirror_root: nullifier_merkle.root(),
        chain_root: chain.n_roots[chain_latest],
        mirror_next_index: next_index,
        chain_next_index: chain.n_next,
        mirror_sequence: sequence,
        chain_sequence: chain.n_sequence,
        queued: queue.len() as u64 + 1 - next_index.min(queue.len() as u64 + 1),
        chain_queue_next_index: chain.n_queue_next,
        root_index: chain_latest as u32,
        history_equal: roots == chain.n_roots && current_index == chain.n_current_index,
        batch_updates: applied_updates,
    };
    let _ = chain.zkp_batch_size;

    let utxo_ok = utxo_state.mirror_root == utxo_state.chain_root && utxo_state.mirror_next_index == utxo_state.chain_next_index && utxo_state.history_equal;
    let nullifier_ok = nullifier_state.mirror_root == nullifier_state.chain_root
        && nullifier_state.mirror_next_index == nullifier_state.chain_next_index
        && nullifier_state.mirror_sequence == nullifier_state.chain_sequence
        && queue.len() as u64 + 1 == chain.n_queue_next
        && nullifier_state.history_equal;
    let (status, detail) = if !problems.is_empty() {
        ("mismatch", problems.join("; "))
    } else if !behind.is_empty() {
        ("behind", behind.join("; "))
    } else if utxo_ok && nullifier_ok {
        ("match", String::new())
    } else {
        ("mismatch", format!("state tree equal: {utxo_ok}; nullifier tree equal: {nullifier_ok}"))
    };

    let ordered_leaves = &reference.layers[0];
    let inclusion = request
        .leaves
        .iter()
        .map(|leaf| -> Result<Option<Inclusion>> {
            let leaf = array(leaf)?;
            let Some(index) = ordered_leaves.iter().rposition(|entry| *entry == leaf) else {
                return Ok(None);
            };
            let path = reference.get_proof_of_leaf(index, true).map_err(|error| anyhow!("path: {error:?}"))?;
            Ok(Some(Inclusion {
                leaf,
                leaf_index: index as u64,
                path: path.iter().map(buf).collect(),
                root: utxo_state.mirror_root,
                root_index: chain.utxo_cursor,
                root_seq: chain.utxo_last_slot,
            }))
        })
        .collect::<Result<_>>()?;

    let non_inclusion = if request.values.is_empty() {
        Vec::new()
    } else {
        let imt = match imt_opt.take() {
            Some(imt) => imt,
            None => restore_indexed_tree(nullifier_merkle.clone(), &queue[..(next_index - 1) as usize])?,
        };
        let queued_set: std::collections::HashSet<[u8; 32]> = queue.iter().copied().collect();
        request
            .values
            .iter()
            .map(|value| -> Result<NonInclusion> {
                let value = array(value)?;
                let number = BigUint::from_bytes_be(&value);
                let in_tree = imt.indexed_array.find_element(&number).is_some();
                let queued = queued_set.contains(&value);
                let (low, low_index, high, high_index, path) = if in_tree {
                    ([0u8; 32], 0, [0u8; 32], 0, Vec::new())
                } else {
                    let proof = imt.get_non_inclusion_proof(&number).map_err(|error| anyhow!("non-inclusion: {error:?}"))?;
                    (proof.leaf_lower_range_value, proof.leaf_index as u64, proof.leaf_higher_range_value, proof.next_index as u64, proof.merkle_proof.iter().map(buf).collect())
                };
                Ok(NonInclusion {
                    value,
                    spent: in_tree || queued,
                    in_tree,
                    queued,
                    low_element: low,
                    low_element_index: low_index,
                    high_element: high,
                    high_element_index: high_index,
                    path,
                    root: nullifier_state.mirror_root,
                    root_index: nullifier_state.root_index,
                    root_seq: nullifier_state.mirror_sequence,
                })
            })
            .collect::<Result<_>>()?
    };

    let trees = request
        .trees
        .then(|| TreeContents { leaves: ordered_leaves.iter().map(buf).collect(), queue: queue.iter().map(buf).collect() });
    let checkpoint = (request.want_checkpoint && problems.is_empty() && all_events_applied && (status == "match" || status == "behind"))
        .then(|| encode_checkpoint(&account, &reference, &nullifier_merkle, &queue, &counts, applied_updates));

    Ok(MirrorResponse { status, detail, utxo: utxo_state, nullifier: nullifier_state, inclusion, non_inclusion, counts, trees, checkpoint, events: parsed_events })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReplayTreeAccountRequest {
    #[serde(with = "serde_bytes")]
    pub empty_tree_account: Vec<u8>,
    #[serde(with = "serde_bytes")]
    pub tree: [u8; 32],
    #[serde(with = "serde_bytes")]
    pub pool_program: [u8; 32],
    #[serde(default)]
    pub transactions: Vec<Tx>,
    #[serde(default)]
    pub raw_transactions: Option<serde_bytes::ByteBuf>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayTreeAccountResponse {
    #[serde(with = "serde_bytes")]
    pub tree_account: Vec<u8>,
}

/// Synthesizes the exact on-chain `TreeAccount` bytes after replaying all
/// passed transactions onto `empty_tree_account` (for prefix tests on recorded
/// mainnet histories).
pub fn replay_tree_account(request: ReplayTreeAccountRequest) -> Result<ReplayTreeAccountResponse> {
    let pool = pubkey(&request.pool_program)?;
    let resolved = resolve_inputs(&request.transactions, request.raw_transactions.as_ref())?;
    let mut events = collect_resolved(pool, request.tree, &resolved);
    if let Some(err) = events.undecodable.first() {
        return Err(anyhow!("undecodable event: {err}"));
    }
    events.outputs.sort_by_key(|event| event.first_leaf);
    events.nullifiers.sort_by_key(|entry| entry.0);
    events.nullifiers.dedup();
    events.updates.sort_by_key(|update| update.start_sequence_number);

    let mut account = request.empty_tree_account;
    {
        let mut replica = TreeAccount::from_bytes(&mut account, request.tree).map_err(|error| anyhow!("tree account: {error:?}"))?;
        replica.utxo_tree().init(UTXO_TREE_HEIGHT).map_err(|error| anyhow!("state tree init: {error:?}"))?;
        let mut next_leaf = 0u64;
        for event in &events.outputs {
            if event.first_leaf != next_leaf {
                return Err(anyhow!("output leaves jump from {next_leaf} to {}", event.first_leaf));
            }
            replica.utxo_tree().append_batch(event.hashes.iter(), event.slot).map_err(|error| anyhow!("append: {error:?}"))?;
            next_leaf += event.hashes.len() as u64;
        }
        let capacity = replica.nullifier_tree().root_history.roots.len();
        let mut queue: Vec<[u8; 32]> = Vec::with_capacity(events.nullifiers.len());
        for (seq, value) in &events.nullifiers {
            if *seq != queue.len() as u64 + 1 {
                return Err(anyhow!("nullifier queue jumps from {} to {seq}", queue.len() + 1));
            }
            queue.push(*value);
        }
        let mut imt = empty_nullifier_tree()?;
        let mut roots = vec![[0u8; 32]; capacity];
        roots[0] = NULLIFIER_TREE_INIT_ROOT_40;
        let mut current_index = 1u64 % capacity as u64;
        let (mut sequence, mut next_index) = (0u64, 1u64);
        for update in &events.updates {
            if update.start_sequence_number != sequence + 1 || update.old_next_index != next_index {
                return Err(anyhow!("nullifier update sequence mismatch"));
            }
            let size = u64::from(update.zkp_batch_size);
            for _ in 0..update.num_update {
                let (from, to) = ((next_index - 1) as usize, (next_index - 1 + size) as usize);
                let values = queue.get(from..to).ok_or_else(|| anyhow!("missing queue slice {from}..{to}"))?;
                apply_nullifier_batch(&mut imt, values)?;
                next_index += size;
                sequence += 1;
                roots[current_index as usize] = imt.root();
                current_index = (current_index + 1) % capacity as u64;
            }
            if imt.root() != update.new_root {
                return Err(anyhow!("nullifier update root mismatch at {sequence}"));
            }
        }
        let nt = replica.nullifier_tree();
        nt.sequence_number = sequence;
        nt.next_index = next_index;
        nt.queue_next_index = queue.len() as u64 + 1;
        nt.root_history.current_index = current_index;
        nt.root_history.roots.copy_from_slice(&roots);
    }
    Ok(ReplayTreeAccountResponse { tree_account: account })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EventsRequest {
    #[serde(with = "serde_bytes")]
    pub pool_program: [u8; 32],
    #[serde(default)]
    pub transactions: Vec<Tx>,
    #[serde(default)]
    pub raw_transactions: Option<serde_bytes::ByteBuf>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventInput {
    #[serde(with = "serde_bytes")]
    pub tree: [u8; 32],
    pub queue_seq: u64,
    #[serde(with = "serde_bytes")]
    pub nullifier: [u8; 32],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventOutput {
    #[serde(with = "serde_bytes")]
    pub view_tag: [u8; 32],
    #[serde(with = "serde_bytes")]
    pub utxo_hash: [u8; 32],
    #[serde(with = "serde_bytes")]
    pub data: Vec<u8>,
    pub leaf_index: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventMessage {
    #[serde(with = "serde_bytes")]
    pub view_tag: [u8; 32],
    #[serde(with = "serde_bytes")]
    pub data: Vec<u8>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventSplTransfer {
    pub is_deposit: bool,
    pub amount: u64,
    pub asset: Option<serde_bytes::ByteBuf>,
}

/// One general event (deposit, transact or merge) as an indexer sees it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShieldedEvent {
    pub kind: &'static str,
    pub inputs: Vec<EventInput>,
    pub outputs: Vec<EventOutput>,
    pub messages: Vec<EventMessage>,
    #[serde(with = "serde_bytes")]
    pub tx_viewing_pk: [u8; 33],
    #[serde(with = "serde_bytes")]
    pub salt: [u8; 16],
    #[serde(with = "serde_bytes")]
    pub output_tree: [u8; 32],
    pub spl_transfers: Vec<EventSplTransfer>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransactionEvents {
    pub events: Vec<ShieldedEvent>,
    /// Events found but not decodable, as text.
    pub undecodable: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventsResponse {
    pub transactions: Vec<TransactionEvents>,
}

/// Every general event of each transaction, in instruction order, rebuilt
/// with `spr-event-parser` exactly as an indexer rebuilds it.
pub fn events(request: EventsRequest) -> Result<EventsResponse> {
    let pool = pubkey(&request.pool_program)?;
    let resolved = resolve_inputs(&request.transactions, request.raw_transactions.as_ref())?;
    let transactions = resolved.par_iter().map(|(_, groups)| shielded_events_one(pool, groups)).collect();
    Ok(EventsResponse { transactions })
}

/// A synthetic chain driven by the pool's own tree code, for the offline
/// tests (and the `test-raw` helper): outputs appended with `spr-tree`,
/// nullifiers queued with its queue insert, and each batch applied the way
/// `apply_cached_tree_updates` applies a verified update, with the new root
/// from the reference indexed tree; every event in the program's format.
#[cfg(any(test, feature = "test-raw"))]
pub mod fixture {
    use super::*;

    use spr_event::{encode_event_instruction, GeneralEvent, Input, OutputUtxo};
    use spr_tree::{nullifier_tree::init::NullifierTreeInitParams, TreeFeeSchedule};

    pub const POOL: [u8; 32] = [7u8; 32];
    pub const TREE: [u8; 32] = [9u8; 32];
    const ZKP: u64 = 10;

    pub fn field(seed: u64) -> [u8; 32] {
        let mut bytes = [0u8; 32];
        bytes[1..9].copy_from_slice(&seed.to_be_bytes());
        bytes[31] = 1;
        bytes
    }

    fn ix(program: [u8; 32], data: Vec<u8>, height: u32) -> Ix {
        Ix { program_id: program, accounts: vec![], data, stack_height: height }
    }

    /// A deposit-shaped event in the program's real format: an outer pool
    /// instruction and its `EMIT_EVENT` self-CPI carrying a `GeneralEvent`.
    pub fn deposit_tx(slot: u64, first_leaf: u64, outputs: &[[u8; 32]], inputs: &[(u64, [u8; 32])]) -> Tx {
        let event = GeneralEvent {
            inputs: inputs.iter().map(|(seq, nullifier)| Input { tree: TREE, input_queue_seq: *seq, nullifier: *nullifier }).collect(),
            outputs: outputs.iter().map(|hash| OutputUtxo { view_tag: [0; 32], utxo_hash: *hash, data: vec![] }).collect(),
            messages: vec![],
            tx_viewing_pk: [0; 33],
            salt: [0; 16],
            first_output_leaf_index: first_leaf,
            output_tree: TREE,
            spl_transfers: vec![],
        };
        Tx { slot, groups: vec![Group { outer: ix(POOL, vec![tag::DEPOSIT], 1), inner: vec![ix(POOL, encode_event_instruction(EventKind::Deposit, &event), 2)] }] }
    }

    pub fn update_tx(slot: u64, update: &NullifierTreeUpdateEvent) -> Tx {
        Tx { slot, groups: vec![Group { outer: ix(POOL, vec![tag::BATCH_UPDATE_NULLIFIER_TREE], 1), inner: vec![ix(POOL, encode_event_instruction(EventKind::NullifierTreeUpdate, update), 2)] }] }
    }

    pub struct Fixture {
        pub account: Vec<u8>,
        pub txs: Vec<Tx>,
        pub reference: IndexedMerkleTree<Poseidon, usize>,
        pub applied: Vec<[u8; 32]>,
        pub pending: Vec<[u8; 32]>,
    }

    /// The chain side, driven by the pool's own tree code: outputs appended
    /// with `spr-tree`, nullifiers queued with its queue insert, and each
    /// batch applied the way `apply_cached_tree_updates` applies a verified
    /// update, with the new root from the reference indexed tree.
    /// `count` deposits of two outputs each and no nullifier, one per slot,
    /// as proofless deposits are: a large state tree for timing the replay.
    pub fn deposits(count: u64) -> Fixture {
        let mut account = vec![0u8; TreeAccount::account_size()];
        let params = NullifierTreeInitParams { input_queue_batch_size: ZKP * 100, input_queue_zkp_batch_size: ZKP, height: 40 };
        let fees = TreeFeeSchedule { fee_per_tree: 5000, append_reimbursement: 5000, close_reimbursement: 88 };
        let mut txs = Vec::with_capacity(count as usize);
        {
            let mut chain = TreeAccount::init(&mut account, 1, 32, TREE, 0, params, fees).unwrap();
            for round in 0..count {
                let slot = 100 + round;
                let outputs = [field(1000 + 2 * round), field(1001 + 2 * round)];
                chain.utxo_tree().append_batch(outputs.iter(), slot).unwrap();
                txs.push(deposit_tx(slot, 2 * round, &outputs, &[]));
            }
        }
        Fixture { account, txs, reference: empty_nullifier_tree().unwrap(), applied: Vec::new(), pending: Vec::new() }
    }

    pub fn fixture(batches: u64) -> Fixture {
        let mut account = vec![0u8; TreeAccount::account_size()];
        let params = NullifierTreeInitParams { input_queue_batch_size: ZKP * 100, input_queue_zkp_batch_size: ZKP, height: 40 };
        let fees = TreeFeeSchedule { fee_per_tree: 5000, append_reimbursement: 5000, close_reimbursement: 88 };
        let mut txs = Vec::new();
        let mut reference = empty_nullifier_tree().unwrap();
        let mut applied = Vec::new();
        let mut pending = Vec::new();
        {
            let mut chain = TreeAccount::init(&mut account, 1, 32, TREE, 0, params, fees).unwrap();
            let mut leaf = 0u64;
            let mut seq_counter = 0u64;
            for round in 0..(batches * ZKP + 3) {
                let slot = 100 + round;
                let outputs = [field(1000 + 2 * round), field(1001 + 2 * round)];
                let nullifier = field(5_000_000 + round * 7919);
                chain.utxo_tree().append_batch(outputs.iter(), slot).unwrap();
                let seq = chain.nullifier_tree().insert_nullifier_into_queue(&nullifier).unwrap();
                seq_counter = seq;
                txs.push(deposit_tx(slot, leaf, &outputs, &[(seq, nullifier)]));
                leaf += 2;
                pending.push(nullifier);
            }
            let _ = seq_counter;
            for batch in 0..batches {
                let tree = chain.nullifier_tree();
                let old_next_index = tree.next_index;
                for value in &pending[..ZKP as usize] {
                    reference.append(&BigUint::from_bytes_be(value)).unwrap();
                }
                applied.extend(pending.drain(..ZKP as usize));
                tree.next_index += ZKP;
                tree.sequence_number += 1;
                let index = tree.root_history.current_index as usize;
                tree.root_history.roots[index] = reference.root();
                tree.root_history.current_index = ((index + 1) % tree.root_history.roots.len()) as u64;
                let update = NullifierTreeUpdateEvent {
                    merkle_tree_pubkey: TREE,
                    zkp_batch_size: ZKP as u16,
                    old_next_index,
                    start_sequence_number: tree.sequence_number,
                    first_root_index: index as u32,
                    num_update: 1,
                    first_zkp_batch_index: batch as u32,
                    new_root: reference.root(),
                };
                txs.push(update_tx(10_000 + batch, &update));
            }
        }
        Fixture { account, txs, reference, applied, pending }
    }
}

#[cfg(test)]
mod tests {
    use super::fixture::*;
    use super::*;
    fn request(fixture: &Fixture, values: Vec<[u8; 32]>) -> MirrorRequest {
        MirrorRequest {
            tree_account: fixture.account.clone(),
            tree: TREE,
            pool_program: POOL,
            transactions: fixture.txs.clone(),
            raw_transactions: None,
            leaves: vec![buf(&field(1000))],
            values: values.iter().map(buf).collect(),
            trees: false,
            checkpoint: None,
            want_checkpoint: false,
            want_events: false,
        }
    }

    #[test]
    fn the_empty_nullifier_tree_has_the_pools_initial_root() {
        assert_eq!(empty_nullifier_tree().unwrap().root(), NULLIFIER_TREE_INIT_ROOT_40);
    }

    #[test]
    fn batch_updates_replay_to_the_chain_roots() {
        let fixture = fixture(2);
        let fresh = field(42);
        let response = mirror(request(&fixture, vec![fresh])).unwrap();
        assert_eq!(response.status, "match", "{}", response.detail);
        assert_eq!(response.nullifier.mirror_root, fixture.reference.root());
        assert_eq!(response.nullifier.batch_updates, 2);
        assert!(response.utxo.history_equal && response.nullifier.history_equal);
        let proof = &response.non_inclusion[0];
        assert!(!proof.spent);
        let expected = fixture.reference.get_non_inclusion_proof(&BigUint::from_bytes_be(&fresh)).unwrap();
        assert_eq!(proof.low_element, expected.leaf_lower_range_value);
        assert_eq!(proof.high_element, expected.leaf_higher_range_value);
        assert_eq!(proof.low_element_index, expected.leaf_index as u64);
        assert_eq!(proof.path.len(), NULLIFIER_TREE_HEIGHT);
        fixture.reference.verify_non_inclusion_proof(&expected).unwrap();
        assert_eq!(response.inclusion[0].as_ref().unwrap().path.len(), UTXO_TREE_HEIGHT);
    }

    #[test]
    fn a_nullifier_in_an_applied_batch_or_in_the_queue_is_spent() {
        let fixture = fixture(1);
        let response = mirror(request(&fixture, vec![fixture.applied[3], fixture.pending[0]])).unwrap();
        assert_eq!(response.status, "match", "{}", response.detail);
        assert!(response.non_inclusion[0].spent && response.non_inclusion[0].in_tree);
        assert!(response.non_inclusion[1].spent && response.non_inclusion[1].queued && !response.non_inclusion[1].in_tree);
    }

    #[test]
    fn a_changed_output_or_a_wrong_update_root_is_a_mismatch() {
        let mut fixture = fixture(1);
        let altered = deposit_tx(100, 0, &[field(77), field(1001)], &[]);
        let original = fixture.txs[0].clone();
        fixture.txs[0] = Tx { slot: original.slot, groups: altered.groups };
        assert_eq!(mirror(request(&fixture, vec![])).unwrap().status, "mismatch");
        let mut fixture = self::fixture(1);
        let last = fixture.txs.len() - 1;
        let mut update = NullifierTreeUpdateEvent::try_from_slice(&fixture.txs[last].groups[0].inner[0].data[2..]).unwrap();
        update.new_root = field(1);
        fixture.txs[last] = update_tx(20_000, &update);
        assert_eq!(mirror(request(&fixture, vec![])).unwrap().status, "mismatch");
    }

    #[test]
    fn missing_transactions_leave_the_mirror_behind() {
        let mut fixture = fixture(0);
        fixture.txs.pop();
        assert_eq!(mirror(request(&fixture, vec![])).unwrap().status, "behind");
    }
}
