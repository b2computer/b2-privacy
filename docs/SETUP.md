# Vault circuit keys (mainnet)

Single-party setup by the B2 team. A public multi-party ceremony is an open production gate ([`docs/PRODUCTION_GATES.md`](PRODUCTION_GATES.md)) and is required before the deposit caps are raised.

## Why dedicated keys exist

The vault circuits are BN254 Groth16, which requires a per-circuit setup. `scripts/build-vault.sh` generates localnet keys with `zolana zk compile --test`, whose setup randomness comes from a fixed public seed so anyone can recompute it and forge proofs. Those test keys stay strictly for localnet (`--features test-keys`); the mainnet program (`--features mainnet`) compiles in the verifying keys from `programs/vault/program/src/verifier/mainnet/*.vk.rs` and rejects `--features test-keys` at compile time (`programs/vault/program/src/lib.rs`).

## How the single-party keys were generated

1. Each circuit was compiled to its `.xbc` bytecode (`zolana zk compile --test --skip-wasm`) and copied without keys into a fresh key directory.
2. `vault-setup <key-dir>` (`programs/vault/setup/`) ran `xark_groth16::setup::dev_setup` using `rand::rngs::OsRng` for each circuit, writing `pk.bin`, `vk.bin`, and `metadata.json` without writing setup secrets to disk.
3. Prior to that, `vault-setup <copy> --test-seed` reproduced the deterministic `--test` keys byte for byte to confirm identical setup code with only the randomness source changed.
4. `bash scripts/mainnet-verifiers.sh <key-dir> mainnet` verified every artifact against `SHA256SUMS` and wrote the on-chain verifying-key modules to `programs/vault/program/src/verifier/mainnet/`. Each `.vk.rs` module sets `VERIFYINGKEY_INSECURE_TEST_SETUP: bool = true`: a single-party setup is untrusted because whoever ran it could forge proofs had they retained the randomness.

The proving keys (`pk.bin`) are not committed in this repository; the mainnet web build pins and serves them by SHA-256.

## Current mainnet verifying keys and hashes

All five circuits compiled into the live mainnet program (`E8bEh76PeW959PQTa27YkzZhhkPcgBJwegY6QW43zmz6`, built with `--features bpf-entrypoint,mainnet`), including `vault_universal` and the fee-bearing `unshield` circuit (replacing the earlier `mainnet-beta` `transfer1`, `transfer2`, and pre-fee `unshield` keys). All five verifying-key hashes remain unchanged after the C1 adjustable-limits upgrade (slot `476198906`), because no circuit changed:

