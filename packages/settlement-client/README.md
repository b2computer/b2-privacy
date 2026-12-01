# b2-settlement-client

"Send privately" as a library (no UI, no Node API): a move from a deposit
address to a destination through an entry market maker and an exit market
maker (apps/mm).

    const started = await startMove({ amount, destination, level, entryMm, exitMm }, deps);
    // show started.depositAddress, started.amount, started.deadline; keep started.code
    await started.move.run();              // or: await resumeMove(code, deps).run()

`deps`: two connections, `entryConn` (the only RPC asked about J and its
funder) and `exitConn` (the only one asked about each J' and the
destination); the vault config; `relay` (the fee relay: pays and submits
every vault transaction of the move; `feePayer`, a dedicated key, is a test
option); optional `fetch`, `clock` (injected for schedules), `onEvent`
(deposit-seen, private, part-delivered, eta, done, and the refunds). Each
market maker's spread comes from its `GET /config`; quotes are checked
against it. The web app's Send privately screen (localnet, `pnpm demo:send`)
drives this client from a worker.

The transfer code holds a random seed; every share, code, key and session id
derives from it, and each step reads its state from the chain and /status,
so a fresh client with empty storage resumes from the code alone. The client
checks both market makers' DLEQ proofs and the entry lock (in the tree,
quoted value, session keys, deadlines) before showing the deposit address.
Recovery: LATE CLAIM after T2; sweeping J back to its funder when the entry
market maker refunds; refunding an exit lock after T1.

Levels: fast 1–2 parts at once; standard 2–4 over 20–90 min; maximum 3–4 over
1–3 days; each part at least 15% of the total and the minimum payout.
