// Pay a b2: address from a private balance with b2-core.
//
// Runs against a local validator (`bash scripts/localnet.sh start`) with the vault program deployed
// (`bash scripts/build-vault.sh`) and a fee relay running; `connect()` refuses any non-loopback endpoint
// unless it is passed in `allowOrigins`.
//
//   B2_MNEMONIC="<your 24 words>" B2_RELAY_URL=<relay base URL> \
//     node --import ./scripts/resolve-ts.mjs examples/pay-b2-address.ts <b2:address> <lamports>
//
// The recovery phrase is read from the environment and never written anywhere.

import { B2Wallet, RelayClient, SOL, connect } from "b2-core";

const [to, lamports] = process.argv.slice(2);
const mnemonic = process.env["B2_MNEMONIC"];
const relayUrl = process.env["B2_RELAY_URL"];
if (!to?.startsWith("b2:") || !lamports || !mnemonic || !relayUrl) {
  throw new Error("usage: B2_MNEMONIC=… B2_RELAY_URL=… pay-b2-address.ts <b2:address> <lamports>");
}

// 1. Connect to Solana (local validator by default).
const connection = await connect();

// 2. Open the wallet from its recovery phrase; it syncs its private notes from the chain before it spends.
const wallet = await B2Wallet.open({ mnemonic, connection });

// 3. The fee relay signs as fee payer, so no public account of yours appears in the transaction.
const relay = new RelayClient(relayUrl);
const fee = { relay, feePayer: (await relay.info()).feePayer };

// 4. One private payment: proof built locally, notes stay inside the vault, the recipient's address never goes on-chain.
const sent = await wallet.send({ to, asset: SOL, amount: BigInt(lamports), fee });
console.log(`sent ${sent.payment.amount} lamports privately in ${sent.signature}`);

// 5. What is left.
const sol = (await wallet.balances()).find((balance) => balance.asset === SOL);
console.log(`private balance: ${sol?.amount ?? 0n} lamports`);
