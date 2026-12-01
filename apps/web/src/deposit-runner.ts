import { generateKeyPairSigner, lamports, address as toAddress, type Address } from "@solana/kit";
import { RelayClient, type B2Connection, type VaultConfig, type VaultRequest } from "b2-core";
import { Chain, entryAmounts, realClock, resumeDeposit, spreadOf, startDeposit, type DepositWallet, type Move, type MoveDeps, type MoveEvent, type Terms } from "b2-settlement-client";
import { CONFIG } from "./config.js";
import { AppError, messageFor } from "./messages.js";
import { parseDestination } from "./move-runner.js";
import { BusyRelay } from "./relay-busy.js";

/**
 * Private deposits into this wallet (b2-settlement-client deposit.ts): the
 * entry leg of "Send privately", its claim paying the wallet's own address.
 * The next index and the unfinished deposits live in the wallet's encrypted
 * store; a device restoring a wallet without that record finds deposits by
 * asking the entry market maker about indexes 0 to 19.
 */

const BUSY = messageFor("DEPOSIT_BUSY");
const PROBE = 20;
const SOL_1 = 1_000_000_000n;
const UNFINISHED = new Set(["locked", "funded", "authorized"]);

export type DepositStep = "waiting" | "received" | "done" | "returned";

export interface StoredDeposit {
  readonly index: number;
  readonly amount: string;
  readonly value: string;
  address: string;
  deadline: number;
  step: DepositStep;
  reason?: string;
  signature?: string;
}

export interface DepositRecord {
  next: number;
  deposits: StoredDeposit[];
}

export interface DepositRefundPrompt {
  readonly defaultAddress: string;
  readonly amount: string;
  readonly reason: "wrong-amount" | "expired";
}

export interface DepositView extends StoredDeposit {
  readonly busy?: string;
  readonly refundConfirm?: DepositRefundPrompt;
}

export interface DepositHost {
  connect(): Promise<B2Connection>;
  vault(): VaultConfig;
  relayFetch: typeof fetch;
  pool: NonNullable<MoveDeps["pool"]>;
  load(): Promise<string | undefined>;
  save(text: string): Promise<void>;
  emit(deposits: DepositView[]): void;
}

