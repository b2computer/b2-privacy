import { address, assertIsSignature, type Address, type Signature } from "@solana/kit";
import { B2Error, type B2ErrorCode } from "./errors.js";

/** The error codes of the relay's `POST /v1/submit`. */
export const RELAY_ERROR_CODES = ["BAD_TX", "NOT_ALLOWED", "TOO_EXPENSIVE", "RATE_LIMITED", "BUDGET_EXHAUSTED", "SEND_FAILED"] as const;
export type RelayErrorCode = (typeof RELAY_ERROR_CODES)[number];

export interface RelayInfo {
  /** The account the relay signs and pays fees as. */
  readonly feePayer: Address;
  /** The most a transaction may cost the relay (fees and rent), in lamports. */
  readonly maxCostLamports: bigint;
}

/** Hands a serialized, unsigned transaction to whoever pays its fee; returns its signature. */
export interface TransactionSubmitter {
  submit(transactionBase64: string): Promise<Signature>;
}

/** The relay's stopgap limits (429 rate_limited, 503 relay_unavailable), as the codes the apps already know. */
const LIMIT_CODES: Readonly<Record<string, RelayErrorCode>> = { rate_limited: "RATE_LIMITED", relay_unavailable: "BUDGET_EXHAUSTED" };

const unavailable = (message: string, cause?: unknown) =>
  new B2Error("RELAY_UNAVAILABLE", "network", message, { ...(cause === undefined ? {} : { cause }), details: { included: false } });

/**
 * The fee relay of the mainnet build: `GET /v1/info` names its fee payer;
 * `POST /v1/submit` takes a transaction whose fee payer that is, with no
 * signatures, signs it as fee payer, sends it and returns its signature.
 * Its error codes surface as `RELAY_<CODE>`.
 */
export class RelayClient implements TransactionSubmitter {
  readonly #base: string;
  readonly #fetch: typeof fetch;

  constructor(url: string, fetchImpl: typeof fetch = globalThis.fetch) {
    this.#base = url.replace(/\/+$/, "");
    this.#fetch = fetchImpl;
  }

  async info(): Promise<RelayInfo> {
    let body: { feePayer?: unknown; maxCostLamports?: unknown };
    try {
      const response = await this.#fetch(`${this.#base}/v1/info`, { method: "GET" });
      if (!response.ok) throw new Error(`status ${response.status}`);
      body = (await response.json()) as typeof body;
    } catch (cause) {
      throw unavailable("the relay did not answer /v1/info", cause);
    }
    if (typeof body.feePayer !== "string" || !Number.isSafeInteger(body.maxCostLamports) || (body.maxCostLamports as number) < 0) {
      throw unavailable("the relay's /v1/info is not { feePayer, maxCostLamports }");
    }
    try {
      return { feePayer: address(body.feePayer), maxCostLamports: BigInt(body.maxCostLamports as number) };
    } catch (cause) {
      throw unavailable("the relay's fee payer is not an address", cause);
    }
  }

  async submit(transactionBase64: string): Promise<Signature> {
    let response: Response;
    let body: { signature?: unknown; error?: unknown };
    try {
      response = await this.#fetch(`${this.#base}/v1/submit`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ transaction: transactionBase64 }) });
      body = (await response.json()) as typeof body;
    } catch (cause) {
      throw unavailable("the relay did not answer /v1/submit", cause);
    }
    if (!response.ok) {
      const code = RELAY_ERROR_CODES.find((known) => known === body.error) ?? LIMIT_CODES[String(body.error)];
      if (!code) throw unavailable(`the relay answered ${response.status} without a known error code`);
      throw new B2Error(`RELAY_${code}` as B2ErrorCode, "network", `the relay refused the transaction: ${code}`, { details: { included: false, status: response.status } });
    }
    try {
      assertIsSignature(body.signature as string);
    } catch (cause) {
      throw unavailable("the relay's answer has no signature", cause);
    }
    return body.signature as Signature;
  }
}
