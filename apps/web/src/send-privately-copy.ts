// Every line of the "Send privately" form's privacy options and info popovers.
// Fee numbers are never written here: they come from the market makers' quotes.

export type Level = "fast" | "standard" | "maximum";

export const LEVELS: readonly Level[] = ["fast", "standard", "maximum"];

export interface LevelCopy {
  readonly name: string;
  readonly line: string;
  readonly time: string;
  /** Bars of the privacy meter that are filled. */
  readonly meter: 1 | 2 | 3;
  readonly how: string;
  readonly privacy: string;
}

export const LEVEL_COPY: Readonly<Record<Level, LevelCopy>> = {
  fast: {
    name: "Fast",
    line: "1–2 parts. Basic privacy.",
    time: "minutes",
    meter: 1,
    how: "Your payment is swapped into a private B2 balance. A market maker then pays the receiver right away, in 1–2 parts, from its own wallets. On chain, both ends look like ordinary transfers.",
    privacy: "Basic. The payout follows your payment within minutes, so similar amounts and times can still be matched.",
  },
  standard: {
    name: "Standard",
    line: "2–4 parts. Good privacy. Keep this tab open.",
    time: "20–90 min",
    meter: 2,
    how: "Same swap in and out, but the payout is split into 2–4 parts of different sizes, sent at random times over 20–90 minutes. Each part is its own swap, so this tab must stay open. If you close it, delivery pauses and continues when you return.",
    privacy: "Good. Split amounts and random delays make your payment much harder to match to the payouts.",
  },
  maximum: {
    name: "Maximum",
    line: "3–4 parts. High privacy. Open B2 at each delivery time.",
    time: "1–3 days",
    meter: 3,
    how: "Same swap in and out, but the payout is split into 3–4 parts sent at random times over 1–3 days. Open B2 at each delivery time; your funds wait safely as a private balance in between.",
    privacy: "High. Long, random gaps hide your payment among everything else that happens on Solana in those days.",
  },
};

export const RECOMMENDED: Level = "standard";
export const RECOMMENDED_TAG = "Recommended";

export const HEADINGS = { how: "How it works", privacy: "Privacy", fees: "Fees" } as const;

export const feeRatesLine = (rates: { total: string; b2: string; mm: string }) => `${rates.total}% of the amount: ${rates.b2}% B2 protocol fee and ${rates.mm}% market maker spread.`;
export const FEE_MINIMUM_LINE = "Small transfers pay a minimum per part, so more parts can cost slightly more.";
export const FEE_NETWORK_LINE = "Network fees are included.";
export const feeTransferLine = (quote: { fees: string; receiver: string }) => `This transfer: ${quote.fees} SOL in fees, receiver gets ${quote.receiver} SOL.`;
export const FEE_RATES_LOADING = "Reading the market makers' fees…";

export const BREAKDOWN = { title: "Fee breakdown", b2: "B2 protocol fee", entry: "Entry market maker spread", exit: "Exit market maker spread", total: "Total" } as const;

export const infoLabel = (name: string) => `How ${name} works`;

export const FORM = {
  subtitle: "Pay from any wallet. No account, no wallet connection.",
  limits: (min: string, max: string) => `Min ${min} SOL · Max ${max} SOL`,
  amountMissing: "Enter an amount in SOL.",
  amountFormat: "Use digits and one point, like 0.25.",
  amountDecimals: "Use at most 4 digits after the point.",
  amountMin: (min: string) => `The minimum is ${min} SOL.`,
  amountMax: (max: string) => `The maximum is ${max} SOL.`,
  /** The market makers' hourly cap is reached: they publish a maximum under the minimum. */
  busy: "Try again in a few minutes.",
  addressInvalid: "That is not a Solana address.",
  addressHint: "Solana address or B2 address",
  addressProgram: "That address is a known program.",
  b2Note: "Strongest privacy: the recipient's address never appears on-chain.",
  quoteParts: (parts: number, fees: string) => `in ${parts} ${parts === 1 ? "part" : "parts"} · fees ${fees} SOL`,
  quoteDirect: (fees: string) => `Direct to B2 wallet · fee ${fees} SOL`,
  preparing: "Preparing…",
  submit: "Get deposit address",
} as const;

/** Program addresses a receiving wallet may not be. */
export const KNOWN_PROGRAMS: ReadonlySet<string> = new Set([
  "11111111111111111111111111111111",
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
  "ComputeBudget111111111111111111111111111111",
  "Vote111111111111111111111111111111111111111",
  "Stake11111111111111111111111111111111111111",
  "Config1111111111111111111111111111111111111",
  "BPFLoaderUpgradeab1e11111111111111111111111",
  "Ed25519SigVerify111111111111111111111111111",
  "KeccakSecp256k11111111111111111111111111111",
  "ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW",
  "regy3WAeRXMYuMYxr5iK3Bf9Arr3PcxGxyzAddbiqDQ",
]);
