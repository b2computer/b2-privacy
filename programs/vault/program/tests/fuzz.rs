//! Fuzzes the vault program's instruction-data parsers on the host: each
//! instruction's own arguments (wincode) and the privacy program's transact
//! data behind them. Inputs are random bytes and mutations of valid
//! encodings; no input may panic. Deterministic: a fixed seed.

use std::{
    fs,
    panic::{catch_unwind, AssertUnwindSafe},
    path::PathBuf,
};

use spr_interface::instruction::instruction_data::transact::{
    CircuitId, InputUtxo, MessageData, OwnerTag, TransactIxData, TransactIxDataRef, TransactOutput, TransactProof,
    TreeContext,
};
use vault_program::{
    instructions::{deposit, release, transfer},
    VAULT_BUMP, VAULT_PDA,
};

/// ASCII "vltfuzz1".
const SEED: u64 = 0x766c_7466_757a_7a31;
const RANDOM_CASES: usize = 50_000;
const MUTATION_CASES: usize = 200_000;
const MAX_RANDOM_LEN: usize = 2_048;

/// xorshift64*: enough for fuzzing, and reproducible from `SEED`.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }

    fn below(&mut self, bound: usize) -> usize {
        (self.next() % bound.max(1) as u64) as usize
    }

    fn bytes(&mut self, len: usize) -> Vec<u8> {
        (0..len).map(|_| self.next() as u8).collect()
    }

    fn array<const N: usize>(&mut self) -> [u8; N] {
        let mut out = [0u8; N];
        for byte in &mut out {
            *byte = self.next() as u8;
        }
        out
    }
}

fn transact(rng: &mut Rng, inputs: u8) -> Vec<u8> {
    TransactIxData {
        expiry_unix_ts: 0,
        tx_viewing_pk: rng.array(),
        salt: rng.array(),
        interface_transfers: Vec::new(),
        data_hash: None,
        ring_data_hash: None,
        outputs: (0..2)
            .map(|_| TransactOutput {
                utxo_hash: rng.array(),
                owner_tag: OwnerTag::Inline(rng.array()),
                data: Some(rng.bytes(150)),
            })
            .collect(),
        messages: (0..2)
            .map(|_| {
                let mut data = rng.bytes(33);
                data[0] = 4;
                MessageData {
                    view_tag: VAULT_PDA.to_bytes(),
                    data,
                }
            })
            .collect(),
        private_tx_hash: rng.array(),
        circuit: CircuitId::ConfidentialSigner(inputs, 2, 0),
        proof: TransactProof {
            a: rng.array(),
            b: rng.array(),
            c: rng.array(),
        },
        inputs: (0..inputs)
            .map(|_| InputUtxo {
                nullifier_hash: rng.array(),
                tree_index: 0,
            })
            .collect(),
        tree_contexts: vec![TreeContext {
            utxo_tree_root_index: 7,
            nullifier_tree_root_index: 7,
        }],
    }
    .serialize()
    .expect("a valid transact encoding")
}

/// Valid instruction data (after the tag byte) for each parser.
fn seeds(rng: &mut Rng, parser: &str) -> Vec<Vec<u8>> {
    (1..=2u8)
        .map(|inputs| {
            let mut data = Vec::new();
            if parser != "transact" {
                data.extend(rng.bytes(128));
                if parser == "deposit" {
                    data.extend(rng.bytes(33));
                }
                data.push(VAULT_BUMP);
                if parser == "transfer" {
                    // The reveal (R, c), then the slot bound.
                    data.extend(rng.bytes(64));
                    data.extend(rng.bytes(8));
                }
            }
            data.extend(transact(rng, inputs));
            data
        })
        .collect()
}