| Circuit | File | SHA-256 | Source `.vk.rs` file SHA-256 | Circuit digest |
| --- | --- | --- | --- | --- |
| deposit | `pk.bin` | `1d703274cc40864de0beb2b4d618f0735850172e836f5781818d29f0bc01380a` | `d40b9f51e4b43d6dce37c25d292c8a1bad2d83f49363257a381e7d43cd7a712c` | `d85fac4dbb042772611668a7e3670d83` |
| deposit | `vk.bin` | `fc1268482ccb1e657dc784f5d0c1176009679f69757ea3325ce238b84786f78e` | `d40b9f51e4b43d6dce37c25d292c8a1bad2d83f49363257a381e7d43cd7a712c` | `d85fac4dbb042772611668a7e3670d83` |
| release | `pk.bin` | `55ea15f8a6ad0908c84e368dda13f85fd2c269c4a3e7c330746b7eea5f5a5dd1` | `a3f902b71fd7c85849142e7be0ff8cf0b67274dd00cbe9c1bc3cfd1644e834b0` | `70189f9af68930a23664b2c3f28002b5` |
| release | `vk.bin` | `215c714c7c235c656a7cad5dcb94a8d9e826124f8d547fd8036c30efd76256e5` | `a3f902b71fd7c85849142e7be0ff8cf0b67274dd00cbe9c1bc3cfd1644e834b0` | `70189f9af68930a23664b2c3f28002b5` |
| shield | `pk.bin` | `c7043f1d2fca34c975f881c99d1e1421471bb58a1eac4b5362e7b42f22a1be2c` | `1603c78d5be2c5d2310c0f5e373113a4826d76ae98dc688a3a38f2a182bafe7b` | `9998bfcd5324ecdcbfa7a6c26c7c2cb9` |
| shield | `vk.bin` | `d50e76f292f527e9077a68694e3b08f657a749b20ffdbc1ce947d56d0459facc` | `1603c78d5be2c5d2310c0f5e373113a4826d76ae98dc688a3a38f2a182bafe7b` | `9998bfcd5324ecdcbfa7a6c26c7c2cb9` |
| unshield | `pk.bin` | `d66f8f10f076ab38195ecebf254dd2376aa76b8156688cc3bc0a8bc9686ec8e6` | `8e1d444c377e2a331dcdf2d4c51ee54c7db6bd1e644ff27ce5f9505fc39d1075` | `4ce67a3591881bd41394dec6defe0913` |
| unshield | `vk.bin` | `b6a8d8d90d7f8df708953dbe7f674a5c64bfda4783fb6c7c44699415f17a0757` | `8e1d444c377e2a331dcdf2d4c51ee54c7db6bd1e644ff27ce5f9505fc39d1075` | `4ce67a3591881bd41394dec6defe0913` |
| vault_universal | `pk.bin` | `44a03a918191cf0097780f6d9b9daf2daeef2cbd62a65f9cd68fae26f3fe2dcf` | `977bc8ea1aedbe15e697a157e18d34d09f1a3aa8e073fe39ad35a8bdbeaeb6de` | `d29a8fe937bbe095e4b903b2dae67dd0` |
| vault_universal | `vk.bin` | `94c822867fce1a54cb25f9f4c6fd16940b629751e35efee351f92e41ace781a3` | `977bc8ea1aedbe15e697a157e18d34d09f1a3aa8e073fe39ad35a8bdbeaeb6de` | `d29a8fe937bbe095e4b903b2dae67dd0` |

## Reproducing every hash from the committed `.vk.rs` files

Run from the repository root to reproduce the `pk.bin` SHA-256 (`VERIFYINGKEY_PROVING_KEY_SHA256`), `vk.bin` SHA-256 (`ZOLANA_VK_SHA256`), circuit digest (`ZOLANA_CIRCUIT_DIGEST`), and `.vk.rs` file SHA-256 for every mainnet circuit:

```bash
python3 - << 'PY'
import glob, hashlib, re

for path in sorted(glob.glob("programs/vault/program/src/verifier/mainnet/*.vk.rs")):
    text = open(path, "r", encoding="utf-8").read()
    pk_arr = re.search(r"VERIFYINGKEY_PROVING_KEY_SHA256:\s*\[u8;\s*32\]\s*=\s*\[([^\]]+)\]", text).group(1)
    pk_hex = bytes(int(x.strip().removesuffix("u8")) for x in pk_arr.split(",")).hex()
    vk_hex = re.search(r'ZOLANA_VK_SHA256:\s*&str\s*=\s*"([0-9a-f]{64})"', text).group(1)
    digest = re.search(r'ZOLANA_CIRCUIT_DIGEST:\s*&str\s*=\s*"([0-9a-f]+)"', text).group(1)
    file_hex = hashlib.sha256(open(path, "rb").read()).hexdigest()
    name = path.split("/")[-1].removesuffix(".vk.rs")
    print(f"{name:16s} | pk.bin={pk_hex} | vk.bin={vk_hex} | digest={digest} | vk.rs={file_hex}")
PY
```

Or check the `.vk.rs` file hashes directly with `shasum`:

```bash
shasum -a 256 programs/vault/program/src/verifier/mainnet/*.vk.rs
```
