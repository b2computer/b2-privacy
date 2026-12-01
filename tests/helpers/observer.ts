import { getAddressEncoder, type Address } from "@solana/kit";
import { containsBytes, rawBytes, type Evidence } from "./evidence.js";

/** Public program ids; an observer knows these. */
export const KNOWN_PROGRAMS: Readonly<Record<string, string>> = Object.freeze({
  "11111111111111111111111111111111": "System Program",
  ComputeBudget111111111111111111111111111111: "Compute Budget",
  ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW: "Shielded Pool",
  regy3WAeRXMYuMYxr5iK3Bf9Arr3PcxGxyzAddbiqDQ: "User Registry",
});

export type TxKind = "deposit" | "private-transfer" | "registration" | "sol-transfer" | "other";

export interface ObservedTx {
  readonly signature: string;
  readonly file: string;
  readonly slot: number;
  readonly kind: TxKind;
  readonly feePayer: string;
  readonly signers: readonly string[];
  readonly ownerTags: readonly string[];
  readonly outputCount: number;
  readonly nullifierCount: number;
  readonly lamportDeltas: Readonly<Record<string, number>>;
  readonly ownerTagsInRawBytes: boolean;
}

export interface AddressProfile {
  readonly address: string;
  readonly label: string;
  readonly asFeePayer: readonly string[];
  readonly asSigner: readonly string[];
  readonly asOwnerTag: readonly string[];
}

/** `value` links move or assign value; `weak` links only co-occur (a sponsor paying a fee). */
export type LinkStrength = "value" | "self" | "weak";

export interface Link {
  readonly from: string;
  readonly to: string;
  readonly relation: string;
  readonly strength: LinkStrength;
  readonly signature: string;
}

export interface PairLink {
  readonly a: string;
  readonly b: string;
  readonly relations: readonly string[];
  readonly strength: "value" | "weak";
  readonly transactions: number;
}

export interface ObserverReport {
  readonly inputs: Readonly<{ aliceMain: string; bobMain: string; transactions: number }>;
  readonly transactions: readonly ObservedTx[];
  readonly addresses: readonly AddressProfile[];
  readonly links: readonly Link[];
  readonly pairs: readonly PairLink[];
  readonly facts: readonly string[];
  readonly inferences: readonly string[];
  readonly reach: Readonly<Record<string, Readonly<{ byValueLinks: readonly string[]; byAnyLink: readonly string[] }>>>;
}

const encoder = getAddressEncoder();
const POOL = "ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW";
const REGISTRY = "regy3WAeRXMYuMYxr5iK3Bf9Arr3PcxGxyzAddbiqDQ";

function classify(entry: Evidence): TxKind {
  const programs = new Set(entry.instructions.map((instruction) => instruction.programId));
  if (programs.has(POOL)) return entry.shielded.some((event) => event.proofless) ? "deposit" : "private-transfer";
  if (programs.has(REGISTRY)) return "registration";
  if ([...programs].every((program) => program === "11111111111111111111111111111111" || program.startsWith("ComputeBudget"))) {
    return "sol-transfer";
  }
  return "other";
}

function observe(entry: Evidence): ObservedTx {
  const ownerTags = [...new Set(entry.shielded.flatMap((event) => event.outputs.map((output) => output.ownerTag)))];
  const bytes = rawBytes(entry);
  const lamportDeltas: Record<string, number> = {};
  for (const account of entry.accounts) {
    if (account.preLamports === null || account.postLamports === null) continue;
    const delta = account.postLamports - account.preLamports;
    if (delta !== 0) lamportDeltas[account.address] = delta;
  }
  return {
    signature: entry.signature,
    file: entry.file,
    slot: entry.slot,
    kind: classify(entry),
    feePayer: entry.feePayer,
    signers: entry.signers,
    ownerTags,
    outputCount: entry.shielded.reduce((sum, event) => sum + event.outputs.length, 0),
    nullifierCount: entry.shielded.reduce((sum, event) => sum + event.nullifiers.length, 0),
    lamportDeltas,
    ownerTagsInRawBytes: ownerTags.every((tag) => containsBytes(bytes, new Uint8Array(encoder.encode(tag as Address)))),
  };
}

/**
 * What a chain observer can establish from public transaction data plus the
 * two main-wallet addresses it is told. The legend of who is who is never read.
 */