const sol = (lamportsValue: bigint) => {
  const whole = lamportsValue / SOL_1;
  const fraction = (lamportsValue % SOL_1).toString().padStart(9, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
};

function parseSol(text: string): bigint {
  const match = /^\s*(\d+)(?:\.(\d{1,9}))?\s*$/.exec(text);
  if (!match) throw new AppError("AMOUNT_INVALID", "Enter an amount in SOL.");
  return BigInt(match[1]!) * SOL_1 + BigInt((match[2] ?? "").padEnd(9, "0"));
}

export class DepositRunner {
  readonly #host: DepositHost;
  #wallet: DepositWallet | undefined;
  #record: DepositRecord | undefined;
  readonly #running = new Set<number>();
  readonly #busy = new Map<number, string>();
  readonly #refundPrompts = new Map<number, DepositRefundPrompt>();
  readonly #refundWaits = new Map<number, { resolve: (address: Address) => void; reject: (error: Error) => void }>();
  #terms: Promise<Terms> | undefined;

  constructor(host: DepositHost) {
    this.#host = host;
  }

  #mmFetch: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!CONFIG.entryMm || new URL(url).origin !== new URL(CONFIG.entryMm).origin) return Promise.reject(new Error("refusing a request to an origin the app does not use"));
    return fetch(input, init);
  };

  async #deps(index: number): Promise<MoveDeps> {
    const conn = await this.#host.connect();
    return {
      entryConn: conn,
      exitConn: conn,
      config: this.#host.vault(),
      relay: new BusyRelay(new RelayClient(CONFIG.relayUrl, this.#host.relayFetch)),
      fetch: this.#mmFetch,
      clock: realClock,
      pollMs: 1_000,
      pool: this.#host.pool,
      onEvent: (event) => this.#onEvent(index, event),
      onError: () => this.#setBusy(index, BUSY),
      confirmRefund: (info) =>
        new Promise<Address>((resolve, reject) => {
          this.#refundWaits.set(index, { resolve, reject });
          this.#refundPrompts.set(index, { defaultAddress: info.defaultAddress ?? "", amount: sol(info.amount), reason: info.reason });
          this.#publish();
        }),
    };
  }

  #setBusy(index: number, message: string | undefined): void {
    if (message) this.#busy.set(index, message);
    else this.#busy.delete(index);
    this.#publish();
  }

  #publish(): void {
    this.#host.emit(this.views());
  }

  views(): DepositView[] {
    return (this.#record?.deposits ?? []).map((deposit) => ({
      ...deposit,
      ...(this.#busy.has(deposit.index) ? { busy: this.#busy.get(deposit.index)! } : {}),
      ...(this.#refundPrompts.has(deposit.index) ? { refundConfirm: this.#refundPrompts.get(deposit.index)! } : {}),
    }));
  }

  async #save(): Promise<void> {
    if (this.#record) await this.#host.save(JSON.stringify(this.#record));
    this.#publish();
  }

  #onEvent(index: number, event: MoveEvent): void {
    const deposit = this.#record?.deposits.find((entry) => entry.index === index);
    if (!deposit) return;
    this.#busy.delete(index);
    if (event.type === "deposit-seen" && deposit.step === "waiting") deposit.step = "received";
    else if (event.type === "private") {
      if (event.signature) deposit.signature = event.signature;
      deposit.step = "done";
    } else if (event.type === "entry-refunded") {
      this.#refundPrompts.delete(index);
      deposit.step = "returned";
      deposit.reason = event.reason === "wrong-amount" ? "The amount sent was not the exact amount asked for." : "The deposit did not arrive before the deadline.";
    } else return;
    void this.#save();
  }

  /** The wallet opened: its deposit seed and address; unfinished deposits continue. */
  async open(wallet: { seed: Uint8Array; request: VaultRequest; credited(signature: string): Promise<boolean>; fresh?: boolean }): Promise<void> {
    if (this.#wallet && this.#wallet.seed !== wallet.seed) this.#wallet.seed.fill(0);
    const signatures = new Map<number, string>();
    this.#wallet = wallet;
    const text = await this.#host.load();
    this.#record = text ? (JSON.parse(text) as DepositRecord) : undefined;
    const toRecover: { index: number; move: Move }[] = [];
    if (!this.#record) {
      this.#record = { next: 0, deposits: [] };
      if (CONFIG.entryMm && !wallet.fresh) {
        for (let index = 0; index < PROBE; index++) {
          const found = await resumeDeposit({ wallet: this.#depositWallet(signatures, index), entryMm: CONFIG.entryMm, index }, await this.#deps(index)).catch(() => undefined);
          if (!found) continue;
          this.#record.next = index + 1;
          const terms = await this.#readTerms().catch(() => undefined);
          const value = entryAmounts(found.amount, terms ? spreadOf(terms) : undefined).value;
          if (UNFINISHED.has(found.state)) {
            this.#record.deposits.push({
              index,
              amount: found.amount.toString(),
              value: value.toString(),
              address: found.address,
              deadline: found.deadline,
              step: found.state === "locked" ? "waiting" : "received",
              ...(found.claimSignature ? { signature: found.claimSignature } : {}),
            });
          } else if (found.state === "swept") {
            this.#record.deposits.push({
              index,
              amount: found.amount.toString(),
              value: value.toString(),
              address: found.address,
              deadline: 0,
              step: "done",
              ...(found.claimSignature ? { signature: found.claimSignature } : {}),
            });
            if (!found.claimSignature) toRecover.push({ index, move: found.move });
          }
        }
      }
      await this.#save();
    }
    this.#publish();
    for (const deposit of this.#record.deposits) {
      if (deposit.step === "waiting" || deposit.step === "received") void this.#run(deposit.index);
    }
    // Recover claim signatures for already-completed deposits discovered on a restored device.
    for (const item of toRecover) void this.#recoverClaimSignature(item.index, item.move, signatures);
  }

  async #recoverClaimSignature(index: number, move: Move, signatures: Map<number, string>): Promise<void> {
    if (!this.#wallet) return;
    try {
      const result = await move.runEntry();
      const deposit = this.#record?.deposits.find((entry) => entry.index === index);
      if (!deposit) return;
      const signature = move.claimSignature ?? signatures.get(index);
      if (result === "credited" && signature && !deposit.signature) {
        deposit.signature = signature;
        await this.#save();
      }
    } catch {
      // Best-effort metadata recovery; private balance is already credited.
    }
  }

  close(): void {
    this.#wallet?.seed.fill(0);
    this.#wallet = undefined;
    this.#record = undefined;
    this.#busy.clear();
    this.#refundPrompts.clear();
    for (const wait of this.#refundWaits.values()) wait.reject(new Error("wallet locked"));
    this.#refundWaits.clear();
  }

  #depositWallet(signatures: Map<number, string>, index: number): DepositWallet {
    const wallet = this.#wallet!;
    return {
      seed: wallet.seed,
      request: wallet.request,
      credited: async (signature) => {
        const yes = wallet.credited ? await wallet.credited(signature) : true;
        if (yes) signatures.set(index, signature);
        return yes;
      },
    };
  }

  /** Runs deposit `index` to its end, retrying with backoff while the market maker or the relay is busy. */
  async #run(index: number, started?: Move): Promise<void> {
    if (this.#running.has(index) || !this.#wallet) return;
    this.#running.add(index);
    const signatures = new Map<number, string>();
    try {
      for (let attempt = 0; this.#wallet; attempt++) {
        try {
          const resumed = started ? undefined : await resumeDeposit({ wallet: this.#depositWallet(signatures, index), entryMm: CONFIG.entryMm, index }, await this.#deps(index));
          const move = started ?? resumed?.move;
          started = undefined;
          if (!move) throw new Error("the market maker does not know this deposit yet");
          const deposit = this.#record?.deposits.find((entry) => entry.index === index);
          if (deposit && resumed?.address && !deposit.address) {
            deposit.address = resumed.address;
            if (resumed.deadline && !deposit.deadline) deposit.deadline = resumed.deadline;
            await this.#save();
          }
          const result = await move.runEntry();
          if (deposit) {
            if (result === "credited") {
              deposit.step = "done";
              const signature = move.claimSignature ?? signatures.get(index) ?? resumed?.claimSignature;
              if (signature) deposit.signature = signature;
            } else deposit.step = "returned";
            this.#busy.delete(index);
            this.#refundPrompts.delete(index);
            await this.#save();
          }
          return;
        } catch {
          if (!this.#wallet) return;
          this.#setBusy(index, BUSY);
          await new Promise((resolve) => setTimeout(resolve, Math.min(30_000, 2_000 * 2 ** Math.min(attempt, 4))));
        }
      }
    } finally {
      this.#running.delete(index);
    }
  }

  #readTerms(): Promise<Terms> {
    this.#terms ??= this.#mmFetch(`${CONFIG.entryMm}/config`, { method: "GET" }).then(async (response) => {
      if (!response.ok) throw new Error("no config");
      return (await response.json()) as Terms;
    });
    this.#terms.catch(() => (this.#terms = undefined));
    return this.#terms;
  }

  /** The entry market maker's limits and, for `amountText`, what the wallet gets and the fee. */
  async quote(amountText: string): Promise<{ min: string; max: string; get?: string; fee?: string; message?: string; localnet: boolean }> {
    const localnet = CONFIG.network === "localnet";
    if (!CONFIG.entryMm) throw new AppError("DEPOSIT_BUSY", BUSY);
    try {
      const terms = await this.#readTerms();
      const [min, max] = [BigInt(terms.minMoveLamports), BigInt(terms.maxMoveLamports)];
      const limits = { min: sol(min), max: sol(max), localnet };
      if (!amountText.trim()) return limits;
      const amount = parseSol(amountText);
      if (amount < min || amount > max) return { ...limits, message: `Enter between ${sol(min)} and ${sol(max)} SOL.` };
      const { spread, value } = entryAmounts(amount, spreadOf(terms));
      return { ...limits, get: sol(value), fee: sol(spread) };
    } catch (error) {
      if (error instanceof AppError) return { min: "", max: "", message: error.message, localnet };
      throw new AppError("DEPOSIT_BUSY", BUSY);
    }
  }

  async start(amountText: string): Promise<DepositView> {
    if (!this.#wallet || !this.#record) throw new AppError("LOCKED", messageFor("LOCKED"));
    const terms = await this.#readTerms().catch(() => {
      throw new AppError("DEPOSIT_BUSY", BUSY);
    });
    const amount = parseSol(amountText);
    if (amount < BigInt(terms.minMoveLamports) || amount > BigInt(terms.maxMoveLamports)) throw new AppError("AMOUNT_INVALID", `Enter between ${sol(BigInt(terms.minMoveLamports))} and ${sol(BigInt(terms.maxMoveLamports))} SOL.`);
    const index = this.#record.next;
    this.#record.next = index + 1;
    await this.#save();
    const signatures = new Map<number, string>();
    let started;
    try {
      started = await startDeposit({ amount, wallet: this.#depositWallet(signatures, index), entryMm: CONFIG.entryMm, index }, await this.#deps(index));
    } catch {
      throw new AppError("DEPOSIT_BUSY", BUSY);
    }
    const deposit: StoredDeposit = { index, amount: amount.toString(), value: entryAmounts(amount, spreadOf(terms)).value.toString(), address: started.depositAddress, deadline: started.deadline, step: "waiting" };
    this.#record.deposits.push(deposit);
    await this.#save();
    void this.#runStarted(index, started.move, signatures);
    return deposit;
  }

  /** Confirms or changes the refund address for deposit `index`. */
  confirmRefund(index: number, addressText: string): null {
    const wait = this.#refundWaits.get(index);
    if (!wait) throw new AppError("DEPOSIT_BUSY", BUSY);
    const address = parseDestination(addressText, CONFIG.vaultProgramId);
    this.#refundWaits.delete(index);
    this.#refundPrompts.delete(index);
    this.#publish();
    wait.resolve(address);
    return null;
  }

  async #runStarted(index: number, move: Move, signatures: Map<number, string>): Promise<void> {
    try {
      const result = await move.runEntry();
      const deposit = this.#record?.deposits.find((entry) => entry.index === index);
      if (!deposit) return;
      deposit.step = result === "credited" ? "done" : "returned";
      const signature = move.claimSignature ?? signatures.get(index);
      if (signature) deposit.signature = signature;
      this.#refundPrompts.delete(index);
      await this.#save();
    } catch {
      void this.#run(index);
    }
  }

  /** Signatures of the claims that credited this wallet: activity shows them as "Added privately". */
  claimSignatures(): Set<string> {
    return new Set((this.#record?.deposits ?? []).flatMap((deposit) => (deposit.signature ? [deposit.signature] : [])));
  }

  /** Localnet: pays the newest waiting deposit its exact amount from a fresh, airdropped key. */
  async pay(): Promise<null> {
    if (CONFIG.network !== "localnet") throw new AppError("FORBIDDEN", "Not allowed.");
    const deposit = [...(this.#record?.deposits ?? [])].reverse().find((entry) => entry.step === "waiting" && entry.address);
    if (!deposit) throw new AppError("DEPOSIT_BUSY", BUSY);
    const conn = await this.#host.connect();
    const signer = await generateKeyPairSigner();
    await conn.client.confirmTransaction(await conn.client.solanaRpc.requestAirdrop(signer.address, lamports(BigInt(deposit.amount) + SOL_1)).send());
    await new Chain(conn, this.#host.vault()).transfer(signer, toAddress(deposit.address), BigInt(deposit.amount));
    return null;
  }
}
