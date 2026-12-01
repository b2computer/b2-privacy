// The few Workers runtime types the relay uses, declared here so the relay
// typechecks with the repository's Node settings.

export interface DurableObjectId {
  toString(): string;
}

export interface DurableObjectStub {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

export interface DurableObjectNamespace {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): DurableObjectStub;
}

export interface DurableObjectStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(entries: Record<string, unknown>): Promise<void>;
  delete(keys: string[]): Promise<number>;
  list<T>(options: { prefix: string }): Promise<Map<string, T>>;
  getAlarm(): Promise<number | null>;
  setAlarm(time: number): Promise<void>;
}

export interface DurableObjectState {
  readonly storage: DurableObjectStorage;
}

export interface Env {
  /** Secret: the fee payer's secret key, 64 bytes as a JSON array or base58. */
  readonly RELAY_KEYPAIR?: string;
  /** Secret: the Solana RPC the relay simulates and sends through. */
  readonly RPC_URL?: string;
  /** Empty: every submit is refused with NOT_ALLOWED. */
  readonly VAULT_PROGRAM_ID?: string;
  /** Secret: the per-deploy salt client addresses are hashed with before storage. */
  readonly RELAY_IP_SALT?: string;
  readonly MAX_COST_LAMPORTS?: string;
  readonly RELAY_MIN_BALANCE_LAMPORTS?: string;
  readonly RELAY_DAILY_CAP_LAMPORTS?: string;
  readonly RELAY_IP_LIMIT_PER_HOUR?: string;
  readonly LEDGER: DurableObjectNamespace;
}
