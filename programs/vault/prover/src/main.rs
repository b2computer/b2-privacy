//! `vault-prover <zk-dir>`: one CBOR request on stdin, one CBOR response on
//! stdout (the operations are in the library). It talks to nothing but stdin
//! and stdout. Exit code 2 when the response is an error.

use std::{
    io::{Read, Write},
    path::PathBuf,
    process::ExitCode,
    sync::Arc,
    time::Instant,
};

use anyhow::{Context, Result};
use vault_prover::{handle, CircuitFiles, Host};

struct Native {
    zk_dir: PathBuf,
    started: Instant,
}

impl Host for Native {
    fn circuit(&self, name: &str) -> Result<Arc<CircuitFiles>> {
        let dir = self.zk_dir.join(name);
        let read = |file: &str| std::fs::read(dir.join(file)).with_context(|| format!("reading {}", dir.join(file).display()));
        Ok(Arc::new(CircuitFiles { xbc: read("circuit.xbc")?, pk: read("pk.bin")?, vk: read("vk.bin")? }))
    }

    fn now_ms(&self) -> f64 {
        self.started.elapsed().as_secs_f64() * 1000.0
    }

    #[cfg(feature = "test-raw")]
    fn zk_dir(&self) -> &std::path::Path {
        &self.zk_dir
    }
}

fn main() -> ExitCode {
    let zk_dir = std::env::args()
        .nth(1)
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("target/zk/vault-program"));
    let mut input = Vec::new();
    if std::io::stdin().read_to_end(&mut input).is_err() {
        return ExitCode::FAILURE;
    }
    let (output, ok) = handle(&Native { zk_dir, started: Instant::now() }, &input);
    if output.is_empty() {
        return ExitCode::FAILURE;
    }
    let mut stdout = std::io::stdout().lock();
    if stdout.write_all(&output).is_err() || stdout.flush().is_err() {
        return ExitCode::FAILURE;
    }
    if ok {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(2)
    }
}
