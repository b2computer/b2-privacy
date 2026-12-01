/**
 * "Continue with Phantom / Solflare / Backpack": the Wallet Standard's
 * registration events, read without a library or an external script. The
 * wallet signs one fixed message (never a transaction); the B2 seed is
 * HKDF-SHA256 of that signature. The connected account is used only to ask
 * for the signature: never sent anywhere, never stored.
 */
export const SIGN_MESSAGE = "B2 Privacy: derive my private wallet. Only sign this on app.b2privacy.org. Version 1.";
const SALT = "b2/wallet-from-signature/v1";

interface StandardAccount {
  readonly chains?: readonly string[];
}
interface StandardWallet {
  readonly name: string;
  readonly chains: readonly string[];
  readonly features: Record<string, unknown>;
}
type Connect = { connect(input?: { silent?: boolean }): Promise<{ accounts: readonly StandardAccount[] }> };
type SignMessage = { signMessage(...inputs: { account: StandardAccount; message: Uint8Array }[]): Promise<readonly { signature: Uint8Array }[]> };
type Disconnect = { disconnect(): Promise<void> };

const wallets: StandardWallet[] = [];
const listeners = new Set<() => void>();

function register(...added: StandardWallet[]): () => void {
  for (const wallet of added) if (!wallets.includes(wallet)) wallets.push(wallet);
  for (const listener of listeners) listener();
  return () => {
    for (const wallet of added) wallets.splice(wallets.indexOf(wallet), 1);
    for (const listener of listeners) listener();
  };
}

/** Listens for wallets and asks the ones already loaded to register (the standard's app side). */
export function watchWallets(): void {
  const api = Object.freeze({ register });
  window.addEventListener("wallet-standard:register-wallet", (event) => {
    try {
      (event as CustomEvent<(api: { register: typeof register }) => void>).detail(api);
    } catch {
      // a wallet's own error
    }
  });
  try {
    window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: api }));
  } catch {
    // a wallet's own error
  }
}

const usable = (wallet: StandardWallet) => wallet.chains.some((chain) => chain.startsWith("solana:")) && "standard:connect" in wallet.features && "solana:signMessage" in wallet.features;

export function walletNames(): string[] {
  return [...new Set(wallets.filter(usable).map((wallet) => wallet.name))];
}

export function onWallets(listener: () => void): void {
  listeners.add(listener);
}

export class NotDeterministic extends Error {}

/** Connects, asks for the signature twice, and returns the seed only if both are the same. */
export async function seedFrom(name: string): Promise<Uint8Array> {
  const wallet = wallets.find((entry) => entry.name === name && usable(entry));
  if (!wallet) throw new Error("that wallet is not available");
  const { accounts } = await (wallet.features["standard:connect"] as Connect).connect();
  const account = accounts.find((entry) => entry.chains?.some((chain) => chain.startsWith("solana:"))) ?? accounts[0];
  if (!account) throw new Error("the wallet shared no account");
  const message = new TextEncoder().encode(SIGN_MESSAGE);
  const sign = async () => {
    const [signed] = await (wallet.features["solana:signMessage"] as SignMessage).signMessage({ account, message });
    if (!signed) throw new Error("the wallet did not sign");
    return new Uint8Array(signed.signature);
  };
  try {
    const first = await sign();
    const second = await sign();
    const same = first.length === second.length && first.every((byte, index) => byte === second[index]);
    second.fill(0);
    if (!same) {
      first.fill(0);
      throw new NotDeterministic("the wallet's signatures differ");
    }
    const key = await crypto.subtle.importKey("raw", first as BufferSource, "HKDF", false, ["deriveBits"]);
    first.fill(0);
    return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new TextEncoder().encode(SALT), info: new Uint8Array(0) }, key, 256));
  } finally {
    await (wallet.features["standard:disconnect"] as Disconnect | undefined)?.disconnect().catch(() => undefined);
  }
}
