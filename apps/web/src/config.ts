/** A file the app checks by sha256 before it starts: served from the app's own origin. */
export interface PinnedFile {
  readonly label: string;
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

/** What `scripts/build.ts` fixes at build time (`__B2_WEB__`). */
export interface WebConfig {
  readonly network: "localnet" | "mainnet-beta";
  readonly version: string;
  /** mainnet-beta: what `getGenesisHash` must return, for the default RPC and the user's own. */
  readonly genesisHash: string | null;
  /** The RPC used until the user sets their own in Settings. */
  readonly defaultRpcUrl: string;
  readonly relayUrl: string;
  readonly vaultProgramId: string;
  readonly vaultState: string | null;
  /** The vault program runs vault_universal (mainnet after the S5c upgrade, and localnet). */
  readonly vaultUniversal: boolean;
  /** The least time between two RPC requests (a non-loopback RPC). */
  readonly rpcIntervalMs: number;
  readonly vault: readonly { readonly circuit: string; readonly xbc: PinnedFile; readonly pk: PinnedFile; readonly vk: PinnedFile }[];
  readonly vaultWasmSha256: string;
  /** The pool prover's runtimes, by the sha256 its package's manifest pins. */
  readonly poolRuntime: { readonly single: string; readonly threads: string };
  readonly poolRuntimeBytes: { readonly single: number; readonly threads: number };
  /** The zopro keys: `<poolKeyBase><name>.zopro`. */
  readonly poolKeyBase: string;
  readonly poolKeys: readonly PinnedFile[];
  /** The pool SDK's Poseidon WebAssembly, at the fixed names it loads. */
  readonly hasher: readonly PinnedFile[];
  /**
   * The release's tree snapshot (gzip-compressed web snapshot), in parts under
   * the host's per-file limit; the whole is checked too. `transactions`: its
   * listing's length, for the estimate of a full replay.
   */
  readonly snapshot: { readonly sha256: string; readonly bytes: number; readonly transactions: number; readonly parts: readonly PinnedFile[] } | null;
  /**
   * The same cut as a version 2 snapshot (b2-core websnapshot2.ts): the tree
   * state (listing and built trees) and the scan data in parts by listing
   * position [from, to), each gzip-compressed and pinned. The app loads it
   * first and falls back to `snapshot` when it is refused.
   */
  readonly snapshotV2: { readonly listed: number; readonly core: PinnedFile; readonly parts: readonly (PinnedFile & { readonly from: number; readonly to: number })[] } | null;
  /** Localnet: the Send privately screen. Off on mainnet unless B2_SEND_PRIVATELY=1. */
  readonly sendPrivately: boolean;
  /** Send privately's exit-side RPC (B2_WEB_RPC_URL_EXIT); empty when the flag is off on mainnet. */
  readonly exitRpcUrl: string;
  readonly entryMm: string;
  readonly exitMm: string;
  /** The settlement client's move limits (lamports, decimal strings), for the form before the engine loads. */
  readonly moveLimits: { readonly min: string; readonly max: string };
  /** Off by default (`B2_CONNECT_WALLET=1` enables it for tests): Wallet Standard signature derivation. */
  readonly connectWallet: boolean;
  /** True only in localnet and test builds; production builds keep the worker bridge in module scope. */
  readonly exposeBridge: boolean;
}

declare const __B2_WEB__: WebConfig;

export const CONFIG: WebConfig = __B2_WEB__;
export const MAINNET = CONFIG.network === "mainnet-beta";
/** b2-core wants an indexer and a prover endpoint: the app never sends the indexer a request, and the prover URL is answered in the page. */
export const INDEXER_URL = "http://127.0.0.1:8784";
export const PROVER_URL = "http://127.0.0.1:3001";
