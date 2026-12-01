# spr-merkle-tree 0.10.0, patched

This directory is the published crate `spr-merkle-tree` 0.10.0 from
crates.io, extracted from `spr-merkle-tree-0.10.0.crate` (sha256
`6821e9a5c499e6d517561a8d5c60f8b62234875cd7e407e3151bd049ad8a6b21`, the
checksum in `Cargo.lock` before the patch), built from
[helius-labs/privacy-rings](https://github.com/helius-labs/privacy-rings)
commit `c16997e04f804cc7fe09e69529b062788cd89dcc`, path
`protocol-ops/merkle-tree`. Licence: Apache-2.0, as its `Cargo.toml` declares.
The published crate ships no licence file; `LICENSE` here is the Apache
License 2.0 text (the same file as `programs/vault/LICENSE`).

## Why

`MerkleTree::new` and `MerkleTree::new_with_history` compute the capacity
as `1 << height` in a `usize`. On a 32-bit target such as
`wasm32-unknown-unknown` this overflows for the pool's state tree (height 32)
and nullifier tree (height 40): with overflow checks the module aborts,
without them the capacity would be 1. On 64-bit targets the value is
correct.

## The change

Only these two lines, in `src/lib.rs` (`../spr-merkle-tree.diff`, checked by
`scripts/check-patches.sh`):

```diff
-            capacity: 1 << height,
+            capacity: 1usize.checked_shl(height as u32).unwrap_or(usize::MAX),
```

For every height below 64 the 64-bit value is unchanged, so the native
`vault-prover` computes as before. On 32-bit targets the capacity of a tree
of height 32 or more saturates at `usize::MAX` (2^32 - 1): the state tree
(height 32) accepts one leaf fewer than its 2^32, and the nullifier tree
(height 40) at most 2^32 - 1 values instead of 2^40. Roots are unchanged
(milestone 9's boundary test compares them after 1,000 appends). The
on-chain programs do not depend on this crate.

Drop this patch when upstream fixes the overflow (docs/PRODUCTION_GATES.md).
