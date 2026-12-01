import { homedir } from "node:os";
import { decodeShieldedPoolError } from "@heliuslabs/spr/interface";
import { VAULT_PROGRAM_ID, B2Error } from "b2-core";

/** The outcome of a call that must be refused: who refused it, and how. */
export interface Refusal {
  readonly refused: boolean;
  readonly stage: string;
  readonly code: string;
  readonly detail: string;
}

export const VAULT_ERRORS: Readonly<Record<number, string>> = {
  9000: "ProofVerificationFailed",
  9001: "InvalidInstructionData",
  9002: "InvalidShieldedPoolProgram",
  9003: "MissingVaultAuthority",
  9004: "HashingFailed",
  9005: "WrongTree",
  9006: "WrongVaultBump",
  9007: "UnexpectedSigner",
  9008: "UnexpectedAccounts",
  9009: "UnsupportedTransaction",
};

/** Error text for the report, without local filesystem paths. */
export function sanitize(text: string): string {
  return text.replace(/\/\S*?\/index\.crates\.io-[0-9a-f]+\//g, "").replaceAll(homedir(), "~");
}

/** `Program <id> failed: custom program error: 0x..` with the program and error named. */
export function programFailure(line: string, roles: ReadonlyMap<string, string>): string {
  const match = /^Program (\S+) failed: (.*)$/.exec(line);
  if (!match) return line;
  const [, program, reason] = match as unknown as [string, string, string];
  const custom = /custom program error: 0x([0-9a-f]+)/i.exec(reason);
  let name = "";
  if (custom) {
    const code = Number.parseInt(custom[1]!, 16);
    const pool = decodeShieldedPoolError(code);
    name = program === VAULT_PROGRAM_ID ? (VAULT_ERRORS[code] ?? "") : pool.kind === "known" ? (pool as { name: string }).name : "";
    name = name ? ` ${name} (${code})` : ` (${code})`;
  }
  return `${roles.get(program) ?? program} refused: ${reason}${name}`;
}

/** The vault program's custom error code in a refusal, if it was the vault that refused. */
export function vaultErrorName(result: Refusal): string | undefined {
  const match = / ([A-Za-z]+) \((9\d{3})\)/.exec(result.detail);
  return match && VAULT_ERRORS[Number(match[2])] === match[1] ? match[1] : undefined;
}

export async function refusal(attempt: Promise<unknown>, roles: ReadonlyMap<string, string>): Promise<Refusal> {
  try {
    await attempt;
    return { refused: false, stage: "none", code: "ACCEPTED", detail: "the attempt succeeded" };
  } catch (error) {
    if (error instanceof B2Error) {
      const logs = (error.details?.["logs"] as string[] | undefined) ?? [];
      // The innermost failure logs first; outer programs then repeat its code.
      const failed = logs.find((line) => / failed: /.test(line));
      return { refused: true, stage: error.stage, code: error.code, detail: sanitize(failed ? programFailure(failed, roles) : error.message).slice(0, 300) };
    }
    return { refused: true, stage: "unknown", code: error instanceof Error ? error.name : "unknown", detail: String(error).slice(0, 300) };
  }
}
