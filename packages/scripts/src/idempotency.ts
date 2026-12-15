/**
 * Idempotency records: the same key never performs a script's irreversible step
 * twice. The runtime CLAIMS the key (atomically) immediately before the first
 * irreversible step and SETTLES it afterwards. A claim is never released once the
 * irreversible step may have run, so a crash leaves a "pending" record that
 * blocks a repeat rather than risking a double post. The one exception is an error
 * the driver raises before it presses anything (a pacing refusal, a target that does
 * not resolve): the runtime RELEASES that claim, so a retry can run.
 */

export type IdempotencyStatus =
  /** Claimed; the irreversible step is about to run or its outcome is unknown (crash). */
  | "pending"
  /** Performed and verified. */
  | "succeeded"
  /** Performed, but the postconditions did not verify. */
  | "unverified"
  /** The irreversible step threw: it may or may not have taken effect. */
  | "in_doubt";

export interface IdempotencyRecord {
  scope: string;
  key: string;
  scriptId: string;
  scriptVersion: number;
  status: IdempotencyStatus;
  result?: unknown;
  createdAt: string;
  updatedAt: string;
}

export interface ClaimRequest {
  scope: string;
  key: string;
  scriptId: string;
  scriptVersion: number;
}

export type ClaimResult = { claimed: true } | { claimed: false; existing: IdempotencyRecord };

export interface IdempotencyStore {
  get(scope: string, key: string): Promise<IdempotencyRecord | null>;
  /** Atomically create a pending record; if one exists, return it instead. */
  claim(req: ClaimRequest): Promise<ClaimResult>;
  settle(scope: string, key: string, status: Exclude<IdempotencyStatus, "pending">, result?: unknown): Promise<void>;
  /**
   * Drop a still-pending claim whose irreversible step is known not to have run
   * (the press was refused or never reached). A settled record is never released.
   */
  release(scope: string, key: string): Promise<void>;
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private records = new Map<string, IdempotencyRecord>();

  private id(scope: string, key: string): string {
    return `${scope}\u0000${key}`;
  }

  size(): number {
    return this.records.size;
  }

  async get(scope: string, key: string): Promise<IdempotencyRecord | null> {
    const r = this.records.get(this.id(scope, key));
    return r ? structuredClone(r) : null;
  }

  async claim(req: ClaimRequest): Promise<ClaimResult> {
    // Synchronous check-and-set: atomic within one process.
    const id = this.id(req.scope, req.key);
    const existing = this.records.get(id);
    if (existing) return { claimed: false, existing: structuredClone(existing) };
    const now = new Date().toISOString();
    this.records.set(id, { ...req, status: "pending", createdAt: now, updatedAt: now });
    return { claimed: true };
  }

  async settle(scope: string, key: string, status: Exclude<IdempotencyStatus, "pending">, result?: unknown): Promise<void> {
    const r = this.records.get(this.id(scope, key));
    if (!r) throw new Error("settle: no claim for this key");
    r.status = status;
    r.result = result === undefined ? undefined : structuredClone(result);
    r.updatedAt = new Date().toISOString();
  }

  async release(scope: string, key: string): Promise<void> {
    const id = this.id(scope, key);
    if (this.records.get(id)?.status === "pending") this.records.delete(id);
  }
}
