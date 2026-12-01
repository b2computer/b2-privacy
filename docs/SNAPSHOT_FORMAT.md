# Tree mirror snapshot · format version 1

`pnpm mirror export <file>` (or `B2Wallet.exportMirror`, `TreeMirror.exportTo`)
syncs the tree mirror to the tip and checks it against the tree account, then
cuts it at the newest finalized slot F (milestone 11): it reads the tree
account at finalized commitment (F is that read's context slot) and the tree's
listing at finalized commitment, keeps the listed transactions at or below F,
and replaying them must give exactly that tree account. A transaction that is
confirmed but not finalized is left out; import fetches it when it syncs
forward. A validator that answers account and listing reads at finalized with
its latest state (the local test validator does, milestone 11 test 3) gives a
cut at its tip. Export writes one JSON document followed by a newline and
reports F as `newestFinalizedSlot` (not written to the file). `pnpm mirror import <file>`
(`B2Wallet.importMirror`, `TreeMirror.importFrom`) reads it back.

A snapshot holds public chain data only: the tree account's transaction
listing, each successful transaction as the RPC's `getTransaction` (JSON
encoding) returns it, reduced to the fields below, and the contents of both
trees. It holds no key, address, claim, secret or anything else of a
wallet's. Keys are written in the order shown and numbers and strings in one
form, so two exporters at the same position write byte-identical files. The
tree is the same at every slot from the newest listed transaction to F, so
`finalizedSlot` records that slot rather than F, which moves every slot.

```text
{
  "format": "tree-mirror-snapshot",
  "version": 1,
  "tree": <tree account, base58>,
  "poolProgram": <privacy pool program id, base58>,
  "position": {
    "signatures": <number of listed signatures>,
    "lastSignature": <newest listed signature, or null>,
    "lastSlot": <its slot, decimal string, or null>,
    "finalizedSlot": <the finalized slot of the cut: the slot of the newest
                      listed transaction, at or below F; decimal string or null>
  },
  "utxoTree": {
    "nextIndex": <number of leaves>,
    "root": <state root, 64 hex digits>,
    "leaves": [<leaf 0>, <leaf 1>, ...]            // 64 hex digits each, leaf order
  },
  "nullifierTree": {
    "nextIndex": <indexed tree's next index (1 + values applied by batch updates)>,
    "sequence": <batch updates applied>,
    "root": <nullifier root, 64 hex digits>,
    "queue": [<queued value 1>, ...]               // every nullifier queued, in queue order
  },
  "listing": [                                     // every signature of the tree account, in chronological order
    { "signature": <base58>, "ok": <true if it succeeded>, "slot": <decimal string> }, ...
  ],
  "transactions": [                                // one per listing entry with "ok": true, same order
    {
      "version": 2,
      "signature": <base58>,
      "slot": <decimal string>,
      "err": null,
      "accountKeys": [<base58>, ...],              // static keys, then loaded writable, then loaded read-only
      "instructions": [
        { "programIdIndex": <n>, "accounts": [<n>, ...], "data": <base58>, "stackHeight": <n> }, ...
      ],
      "innerInstructions": [
        { "index": <outer instruction index>, "instructions": [<as above>, ...] }, ...
      ]
    }, ...
  ]
}
```

## What import checks

Import accepts a snapshot only if all of these hold. Otherwise it reports
`SNAPSHOT_REJECTED` with the reason, discards the snapshot, and rebuilds the
mirror from the chain:

1. The file is complete JSON with this format and version, for this
   connection's tree and pool program.
2. Each successful listing entry has exactly one cached transaction with the
   same signature and slot, and each cached transaction is one of them.
3. After the listing is extended to the tip with `getSignaturesForAddress`
   and the new transactions are fetched, replaying every transaction with the
   pool's own code gives both roots and both root histories of the tree
   account (`getAccountInfo`).
4. Every leaf and every queued value in the snapshot equals the output or
   nullifier its cached transaction holds at that position, and every leaf of
   the tree comes from a cached or newly fetched transaction.

Roots commit to the output commitments and the nullifiers, but not to output
ciphertexts or messages. Rule 3 therefore catches a changed, missing or extra
commitment or nullifier. It does not catch a changed ciphertext or message,
which can only make a wallet fail to recognize a payment (see
docs/THREAT_MODEL.md).
