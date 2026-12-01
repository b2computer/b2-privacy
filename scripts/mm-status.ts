// pnpm mm:status: one screen for the owner, from both market makers' public /health, /config and /alerts.
// Set MM1_URL and MM2_URL in the environment. Prints states, limits and alert kinds only.
const hosts = [process.env["MM1_URL"], process.env["MM2_URL"]].filter((url): url is string => Boolean(url));
if (hosts.length === 0) {
  process.stderr.write("Set MM1_URL and MM2_URL to query market makers.\n");
  process.exit(1);
}
const get = async (base: string, path: string) => {
  try {
    const response = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(15_000) });
    return response.ok ? ((await response.json()) as Record<string, unknown>) : { error: `HTTP ${response.status}` };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
};
const sol = (lamports: unknown) => (typeof lamports === "string" && /^\d+$/.test(lamports) ? `${Number(BigInt(lamports) / 1_000_000n) / 1000} SOL` : "?");
for (const [index, base] of hosts.entries()) {
  const [health, config, alerts] = await Promise.all([get(base, "/health"), get(base, "/config"), get(base, "/alerts")]);
  const deadlines = config["deadlines"] as { entryRefundSlots?: string; entryLateClaimSlots?: string; exitRefundSlots?: string; exitLateClaimSlots?: string } | undefined;
  const lastWatch = typeof health["lastWatch"] === "number" ? `${Math.round((Date.now() - health["lastWatch"]) / 1000)} s ago` : "never";
  const open = ((alerts["alerts"] as { kind: string; detail?: string }[] | undefined) ?? []).map((alert) => (alert.detail ? `${alert.kind} (${alert.detail})` : alert.kind));
  process.stdout.write(
    [
      `MM${index + 1} (${String(health["role"] ?? "?")})  ${health["error"] ? `DOWN: ${String(health["error"])}` : health["paused"] ? "PAUSED" : "quoting"}`,
      `  inventory ${String(health["inventory"] ?? "?")} · watcher ${lastWatch} · max move ${sol(config["maxMoveLamports"])}`,
      `  deadlines: entry refund +${deadlines?.entryRefundSlots ?? "?"}, late claim +${deadlines?.entryLateClaimSlots ?? "?"}, exit refund +${deadlines?.exitRefundSlots ?? "?"}, late claim +${deadlines?.exitLateClaimSlots ?? "none"} slots`,
      `  alerts: ${alerts["error"] ? `unavailable (${String(alerts["error"])})` : open.length === 0 ? "none" : open.join(", ")}`,
      "",
    ].join("\n"),
  );
}
