// JSON-RPC calls to RPC_URL. A failure carries no detail: an error message
// from the RPC could hold its URL.

export class RpcFailed extends Error {}

interface Context<T> {
  readonly context: { readonly slot: number };
  readonly value: T;
}

interface Simulation {
  readonly err: unknown;
  readonly accounts?: readonly ({ readonly lamports: number } | null)[] | null;
}

async function call<T>(url: string, method: string, params: unknown[]): Promise<T> {
  let body: { result?: T; error?: unknown };
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (!response.ok) throw new RpcFailed();
    body = (await response.json()) as typeof body;
  } catch {
    throw new RpcFailed();
  }
  if (body.error !== undefined || body.result === undefined) throw new RpcFailed();
  return body.result;
}

/**
 * Simulates the unsigned transaction and returns what it costs the fee payer:
 * its balance now minus its balance after the simulation (fees, rent and
 * anything else the transaction takes from it). Undefined if the simulation
 * fails. Both reads are taken at the same confirmed slot when the RPC allows
 * it within three tries.
 */
export async function simulatedCost(url: string, wire: string, feePayer: string): Promise<bigint | undefined> {
  let cost: bigint | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    const [balance, simulation] = await Promise.all([
      call<Context<number>>(url, "getBalance", [feePayer, { commitment: "confirmed" }]),
      call<Context<Simulation>>(url, "simulateTransaction", [
        wire,
        { encoding: "base64", sigVerify: false, replaceRecentBlockhash: false, commitment: "confirmed", accounts: { encoding: "base64", addresses: [feePayer] } },
      ]),
    ]);
    if (simulation.value.err !== null && simulation.value.err !== undefined) return undefined;
    const after = simulation.value.accounts?.[0]?.lamports ?? 0;
    cost = BigInt(balance.value) - BigInt(after);
    if (balance.context.slot === simulation.context.slot) break;
  }
  return cost;
}

/** The account's balance at confirmed commitment, in lamports. */
export async function balance(url: string, address: string): Promise<bigint> {
  return BigInt((await call<Context<number>>(url, "getBalance", [address, { commitment: "confirmed" }])).value);
}

export async function sendTransaction(url: string, wire: string): Promise<void> {
  await call<string>(url, "sendTransaction", [wire, { encoding: "base64", skipPreflight: true, maxRetries: 5 }]);
}
