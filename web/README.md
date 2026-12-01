# web (browser test harness)

Status: **test harness.** The user-facing web wallet lives in [`apps/web/`](../apps/web/).

This top-level `web/` directory is a minimal Vite test harness built by `scripts/build-web.sh` and exercised by `pnpm test:quick` (`build-web`) and `tests/localnet/milestone9.test.ts`. It stays in the repository because building it compiles `programs/vault/prover-wasm` to WebAssembly and catches any Node-only API imported by `b2-core` that `web/src/shims/node.ts` does not shim.
