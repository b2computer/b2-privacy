// History's counterparty of a shield or an unshield: the public account of
// its leg, found by role in the vault instruction's accounts. Recorded
// mainnet-beta transactions (the state account last in the list) and the
// same instructions in the localnet layout (no state account).

import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { decodeVaultInstruction, settlementCounterparty, type RawTransactionRecord } from "b2-core";
import { getBase58Encoder } from "@solana/kit";

const VAULT = "E8bEh76PeW959PQTa27YkzZhhkPcgBJwegY6QW43zmz6";
const STATE = "B2jzvP9AXmgZENoWgAmEZpQKSN3C8AMjN2McqA6xNo8h";
const fixture = JSON.parse(await readFile(new URL("./fixtures/mainnet-beta-legs.json", import.meta.url), "utf8")) as { records: RawTransactionRecord[] };

function vaultInstruction(signature: string) {
  const record = fixture.records.find((entry) => entry.signature === signature)!;
  const ix = record.instructions.find((entry) => record.accountKeys[entry.programIdIndex] === VAULT)!;
  const accounts = ix.accounts.map((index) => record.accountKeys[index]!);
  const [leg] = decodeVaultInstruction(new Uint8Array(getBase58Encoder().encode(ix.data))).interfaceTransfers;
  return { accounts, leg: leg! };
}

const cases = [
  { what: "shield (deposit with a SOL leg)", signature: "nrWKzxkkd52mxnzaHjNiD4fvMxdb3sW8KzKvw32HESu71sZHeSKk8GFfN5qZBG82LK2ya2HBkuavszkFojHq8zn", kind: "solDeposit", counterparty: "AGRvJ1tQzvrgiGKf5yEMsqAR39ZSTY7hbJ9mn1123nPV" },
  { what: "unshield (release with a SOL leg)", signature: "3g7SB3GmvWnQcLKRPd1FSmihW3LCgdAu5ubyrVMA6xyUN19VLV9385F2L2Sr5eJyhf3LoWmtSHFaZnRjCVTzpseY", kind: "solWithdrawal", counterparty: "2AZMQW4757uw4mVrgzAgKztuhKxfk2DjdVhEXs8cdGyJ" },
];

describe("history counterparty by role, not position", () => {
  for (const entry of cases) {
    it(`${entry.what}: the mainnet-beta layout names the public account, not the state account`, () => {
      const { accounts, leg } = vaultInstruction(entry.signature);
      expect(leg.kind).toBe(entry.kind);
      expect(accounts.at(-1), "the state account is last").toBe(STATE);
      expect(settlementCounterparty(leg, accounts)).toBe(entry.counterparty);
    });

    it(`${entry.what}: the localnet layout (no state account) gives the same counterparty as before`, () => {
      const { accounts, leg } = vaultInstruction(entry.signature);
      const localnet = accounts.slice(0, -1);
      expect(settlementCounterparty(leg, localnet)).toBe(entry.counterparty);
      expect(localnet.at(-1), "the leg's settlement group is last, as the position rule read it").toBe(entry.counterparty);
    });
  }

  it("SPL deposit and withdrawal legs also resolve the user's token account with or without a trailing state account", () => {
    const tokenProgram = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
    const userAta = "2AZMQW4757uw4mVrgzAgKztuhKxfk2DjdVhEXs8cdGyJ";
    const prefix = ["Sponsor111111111111111111111111111111111111", "777pvSGe5LaBd9nCczvE2FXEauiwtfGJ5XRpjKyniGor", "H1i7Fpy9LydKCLScP9YYwUfpnfa6Cxf7Z4Dzpfrc5U22"];
    // SPL deposit: mint, spl_interface, token_authority, user_token_account, token_program [, state]
    const splDepositLocal = [...prefix, "Mint111111111111111111111111111111111111111", "SplIf11111111111111111111111111111111111111", "Auth111111111111111111111111111111111111111", userAta, tokenProgram];
    expect(settlementCounterparty({ kind: "splDeposit", amount: 1n, splInterfaceBump: 255 }, splDepositLocal)).toBe(userAta);
    expect(settlementCounterparty({ kind: "splDeposit", amount: 1n, splInterfaceBump: 255 }, [...splDepositLocal, STATE])).toBe(userAta);
    // SPL withdrawal: cpi_authority, mint, spl_interface, user_token_account, token_program [, state]
    const splWithdrawLocal = [...prefix, "Cpi1111111111111111111111111111111111111111", "Mint111111111111111111111111111111111111111", "SplIf11111111111111111111111111111111111111", userAta, tokenProgram];
    expect(settlementCounterparty({ kind: "splWithdrawal", amount: 1n, splInterfaceBump: 255 }, splWithdrawLocal)).toBe(userAta);
    expect(settlementCounterparty({ kind: "splWithdrawal", amount: 1n, splInterfaceBump: 255 }, [...splWithdrawLocal, STATE])).toBe(userAta);
  });
});
