# The market maker (apps/mm) and the pool prover it needs, as one image for
# linux/amd64. Build from the repository root with the mainnet vault keys
# (scripts/build-mainnet-vault.sh checks the same ones) in the context:
#
#   docker build -f apps/mm/Dockerfile -t b2-mm .
#
# Stages: the vault helper built from source (--features mainnet); the zolana
# prover and its four transfer proving keys, each checked against the pins of
# scripts/localnet.sh; the Node runtime. Configuration comes only from the
# environment and mounted files (apps/mm/env.reference); the image holds no
# key, salt or RPC URL.

FROM rust:1-bookworm AS vault
WORKDIR /src/programs/vault
COPY programs/vault ./
# rust-toolchain.toml pins the toolchain; rustup installs it here.
RUN cargo build --release --locked -p vault-prover --no-default-features --features mainnet

FROM debian:bookworm-slim AS pool
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl
WORKDIR /pool
RUN curl -sSfL -o prover "https://github.com/helius-labs/zolana/releases/download/cli-v0.10.0/prover-linux-x64-cli-v0.10.0" \
 && echo "4be11e2d877e5312bb64f298fb50eb69bb46b26059e8d523678338c0e10d11b2  prover" | sha256sum -c - \
 && chmod 755 prover
RUN mkdir keys && for entry in \
      "transfer_confidential_1_2.key c0b5c1a1081136911a6ad5496fb989ed26d85b09e983a4d5048cff96e0833d85" \
      "transfer_confidential_1_4.key 4dea477eb3accc708975c4f258a9a58b8d5e21d2cc0dfa28ad47ba46b0fe7bff" \
      "transfer_confidential_2_2.key 51380b1264737ebd4d31f40ebf6874db039078ce998d4fa187c049ace99798bb" \
      "transfer_confidential_2_4.key 835d0d4c5ff4d4be96902faa4cb2fe2ee2e413afe678729e853351e6c31c156b"; do \
      name="${entry%% *}"; pin="${entry##* }"; \
      grep -a -q "$pin" prover || { echo "$name: pin not in the prover's key manifest"; exit 1; }; \
      curl -sSfL -o "keys/$name" "https://d3gbdb0egjwcw9.cloudfront.net/proving-keys/78751f5d1c591777/$name"; \
      echo "$pin  keys/$name" | sha256sum -c - || exit 1; \
    done

FROM node:24-bookworm-slim
ENV NODE_ENV=production \
    VAULT_PROVER_BIN=/app/bin/vault-prover \
    VAULT_ZK_DIR=/app/zk/vault-program \
    MM_HOST=127.0.0.1
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY scripts/resolve-ts.mjs scripts/
COPY packages packages
COPY apps/mm apps/mm
RUN pnpm install --frozen-lockfile --prod --filter b2-mm...

COPY --from=vault /src/programs/vault/target/release/vault-prover bin/vault-prover
COPY --from=pool /pool/prover bin/pool-prover
COPY --from=pool /pool/keys pool-keys
# The mainnet vault keys, checked against their SHA256SUMS and the hashes the docs record.
ARG VAULT_KEYS=.cache/mainnet/zk/vault-program-v2
COPY ${VAULT_KEYS} zk/vault-program
COPY docs/SETUP.md docs/mainnet-rollout.md docs/
COPY deploy/mm/check-keys.sh deploy/mm/
RUN sh deploy/mm/check-keys.sh zk/vault-program docs/SETUP.md docs/mainnet-rollout.md

USER node
CMD ["node", "--experimental-transform-types", "--no-warnings", "--import", "./scripts/resolve-ts.mjs", "apps/mm/src/main.ts"]
