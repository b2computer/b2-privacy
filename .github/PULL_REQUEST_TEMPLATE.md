## Summary

Describe what changed and why.

## Verification checklist

- [ ] `pnpm test:quick` passes locally without a `.env` file
- [ ] `bash scripts/check-patches.sh` passes
- [ ] `node scripts/check-anon.ts --no-bundle` passes
- [ ] `gitleaks git .` reports zero leaks
- [ ] No secrets, keypairs, recovery phrases, RPC URLs, or personal paths were added
- [ ] If circuits, lock terms, or `programs/vault/program/` changed, `docs/SPEC.md`, `docs/CIRCUITS.md`, and `docs/VERIFY.md` were updated accordingly
