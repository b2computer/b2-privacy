// Market maker admin CLI (pause, resume, withdraw). Talks to the local process:
//
//   node … apps/mm/src/mm.ts pause
//   node … apps/mm/src/mm.ts resume                (refused after a circuit breaker trip)
//   node … apps/mm/src/mm.ts resume --ack-breaker  (after a trip, once the loss is understood)
//   node … apps/mm/src/mm.ts withdraw --to <address> --all
//   node … apps/mm/src/mm.ts withdraw --to <address> --amount <SOL>
//
// Needs MM_PORT (or MM_URL) and MM_ADMIN_TOKEN. Prints only addresses, amounts and signatures.

const fail = (message: string): never => {
  process.stderr.write(`mm: ${message}\n`);
  process.exit(1);
};
const env = (name: string): string => process.env[name]?.trim() || fail(`${name} is required`);
const optional = (name: string): string | undefined => process.env[name]?.trim() || undefined;

const args = process.argv.slice(2);
const cmd = args[0];
if (cmd !== "pause" && cmd !== "resume" && cmd !== "withdraw" && cmd !== "sweep-excess") fail("usage: mm.ts pause|resume [--ack-breaker]|withdraw --to <address> (--all|--amount <SOL>)|sweep-excess --to <address>");

const base = optional("MM_URL") ?? `http://127.0.0.1:${env("MM_PORT")}`;
const token = env("MM_ADMIN_TOKEN");

const call = async (path: string, body?: Record<string, unknown>) => {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body ?? {}),
  });
  const text = await response.text();
  let json: unknown;
  try {
    json = JSON.parse(text) as unknown;
  } catch {
    fail(`${path}: ${response.status} ${text}`);
  }
  if (!response.ok) fail(`${path}: ${JSON.stringify(json)}`);
  return json as Record<string, unknown>;
};

if (cmd === "pause" || cmd === "resume") {
  const ack = args.includes("--ack-breaker");
  if (cmd === "resume" && !ack) {
    const response = await fetch(`${base}/admin/resume`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: "{}" });
    const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (json["error"] === "breaker_tripped") fail("resume refused: the circuit breaker tripped (the pair's net worth fell more than MM_BREAKER_DROP_LAMPORTS below its high-water mark). Find the loss first, then: mm both resume --ack-breaker");
    if (!response.ok) fail(`/admin/resume: ${JSON.stringify(json)}`);
    process.stdout.write(`resume: paused=${String(json["paused"])}\n`);
    process.exit(0);
  }
  const result = await call(`/admin/${cmd}`, ack ? { ackBreaker: true } : {});
  process.stdout.write(`${cmd}: paused=${String(result["paused"])}\n`);
  process.exit(0);
}

if (cmd === "sweep-excess") {
  const at = args.indexOf("--to");
  const target = at > 0 ? args[at + 1] : undefined;
  if (!target) fail("sweep-excess needs --to <address>");
  const result = await call("/admin/sweep-excess", { to: target });
  const rows = (result["sent"] as { from: string; amount: string; signature: string }[]) ?? [];
  for (const row of rows) process.stdout.write(`sent ${row.amount} from ${row.from}: ${row.signature}\n`);
  process.stdout.write(`excess ${String(result["excess"])} lamports in ${rows.length} transfer(s)\n`);
  process.exit(0);
}

let to: string | undefined;
let all = false;
let amountSol: string | undefined;
for (let i = 1; i < args.length; i++) {
  if (args[i] === "--to") to = args[++i];
  else if (args[i] === "--all") all = true;
  else if (args[i] === "--amount") amountSol = args[++i];
  else fail(`unknown argument ${args[i]}`);
}
if (!to) fail("withdraw needs --to <address>");
if (all === Boolean(amountSol)) fail("withdraw needs exactly one of --all or --amount <SOL>");
let amount: string | undefined;
if (amountSol) {
  if (!/^\d+(\.\d{1,9})?$/.test(amountSol)) fail("--amount is SOL (at most 9 decimals)");
  const [whole = "0", frac = ""] = amountSol.split(".");
  amount = `${whole}${frac.padEnd(9, "0")}`.replace(/^0+(?=\d)/, "");
}
const result = await call("/admin/withdraw", { to, all, ...(amount ? { amount } : {}) });
const sent = (result["sent"] as { from: string; amount: string; signature: string }[]) ?? [];
for (const row of sent) process.stdout.write(`sent ${row.amount} from ${row.from}: ${row.signature}\n`);
process.stdout.write(`${sent.length} transfer(s)\n`);
