import { B2Error, type RelayClient, type RelayInfo, type TransactionSubmitter } from "b2-core";
import { AppError } from "./messages.js";

export const RELAY_BUSY_MESSAGE = "The relay is busy right now. Please try again in a few minutes.";
/** The wait before the one automatic retry. */
const RETRY_AFTER_MS = 2000;

/** The relay's stopgap refusals: too many submissions from here (429), or out of funds or daily budget (503). */
const busy = (error: unknown) => error instanceof B2Error && (error.details?.["status"] === 429 || error.details?.["status"] === 503);

/**
 * The relay, retried once when it is busy; a second refusal is `RELAY_BUSY`
 * with the busy message. A refusal is answered before anything is sent, so
 * nothing is pending and the wallet's state stays as it was.
 */
export class BusyRelay implements TransactionSubmitter {
  readonly #relay: RelayClient;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(relay: RelayClient, options: { sleep?: (ms: number) => Promise<void> } = {}) {
    this.#relay = relay;
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  info(): Promise<RelayInfo> {
    return this.#relay.info();
  }

  async submit(transactionBase64: string): ReturnType<TransactionSubmitter["submit"]> {
    try {
      return await this.#relay.submit(transactionBase64);
    } catch (error) {
      if (!busy(error)) throw error;
    }
    await this.#sleep(RETRY_AFTER_MS);
    try {
      return await this.#relay.submit(transactionBase64);
    } catch (error) {
      throw busy(error) ? new AppError("RELAY_BUSY", RELAY_BUSY_MESSAGE) : error;
    }
  }
}
