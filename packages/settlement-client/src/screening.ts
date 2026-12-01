/** Address screening: a market maker asks before it takes funds from or sends funds to an address. */
export interface Screening {
  check(address: string): Promise<"allow" | "deny">;
}

/** The default: allows every address. */
export const allowAll: Screening = Object.freeze({ check: async () => "allow" as const });
