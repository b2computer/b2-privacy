/** The privacy pool program, which owns the asset registry records. */
const SHIELDED_POOL = "ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW";
/** A registry record: 48 bytes, discriminator 5 (base58 "6") at offset 0. */
const RECORD_SIZE = 48;
const DISCRIMINATOR_BASE58 = "6";

/**
 * True only for one `getProgramAccounts` read of every asset registry record:
 * the pool program, filtered by nothing but the record's size and/or its
 * discriminator. Any filter on a mint, an asset id or other value is refused.
 */
export function isRegistryRead(method: string, params: unknown): boolean {
  if (method !== "getProgramAccounts" || !Array.isArray(params) || params[0] !== SHIELDED_POOL) return false;
  const config = params[1] as Record<string, unknown> | undefined;
  if (config === undefined || Object.keys(config).some((key) => !["encoding", "filters", "commitment"].includes(key))) return false;
  const filters = config["filters"];
  if (!Array.isArray(filters) || filters.length === 0) return false;
  return filters.every((filter: unknown) => {
    if (filter === null || typeof filter !== "object") return false;
    const entry = filter as Record<string, unknown>;
    if (Object.keys(entry).length !== 1) return false;
    if ("dataSize" in entry) return Number(entry["dataSize"]) === RECORD_SIZE;
    const memcmp = entry["memcmp"] as Record<string, unknown> | undefined;
    if (memcmp === undefined || Object.keys(memcmp).some((key) => !["offset", "bytes", "encoding"].includes(key))) return false;
    return Number(memcmp["offset"]) === 0 && memcmp["bytes"] === DISCRIMINATOR_BASE58 && (memcmp["encoding"] ?? "base58") === "base58";
  });
}
