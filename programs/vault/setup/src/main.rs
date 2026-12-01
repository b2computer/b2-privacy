//! `vault-setup <zk-dir> [--test-seed]`: a single-party Groth16 setup of every
//! vault circuit in one process. `<zk-dir>` holds the compiled circuits
//! (`<circuit>/circuit.xbc`, as `zolana zk compile` writes them) and no keys
//! yet; each circuit gets `pk.bin`, `vk.bin` and `metadata.json`.
//!
//! The setup secret (alpha, beta, gamma, delta, the QAP point) is drawn from
//! the operating system's randomness inside `xark_groth16::setup::dev_setup`
//! and lives only in this process's memory; nothing but the public keys is
//! written, and the process exits when the last key is written.
//!
//! `--test-seed` draws from the fixed public seed 0 instead, the setup of
//! `zolana zk compile --test`: only to check that this tool writes the same
//! keys as that setup. Keys made with it are insecure.

use std::{
    fs::{self, File, OpenOptions},
    io::{BufWriter, Write},
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

use anyhow::{anyhow, bail, Context, Result};
use ark_serialize::{CanonicalSerialize, Compress};
use rand::{rngs::OsRng, RngCore, SeedableRng};
use rand_chacha::ChaCha20Rng;
use sha2::{Digest, Sha256};
use xark_groth16::{setup::dev_setup, BytecodeSource, ConstraintSource, DomainKind};

const CIRCUITS: [&str; 6] = ["deposit", "release", "shield", "transfer1", "transfer2", "unshield"];

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn sha256_file(path: &Path) -> Result<String> {
    Ok(hex(&Sha256::digest(fs::read(path)?)))
}

fn create_new(path: &Path) -> Result<File> {
    OpenOptions::new().write(true).create_new(true).open(path).with_context(|| format!("{} exists or cannot be created", path.display()))
}

/// UTC, RFC 3339, seconds.
fn now_utc() -> String {
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let (days, rem) = (secs / 86_400, secs % 86_400);
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}+00:00", rem / 3600, rem % 3600 / 60, rem % 60)
}

fn setup_circuit(dir: &Path, rng: &mut dyn RngCore, test_seed: bool) -> Result<(String, String)> {
    let xbc = fs::read(dir.join("circuit.xbc")).with_context(|| format!("reading {}", dir.join("circuit.xbc").display()))?;
    let src = BytecodeSource::new(&xbc).map_err(|error| anyhow!("{}: {error}", dir.display()))?;
    let pk_path = dir.join("pk.bin");
    let vk_path = dir.join("vk.bin");
    let mut pk = BufWriter::new(create_new(&pk_path)?);
    let vk = dev_setup(&src, &mut &mut *rng, &mut pk, Compress::Yes, DomainKind::Radix2).map_err(|error| anyhow!("setup: {error}"))?;
    pk.flush()?;
    drop(pk);
    let mut vk_bytes = Vec::new();
    vk.serialize_compressed(&mut vk_bytes)?;
    create_new(&vk_path)?.write_all(&vk_bytes)?;

    let digest = fs::read_to_string(dir.join("digest")).unwrap_or_default().trim().to_owned();
    let metadata = serde_json::json!({
        "protocol": "groth16",
        "curve": "bn254",
        "setup_mode": "single-party",
        "production_safe": false,
        "circuit_hash": hex(&Sha256::digest(&xbc)),
        "digest": digest,
        "verifying_key_sha256": hex(&Sha256::digest(&vk_bytes)),
        "backend_version": "0.3.1",
        "created_at": now_utc(),
        "num_public_inputs": src.layout().num_instance() - 1,
        "num_constraints": src.num_constraints(),
        "deterministic_rng_seed": if test_seed { serde_json::json!(0) } else { serde_json::Value::Null },
        "ptau_source": null,
        "phase2_seed_hash": null,
        "r1cs_form": "reduced",
        "qap_domain_size": DomainKind::Radix2.size(src.num_constraints() + src.layout().num_instance()),
    });
    create_new(&dir.join("metadata.json"))?.write_all(serde_json::to_string_pretty(&metadata)?.as_bytes())?;
    Ok((sha256_file(&pk_path)?, sha256_file(&vk_path)?))
}

fn main() -> Result<()> {
    const USAGE: &str = "usage: vault-setup <zk-dir> [--test-seed] [--circuits <name,name,...>]";
    let mut args = std::env::args().skip(1);
    let dir = args.next().ok_or_else(|| anyhow!(USAGE))?;
    let (mut test_seed, mut circuits) = (false, CIRCUITS.map(String::from).to_vec());
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--test-seed" => test_seed = true,
            // Only these circuits get keys: an upgrade keeps the other circuits' recorded keys.
            "--circuits" => circuits = args.next().ok_or_else(|| anyhow!(USAGE))?.split(',').map(String::from).collect(),
            _ => bail!(USAGE),
        }
    }
    let root = Path::new(&dir);
    for name in &circuits {
        if !root.join(name).join("circuit.xbc").exists() {
            bail!("{name}/circuit.xbc is missing: compile the circuits into {dir} first");
        }
    }
    for name in &circuits {
        for file in ["pk.bin", "vk.bin", "metadata.json"] {
            if root.join(name).join(file).exists() {
                bail!("{name}/{file} exists: this tool writes keys only into a directory without them");
            }
        }
    }
    for name in &circuits {
        let mut rng: Box<dyn RngCore> = if test_seed { Box::new(ChaCha20Rng::seed_from_u64(0)) } else { Box::new(OsRng) };
        let (pk, vk) = setup_circuit(&root.join(name), &mut *rng, test_seed)?;
        println!("{name} pk.bin {pk} vk.bin {vk}");
    }
    Ok(())
}