export function observerReport(
  evidence: readonly Evidence[],
  known: Readonly<{ aliceMain: string; bobMain: string }>,
): ObserverReport {
  const transactions = evidence.map(observe);
  const short = (signature: string) => `${signature.slice(0, 8)}…`;

  // The observer's own names. Programs and the two given wallets are known.
  const labelOf = new Map<string, string>([
    [known.aliceMain, "ALICE_MAIN"],
    [known.bobMain, "BOB_MAIN"],
  ]);
  for (const [address, name] of Object.entries(KNOWN_PROGRAMS)) labelOf.set(address, `program:${name}`);
  const nextLabel = (prefix: string, counter: { n: number }, letters: boolean) =>
    letters ? `${prefix}_${String.fromCharCode(65 + counter.n++)}` : `${prefix}${++counter.n}`;
  const sponsors = new Set(
    transactions
      .filter((tx) => tx.kind !== "sol-transfer" && tx.signers.some((signer) => signer !== tx.feePayer))
      .map((tx) => tx.feePayer),
  );
  const funders = new Set(
    transactions
      .filter((tx) => tx.kind === "sol-transfer" && Object.entries(tx.lamportDeltas).some(([address, delta]) => address !== tx.feePayer && delta > 0))
      .map((tx) => tx.feePayer),
  );
  const sponsorCounter = { n: 0 };
  for (const address of sponsors) if (!labelOf.has(address)) labelOf.set(address, nextLabel("SPONSOR", sponsorCounter, true));
  const funderCounter = { n: 0 };
  for (const address of funders) if (!labelOf.has(address)) labelOf.set(address, nextLabel("FUNDER", funderCounter, true));
  const participantCounter = { n: 0 };
  for (const tx of transactions) {
    for (const address of [...tx.signers, ...tx.ownerTags]) {
      if (!labelOf.has(address)) labelOf.set(address, nextLabel("P", participantCounter, false));
    }
  }
  for (const tx of transactions) {
    for (const [address, delta] of Object.entries(tx.lamportDeltas)) {
      if (delta > 0 && tx.kind === "sol-transfer" && !labelOf.has(address)) labelOf.set(address, nextLabel("P", participantCounter, false));
    }
  }
  const name = (address: string) => labelOf.get(address) ?? `${address.slice(0, 6)}…`;

  const profiles = new Map<string, { asFeePayer: string[]; asSigner: string[]; asOwnerTag: string[] }>();
  const profile = (address: string) => {
    let entry = profiles.get(address);
    if (!entry) profiles.set(address, (entry = { asFeePayer: [], asSigner: [], asOwnerTag: [] }));
    return entry;
  };
  for (const tx of transactions) {
    profile(tx.feePayer).asFeePayer.push(tx.signature);
    for (const signer of tx.signers) profile(signer).asSigner.push(tx.signature);
    for (const tag of tx.ownerTags) profile(tag).asOwnerTag.push(tx.signature);
  }

  const links: Link[] = [];
  const add = (from: string, to: string, relation: string, strength: LinkStrength, signature: string) =>
    links.push({ from, to, relation, strength, signature });
  for (const tx of transactions) {
    const owners = tx.signers.filter((signer) => signer !== tx.feePayer);
    for (const owner of owners) add(tx.feePayer, owner, "paid the fee of a transaction signed by", "weak", tx.signature);
    switch (tx.kind) {
      case "private-transfer": {
        const spender = owners[0] ?? tx.feePayer;
        for (const tag of tx.ownerTags) {
          if (tag === spender) add(spender, tag, "tagged its own output (change or padding)", "self", tx.signature);
          else add(spender, tag, "created a private output tagged", "value", tx.signature);
        }
        break;
      }
      case "deposit":
        for (const tag of tx.ownerTags) {
          if (tag === tx.feePayer) add(tx.feePayer, tag, "deposited public SOL into its own shielded balance", "self", tx.signature);
          else add(tx.feePayer, tag, "deposited public SOL for", "value", tx.signature);
        }
        break;
      case "sol-transfer":
        for (const [address, delta] of Object.entries(tx.lamportDeltas)) {
          if (delta > 0 && address !== tx.feePayer) add(tx.feePayer, address, `sent ${delta} lamports to`, "value", tx.signature);
        }
        break;
      case "registration": {
        const registered = owners.length > 0 ? owners : [tx.feePayer];
        for (const owner of registered) add(owner, owner, owner === tx.feePayer ? "registered, paying its own fee" : `registered, fee paid by ${name(tx.feePayer)}`, "self", tx.signature);
        break;
      }
      default:
        break;
    }
  }

  // Unordered pairs, with every relation observed between them.
  const pairMap = new Map<string, { a: string; b: string; relations: Set<string>; strength: "value" | "weak"; txs: Set<string> }>();
  for (const link of links) {
    if (link.from === link.to) continue;
    const [a, b] = [name(link.from), name(link.to)].sort((x, y) => x.localeCompare(y, undefined, { numeric: true }));
    const key = `${a}|${b}`;
    let pair = pairMap.get(key);
    if (!pair) pairMap.set(key, (pair = { a: a!, b: b!, relations: new Set(), strength: "weak", txs: new Set() }));
    pair.relations.add(`${name(link.from)} ${link.relation.replace(/\d+ lamports/, "lamports")} ${name(link.to)}`);
    if (link.strength === "value") pair.strength = "value";
    pair.txs.add(link.signature);
  }
  const pairs: PairLink[] = [...pairMap.values()]
    .map((pair) => ({ a: pair.a, b: pair.b, relations: [...pair.relations], strength: pair.strength, transactions: pair.txs.size }))
    .sort((x, y) => (x.strength === y.strength ? `${x.a}${x.b}`.localeCompare(`${y.a}${y.b}`, undefined, { numeric: true }) : x.strength === "value" ? -1 : 1));

  const reachable = (start: string, allowed: (link: Link) => boolean): string[] => {
    const adjacency = new Map<string, Set<string>>();
    for (const link of links) {
      if (link.from === link.to || !allowed(link)) continue;
      if (!adjacency.has(link.from)) adjacency.set(link.from, new Set());
      if (!adjacency.has(link.to)) adjacency.set(link.to, new Set());
      adjacency.get(link.from)!.add(link.to);
      adjacency.get(link.to)!.add(link.from);
    }
    const seen = new Set([start]);
    const queue = [start];
    while (queue.length > 0) {
      for (const neighbour of adjacency.get(queue.shift()!) ?? []) {
        if (!seen.has(neighbour)) {
          seen.add(neighbour);
          queue.push(neighbour);
        }
      }
    }
    seen.delete(start);
    return [...seen].map(name).sort((x, y) => x.localeCompare(y, undefined, { numeric: true }));
  };
  const reach = Object.fromEntries(
    [
      ["ALICE_MAIN", known.aliceMain],
      ["BOB_MAIN", known.bobMain],
    ].map(([label, address]) => [
      label,
      { byValueLinks: reachable(address!, (link) => link.strength === "value"), byAnyLink: reachable(address!, () => true) },
    ]),
  );

  const addresses: AddressProfile[] = [...profiles.entries()]
    .filter(([, entry]) => entry.asSigner.length + entry.asOwnerTag.length > 0)
    .map(([address, entry]) => ({ address, label: name(address), ...entry }))
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));

  const facts: string[] = [];
  for (const tx of transactions) {
    const tags = tx.ownerTags.map(name).join(", ") || "none";
    const moves = Object.entries(tx.lamportDeltas).map(([address, delta]) => `${name(address)} ${delta > 0 ? "+" : ""}${delta}`).join(", ");
    facts.push(
      `${short(tx.signature)} (${tx.kind}, slot ${tx.slot}): fee payer ${name(tx.feePayer)}; signers ${tx.signers.map(name).join(", ")}; ` +
        `${tx.outputCount} output(s), owner tags [${tags}]; ${tx.nullifierCount} nullifier(s); lamport changes: ${moves}` +
        (tx.ownerTags.length > 0 ? (tx.ownerTagsInRawBytes ? ". Every owner tag occurs verbatim in the raw transaction bytes." : ". WARNING: an owner tag is missing from the raw bytes.") : "."),
    );
  }
  const appearances = (address: string) =>
    transactions.filter((tx) => tx.feePayer === address || tx.signers.includes(address) || tx.ownerTags.includes(address) || Object.hasOwn(tx.lamportDeltas, address));
  const inAccounts = (address: string) => evidence.filter((entry) => entry.accounts.some((account) => account.address === address));
  facts.push(
    `BOB_MAIN occurs in ${appearances(known.bobMain).length} of ${transactions.length} transactions as fee payer, signer, owner tag or lamport mover, and in ${inAccounts(known.bobMain).length} as any account.`,
  );
  const aliceTxs = appearances(known.aliceMain);
  facts.push(`ALICE_MAIN occurs in ${aliceTxs.length} transactions: ${aliceTxs.map((tx) => `${short(tx.signature)} (${tx.kind})`).join(", ")}.`);
  for (const sponsor of sponsors) {
    const sponsored = transactions.filter((tx) => tx.feePayer === sponsor && tx.signers.some((signer) => signer !== sponsor));
    const owners = [...new Set(sponsored.flatMap((tx) => tx.signers.filter((signer) => signer !== sponsor)))];
    facts.push(`${name(sponsor)} paid the fee for ${sponsored.length} transactions signed by ${owners.map(name).join(", ")}.`);
  }
  for (const funder of funders) {
    const funded = transactions.filter((tx) => tx.kind === "sol-transfer" && tx.feePayer === funder);
    const recipients = [...new Set(funded.flatMap((tx) => Object.entries(tx.lamportDeltas).filter(([address, delta]) => address !== funder && delta > 0).map(([address]) => address)))];
    facts.push(`${name(funder)} sent public SOL to ${recipients.map(name).join(", ")}.`);
  }
  const privateTransfers = transactions.filter((tx) => tx.kind === "private-transfer");
  const participantMoves = privateTransfers.filter((tx) =>
    Object.keys(tx.lamportDeltas).some((address) => address !== tx.feePayer && (tx.signers.includes(address) || tx.ownerTags.includes(address))),
  );
  facts.push(
    `In ${privateTransfers.length} private transfers, ${participantMoves.length} change the lamport balance of a non-fee-paying signer or owner-tagged address; ` +
      "the only other lamport changes are the fee payer's cost and pool-account rent. No amount is visible.",
  );

  const inferences: string[] = [];
  for (const tx of privateTransfers) {
    const spender = tx.signers.find((signer) => signer !== tx.feePayer);
    if (!spender) continue;
    const others = tx.ownerTags.filter((tag) => tag !== spender);
    inferences.push(
      others.length > 0
        ? `${short(tx.signature)}: ${name(spender)} most likely paid ${others.map(name).join(" and ")}; amounts hidden. Its own-tagged output may be change or padding, which look the same.`
        : `${short(tx.signature)}: every output is tagged ${name(spender)}; a self-transfer or padding.`,
    );
  }
  const oneTimeLike = addresses.filter(
    (entry) => entry.asOwnerTag.length > 0 && entry.asFeePayer.length === 0 && entry.address !== known.aliceMain && entry.address !== known.bobMain,
  );
  if (oneTimeLike.length > 0) {
    inferences.push(
      `${oneTimeLike.map((entry) => entry.label).join(", ")} receive private outputs, never pay a fee and never hold SOL: consistent with sponsored one-time receive keys. ` +
        "Each was paid by exactly one signer, so its payer is known.",
    );
  }
  const spentOneTime = oneTimeLike.filter((entry) => entry.asSigner.length > 0);
  for (const entry of spentOneTime) {
    const paidTo = links.filter((link) => link.from === entry.address && link.strength === "value").map((link) => name(link.to));
    inferences.push(`${entry.label} later spent privately to ${[...new Set(paidTo)].join(", ") || "nobody visible"}: a payment chain is visible hop by hop (payer → ${entry.label} → next one-time address), amounts hidden.`);
  }
  for (const sponsor of sponsors) {
    inferences.push(
      `${name(sponsor)} sponsors fees for many unrelated-looking signers. Sharing it clusters them weakly (same service); sponsor timing and the sponsor's own funding (${[...funders].map(name).join(", ") || "unknown"}) are side channels.`,
    );
  }
  const bobReach = reach["BOB_MAIN"]!;
  inferences.push(
    bobReach.byAnyLink.length === 0
      ? "BOB_MAIN has no public link to any address, by value or by co-occurrence: nothing on chain attributes any one-time address or payment to Bob's main wallet."
      : `BOB_MAIN is publicly linked to ${bobReach.byAnyLink.join(", ")}.`,
  );
  const aliceReach = reach["ALICE_MAIN"]!;
  inferences.push(
    `ALICE_MAIN is linked by value to ${aliceReach.byValueLinks.join(", ") || "nobody"}. Her deposit amount is public, and each payment she signs names its recipient's one-time address, so she is the known payer of those addresses.`,
  );

  return {
    inputs: { aliceMain: known.aliceMain, bobMain: known.bobMain, transactions: transactions.length },
    transactions,
    addresses,
    links: links.map((link) => ({ ...link, from: name(link.from), to: name(link.to) })),
    pairs,
    facts,
    inferences,
    reach,
  };
}
