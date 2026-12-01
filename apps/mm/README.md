# b2-mm: SKAS (split-key atomic settlement) market maker

One codebase, `MM_ROLE` = `entry`, `exit` or `both`. It trades public SOL for
private B2 notes through S1 lock notes, using b2-core's wallet for its private
balance and proofs. Sessions live in SQLite (`MM_DB`), each record sealed with
AES-256-GCM (`MM_DB_KEY`), so a restart, even after SIGKILL, continues without
paying twice: every step that moves funds records its intent beforehand.

API (JSON, idempotent per 32-byte session id, which is also the DLEQ context):
`POST /quote`, `POST /session`, `POST /lock`, `POST /funded`, `POST /authorize`,
`GET /status?session=`, `GET /config` (public terms: spread, minimum spread,
protocol fee, move limits, deadlines) and `GET /health` (role, inventory
enough or low, last watcher round). Per-address rate limits (salted hashes),
a move cap and an in-flight cap at quote time, retention of finished sessions,
random delays before sweeps.

On a server, `MM_CHAIN_CACHE_DIR` keeps the public chain data across restarts and `MM_SNAPSHOT_FILE` (the
web snapshot) seeds an empty one, so no start replays the pool from its earliest transaction.

Every variable: `env.reference`. Image: `Dockerfile` (the market maker, the vault helper built
`--features mainnet`, the pinned pool prover and its keys). Tools, run with a stopped market maker's settings:
`src/keygen.ts`, `src/shield.ts` (entry inventory, at most 1 SOL per deposit), `src/sweep-now.ts` (one
session's sweep due now); `src/fee-check.ts` (exit, read-only: each claim paid the treasury the quoted fee). Tests: `tests/localnet/s3.test.ts`, `tests/localnet/s5a.test.ts`,
`tests/localnet/s5c-mm.test.ts`.
