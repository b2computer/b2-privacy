// Decodes a vault instruction's data: the tag, the instruction's own
// arguments ending in the vault bump, then the privacy pool's transact data
// (`encodeTransactInstructionData`'s wire, little-endian) as far as the
// private transaction hash. Each field keeps its byte offset.

import { SOL_INTERFACE, type InterfaceTransfer } from "@heliuslabs/spr/interface";

const SPL_TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

export const DEPOSIT_TAG = 0;
export const RELEASE_TAG = 1;
export const TRANSFER_TAG = 2;

/** Compressed Groth16 proof: a (32), b (64), c (32). */
const PROGRAM_PROOF_LENGTH = 128;
const VIEWING_KEY_LENGTH = 33;
/** R (32-byte compressed BabyJubjub), then c (32 bytes). */
const REVEAL_LENGTH = 64;

export interface Field<T> {
  readonly offset: number;
  readonly length: number;
  readonly value: T;
}

export type DecodedLeg = InterfaceTransfer & { readonly offset: number; readonly amountOffset: number };

export interface DecodedVaultInstruction {
  readonly tag: Field<number>;
  readonly programProof: Field<Uint8Array>;
  /** The deposit's one-time key argument (zero for a shield); absent for release and transfer. */
  readonly viewingPubkey?: Field<Uint8Array>;
  readonly vaultBump: Field<number>;
  /** A vault_universal transfer's reveal (R, c) and slot bound. */
  readonly reveal?: Field<Uint8Array>;
  readonly slotBound?: Field<bigint>;
  /** Offset of the transact data within the instruction data. */
  readonly transactOffset: number;
  readonly expiryUnixTs: Field<bigint>;
  readonly txViewingPk: Field<Uint8Array>;
  readonly salt: Field<Uint8Array>;
  readonly interfaceTransfers: readonly DecodedLeg[];
  readonly outputs: readonly { readonly utxoHash: Field<Uint8Array>; readonly dataLength: number }[];
  readonly messages: readonly { readonly viewTag: Field<Uint8Array>; readonly data: Field<Uint8Array> }[];
  readonly privateTxHash: Field<Uint8Array>;
}

class Cursor {
  offset = 0;
  readonly bytes: Uint8Array;
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }
  take(length: number): Field<Uint8Array> {
    if (this.offset + length > this.bytes.length) throw new Error(`vault instruction data ends at ${this.bytes.length}, needs ${this.offset + length}`);
    const field = { offset: this.offset, length, value: this.bytes.slice(this.offset, this.offset + length) };
    this.offset += length;
    return field;
  }
  u8(): Field<number> {
    const { offset, value } = this.take(1);
    return { offset, length: 1, value: value[0]! };
  }
  u16(): Field<number> {
    const { offset, value } = this.take(2);
    return { offset, length: 2, value: value[0]! | (value[1]! << 8) };
  }
  u64(): Field<bigint> {
    const { offset, value } = this.take(8);
    return { offset, length: 8, value: Buffer.from(value).readBigUInt64LE(0) };
  }
  option(): boolean {
    const flag = this.u8().value;
    if (flag > 1) throw new Error(`invalid option flag ${flag} at ${this.offset - 1}`);
    return flag === 1;
  }
}

const LEG_KINDS = ["solDeposit", "solWithdrawal", "splDeposit", "splWithdrawal"] as const;

/**
 * `universal`: the program runs vault_universal (`usesVaultUniversal`), whose
 * transfer carries the reveal and the slot bound after the bump.
 */
export function decodeVaultInstruction(data: Uint8Array, options: Readonly<{ universal?: boolean }> = {}): DecodedVaultInstruction {
  const cursor = new Cursor(data);
  const tag = cursor.u8();
  if (tag.value !== DEPOSIT_TAG && tag.value !== RELEASE_TAG && tag.value !== TRANSFER_TAG) throw new Error(`unknown vault instruction tag ${tag.value}`);
  const programProof = cursor.take(PROGRAM_PROOF_LENGTH);
  const viewingPubkey = tag.value === DEPOSIT_TAG ? cursor.take(VIEWING_KEY_LENGTH) : undefined;
  const vaultBump = cursor.u8();
  const universal = options.universal === true && tag.value === TRANSFER_TAG ? { reveal: cursor.take(REVEAL_LENGTH), slotBound: cursor.u64() } : {};
  const transactOffset = cursor.offset;
  const expiryUnixTs = cursor.u64();
  const txViewingPk = cursor.take(VIEWING_KEY_LENGTH);
  const salt = cursor.take(16);
  const legCount = cursor.u8().value;
  const interfaceTransfers: DecodedLeg[] = [];
  for (let index = 0; index < legCount; index++) {
    const kindField = cursor.u8();
    const kind = LEG_KINDS[kindField.value];
    if (kind === undefined) throw new Error(`unknown public leg kind ${kindField.value}`);
    const amount = cursor.u64();
    const base = { offset: kindField.offset, amountOffset: amount.offset };
    if (kind === "splDeposit" || kind === "splWithdrawal") {
      interfaceTransfers.push({ kind, amount: amount.value, splInterfaceBump: cursor.u8().value, ...base });
    } else {
      interfaceTransfers.push({ kind, amount: amount.value, ...base });
    }
  }
  if (cursor.option()) cursor.take(32);
  if (cursor.option()) cursor.take(32);
  const outputs: DecodedVaultInstruction["outputs"][number][] = [];
  for (let count = cursor.u8().value, index = 0; index < count; index++) {
    const utxoHash = cursor.take(32);
    const ownerKind = cursor.u8().value;
    cursor.take(ownerKind === 0 ? 32 : 1);
    let dataLength = 0;
    if (cursor.option()) {
      dataLength = cursor.u16().value;
      cursor.take(dataLength);
    }
    outputs.push({ utxoHash, dataLength });
  }
  const messages: DecodedVaultInstruction["messages"][number][] = [];
  for (let count = cursor.u8().value, index = 0; index < count; index++) {
    const viewTag = cursor.take(32);
    const length = cursor.u16().value;
    messages.push({ viewTag, data: cursor.take(length) });
  }
  const privateTxHash = cursor.take(32);
  return {
    tag,
    programProof,
    ...(viewingPubkey ? { viewingPubkey } : {}),
    vaultBump,
    ...universal,
    transactOffset,
    expiryUnixTs,
    txViewingPk,
    salt,
    interfaceTransfers,
    outputs,
    messages,
    privateTxHash,
  };
}

/** How many accounts a public leg's settlement group holds, at the end of the vault instruction's account list. */
export function settlementAccountCount(leg: InterfaceTransfer): number {
  return leg.kind === "solDeposit" || leg.kind === "solWithdrawal" ? 2 : 5;
}

/**
 * The public account a leg settles with, found by its role in the settlement
 * group, not by position in the list (a `mainnet-beta` deposit or release
 * names its state account after the group): SOL `sol_interface, account`, so
 * the account after the SOL interface; SPL deposit `mint, spl_interface,
 * authority, token_account, token_program` and SPL withdrawal `cpi_authority,
 * mint, spl_interface, token_account, token_program`, so the account before
 * the classic SPL Token program (the only one the vault program accepts).
 */
export function settlementCounterparty(leg: InterfaceTransfer, accounts: readonly string[]): string | undefined {
  if (leg.kind === "solDeposit" || leg.kind === "solWithdrawal") {
    const at = accounts.indexOf(SOL_INTERFACE);
    return at < 0 ? undefined : accounts[at + 1];
  }
  const at = accounts.lastIndexOf(SPL_TOKEN_PROGRAM);
  return at < 1 ? undefined : accounts[at - 1];
}