fn mutate(rng: &mut Rng, seed: &[u8]) -> Vec<u8> {
    let mut data = seed.to_vec();
    for _ in 0..=rng.below(3) {
        let len = data.len();
        match rng.below(9) {
            0 if len > 0 => {
                let at = rng.below(len);
                data[at] ^= 1 << rng.below(8);
            }
            1 if len > 0 => {
                let at = rng.below(len);
                data[at] = rng.next() as u8;
            }
            2 => data.truncate(rng.below(len + 1)),
            3 => {
                let count = rng.below(64) + 1;
                data.extend(rng.bytes(count));
            }
            4 if len > 0 => {
                // Length prefixes and counts set to their extremes.
                let at = rng.below(len);
                data[at] = if rng.below(2) == 0 { 0xff } else { 0x00 };
            }
            5 => {
                let at = rng.below(len + 1);
                data.insert(at, rng.next() as u8);
            }
            6 if len > 0 => {
                let at = rng.below(len);
                data.remove(at);
            }
            7 if len > 1 => {
                let start = rng.below(len);
                let end = (start + rng.below(64) + 1).min(len);
                let chunk = data[start..end].to_vec();
                let at = rng.below(len + 1);
                data.splice(at..at, chunk);
            }
            _ if len > 1 => {
                let at = rng.below(len - 1);
                data[at] = 0xff;
                data[at + 1] = 0xff;
            }
            _ => {}
        }
    }
    data
}

struct Tally {
    name: &'static str,
    cases: usize,
    accepted: usize,
    rejected: usize,
    panics: usize,
}

fn fuzz(rng: &mut Rng, name: &'static str, parse: fn(&[u8]) -> bool) -> Tally {
    let seeds = seeds(rng, name);
    for seed in &seeds {
        assert!(parse(seed), "{name}: a valid encoding must parse");
    }
    let mut tally = Tally {
        name,
        cases: 0,
        accepted: 0,
        rejected: 0,
        panics: 0,
    };
    for case in 0..RANDOM_CASES + MUTATION_CASES {
        let input = if case < RANDOM_CASES {
            let len = rng.below(MAX_RANDOM_LEN);
            rng.bytes(len)
        } else {
            let seed = &seeds[rng.below(seeds.len())];
            mutate(rng, seed)
        };
        tally.cases += 1;
        match catch_unwind(AssertUnwindSafe(|| parse(&input))) {
            Ok(true) => tally.accepted += 1,
            Ok(false) => tally.rejected += 1,
            Err(_) => tally.panics += 1,
        }
    }
    tally
}

#[test]
fn instruction_parsers_never_panic() {
    let mut rng = Rng(SEED);
    let quiet = std::panic::take_hook();
    std::panic::set_hook(Box::new(|_| {}));
    let parsers: [(&'static str, fn(&[u8]) -> bool); 4] = [
        ("deposit", |data| deposit::parse(data).is_ok()),
        ("transfer", |data| transfer::parse(data).is_ok()),
        ("release", |data| release::parse(data).is_ok()),
        ("transact", |data| TransactIxDataRef::from_bytes(data).is_ok()),
    ];
    let tallies: Vec<Tally> = parsers.into_iter().map(|(name, parse)| fuzz(&mut rng, name, parse)).collect();
    std::panic::set_hook(quiet);

    let parsers = tallies
        .iter()
        .map(|tally| {
            format!(
                r#"{{"name":"{}","cases":{},"accepted":{},"rejected":{},"panics":{}}}"#,
                tally.name, tally.cases, tally.accepted, tally.rejected, tally.panics
            )
        })
        .collect::<Vec<_>>()
        .join(",");
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../target/results");
    fs::create_dir_all(&dir).expect("results directory");
    fs::write(dir.join("fuzz.json"), format!(r#"{{"seed":"{SEED:#018x}","parsers":[{parsers}]}}"#)).expect("fuzz results");
    for tally in &tallies {
        println!(
            "fuzz {}: {} inputs, {} parsed, {} rejected, {} panics",
            tally.name, tally.cases, tally.accepted, tally.rejected, tally.panics
        );
        assert_eq!(tally.panics, 0, "{} panicked", tally.name);
    }
}
