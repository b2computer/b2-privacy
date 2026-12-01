import "./prelude.js";
import { createKeyPairSignerFromBytes, type TransactionSigner } from "@solana/kit";
import {
  B2Keys,
  B2Wallet,
  DEFAULT_VAULT_CONFIG,
  LOCALNET_ENDPOINTS,
  ShieldedAccount,
  connect,
  decodeVaultPayee,
  mirrorFor,
  prepareVaultDeposit,
  sendPreparedVault,
  type B2Connection,
  type FoundVaultUtxo,
  type PreparedVaultTransaction,
  type VaultConfig,
} from "b2-core";
import { decode, encode } from "cborg";
import { WASM_ARTIFACTS, ensureCircuit, initWasm, wasmCall, wasmMemoryBytes, wasmTransport, type CircuitName } from "./host.js";
import { IndexedDbStateStore, IndexedDbTransactionCache, idbClear, idbCount, idbPutAll } from "./storage.js";

/**
 * The test page's interface for Playwright: no user interface, one function
 * per step. Values cross as JSON: bytes as base64, amounts as decimal strings.
 */

const b64 = {
  encode: (bytes: Uint8Array) => btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join("")),
  decode: (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0)),
};

/** Every prove request the vault helper received in this page, for the measurements. */
const proveRequests: { circuit: string; request: string }[] = [];
const recordingTransport = async (request: Uint8Array): Promise<Uint8Array> => {
  const { op, body } = decode(request) as { op: string; body: { circuit?: string } };
  if (op === "prove") proveRequests.push({ circuit: body.circuit ?? "?", request: b64.encode(request) });
  return wasmTransport(request);
};

const cache = new IndexedDbTransactionCache();
const config: VaultConfig = Object.freeze({ ...DEFAULT_VAULT_CONFIG, artifacts: { ...WASM_ARTIFACTS, transport: recordingTransport }, transactionCache: cache });
const wallets = new Map<string, B2Wallet>();
let conn: B2Connection | undefined;
let sponsor: TransactionSigner | undefined;

async function connection(): Promise<B2Connection> {
  conn ??= await connect({ endpoints: LOCALNET_ENDPOINTS });
  return conn;
}

function wallet(name: string): B2Wallet {
  const found = wallets.get(name);
  if (!found) throw new Error(`no wallet ${name}`);
  return found;
}

const amounts = (entries: readonly { asset: string; amount: bigint }[]) => entries.map((entry) => ({ asset: entry.asset, amount: entry.amount.toString() }));

async function sent(prepared: PreparedVaultTransaction): Promise<Record<string, unknown>> {
  const result = await sendPreparedVault(await connection(), prepared);
  return {
    signature: result.signature,
    slot: result.slot.toString(),
    circuit: prepared.built.vaultCircuit,
    programProveMs: prepared.built.programProveMs,
    sppProveMs: prepared.built.sppProveMs,
    wasmMemoryBytes: wasmMemoryBytes(),
  };
}

/** Unspent vault UTXOs of one asset, smallest first. */
async function coins(name: string): Promise<FoundVaultUtxo[]> {
  return (await wallet(name).vaultUtxos()).filter((utxo) => !utxo.spent && utxo.amount > 0n).sort((a, b) => (a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : 0));
}

const api = {
  async init() {
    const started = performance.now();
    await initWasm();
    return {
      wasmInitMs: performance.now() - started,
      crossOriginIsolated: globalThis.crossOriginIsolated === true,
      sharedArrayBuffer: typeof SharedArrayBuffer === "function",
      hardwareConcurrency: navigator.hardwareConcurrency,
      userAgent: navigator.userAgent,
    };
  },

  /** Empties the page's IndexedDB stores. */
  async reset(stores: readonly ("transactions" | "state" | "files")[] = ["transactions", "state"]) {
    for (const store of stores) await idbClear(store);
    wallets.clear();
  },

  async counts() {
    return { transactions: await idbCount("transactions"), state: await idbCount("state"), files: await idbCount("files") };
  },

  /** One request to the WebAssembly build, timed: the same bytes the native binary takes on stdin. */
  async call(request: string) {
    await initWasm();
    const started = performance.now();
    const response = wasmCall(b64.decode(request));
    return { response: b64.encode(response), ms: performance.now() - started, wasmMemoryBytes: wasmMemoryBytes() };
  },

  /** A recorded prove request, timed, after loading its circuit's artifacts. */
  async prove(request: string, circuit: CircuitName) {
    const loadStarted = performance.now();
    await ensureCircuit(circuit);
    const loadMs = performance.now() - loadStarted;
    const before = wasmMemoryBytes();
    const started = performance.now();
    const response = decode(wasmCall(b64.decode(request))) as { error?: unknown; proveMs?: number };
    return { ok: response.error === undefined, error: response.error ?? null, ms: performance.now() - started, proveMs: response.proveMs ?? null, loadMs, wasmMemoryBefore: before, wasmMemoryBytes: wasmMemoryBytes() };
  },

  proveRequests() {
    return proveRequests.slice();
  },

  async setSponsor(secret: string) {
    sponsor = await createKeyPairSignerFromBytes(b64.decode(secret));
    return sponsor.address;
  },

  async open(name: string, mnemonic: string) {
    const started = performance.now();
    const opened = await B2Wallet.open({
      mnemonic,
      connection: await connection(),
      ...(sponsor ? { sponsor } : {}),
      store: new IndexedDbStateStore(name),
      vault: config,
      transactionCache: cache,
    });
    wallets.set(name, opened);
    return { address: await opened.address(), ms: performance.now() - started };
  },

  async balances(name: string) {
    const started = performance.now();
    const balances = await wallet(name).balances();
    return { balances: amounts(balances), ms: performance.now() - started };
  },

  /** Opens a wallet and reads its balance: from page start to a ready balance. */
  async ready(name: string, mnemonic: string) {
    const started = performance.now();
    await api.open(name, mnemonic);
    const { balances } = await api.balances(name);
    return { balances, ms: performance.now() - started, sincePageStart: performance.now() };
  },

  /**
   * A vault deposit from the depositor's main key: its pool notes come from
   * `state` (a serialized account the harness synced), so the page makes no
   * indexer call. Spends the note whose commitment is `note` (hex).
   */
  async deposit(input: { mnemonic: string; state: string; note: string; payee: string; amount: string }) {
    if (!sponsor) throw new Error("no sponsor");
    const keys = await B2Keys.fromMnemonic(input.mnemonic);
    try {
      const depositor = keys.mainKeypair();
      const account = ShieldedAccount.create(0, depositor, input.state);
      const note = account.walletUtxos().find((utxo) => Array.from(utxo.outputContext.hash, (byte) => byte.toString(16).padStart(2, "0")).join("") === input.note);
      if (!note) throw new Error(`the depositor's state has no unspent note ${input.note}`);
      const prepared = await prepareVaultDeposit({
        conn: await connection(),
        config,
        sponsor,
        depositor,
        inputs: [note],
        request: decodeVaultPayee(input.payee),
        amount: BigInt(input.amount),
        forbidden: [],
      });
      return await sent(prepared);
    } finally {
      keys.destroy();
    }
  },

  /** A transfer of `amount` to `payee` from `inputs` of the wallet's coins (the smallest that suffice). */
  async transfer(name: string, payee: string, amount: string, inputs: 1 | 2) {
    const available = await coins(name);
    const chosen = inputs === 1 ? [available.find((utxo) => utxo.amount >= BigInt(amount))!] : available.slice(0, 2);
    if (chosen.length !== inputs || chosen.some((utxo) => utxo === undefined)) throw new Error(`${name} has no ${inputs} coins for ${amount}`);
    const prepared = await wallet(name).prepareVaultTransfer(payee, BigInt(amount), { inputs: chosen });
    return { ...(await sent(prepared)), inputs: chosen.map((utxo) => utxo.amount.toString()) };
  },

  /** A release of `amount` from the wallet's largest coin to a fresh one-time key of its own. */
  async release(name: string, amount: string) {
    const [largest] = (await coins(name)).reverse();
    if (!largest) throw new Error(`${name} has no coin`);
    const prepared = await wallet(name).prepareVaultRelease(largest, { amount: BigInt(amount) });
    return sent(prepared);
  },

  /**
   * A synthetic snapshot from the page's own origin (a mirror request: a tree
   * account and its transactions): download, store every transaction in
   * IndexedDB, replay it all in the WebAssembly mirror against the account.
   */
  async importFixture(url: string) {
    await initWasm();
    const started = performance.now();
    const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
    const fetched = performance.now();
    const request = decode(bytes) as { body: { transactions: unknown[] } };
    await idbPutAll("transactions", request.body.transactions.map((tx, index) => [`synthetic/${index}`, encode(tx)] as const));
    const stored = performance.now();
    const response = decode(wasmCall(bytes)) as { status?: string; error?: { message: string } };
    const replayed = performance.now();
    return {
      bytes: bytes.length,
      transactions: request.body.transactions.length,
      fetchMs: fetched - started,
      storeMs: stored - fetched,
      replayMs: replayed - stored,
      totalMs: replayed - started,
      status: response.status ?? `error: ${response.error?.message ?? "?"}`,
      wasmMemoryBytes: wasmMemoryBytes(),
    };
  },

  /** Builds the tree mirror from what IndexedDB holds (empty after `reset`): listing, every tree transaction, the account. */
  async mirrorBuild() {
    const started = performance.now();
    const state = await mirrorFor(await connection(), config.artifacts, cache).sync();
    return { ms: performance.now() - started, status: state.status, fetched: state.fetched ?? null, transactions: await idbCount("transactions"), wasmMemoryBytes: wasmMemoryBytes() };
  },
};

declare global {
  interface Window {
    b2: typeof api;
  }
}
window.b2 = api;
document.title = "b2 test page";
