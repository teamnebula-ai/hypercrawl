import { randomUUID } from "node:crypto";
import type { DrivablePage, DrivablePageOptions } from "@hypercrawl/core";
import type { PageDriver } from "@hypercrawl/browser";

/** A live session: the owned page handle plus the driver bound to it. */
export interface SessionEntry {
  tenantId: string;
  linkedInProfile?: boolean;
  drivable: DrivablePage;
  driver: PageDriver;
  openedAt: number;
  lastUsedAt: number;
}

/** Listing row — no handles, safe to serialize into a tool response. */
export interface SessionInfo {
  id: string;
  url: string;
  openedAt: number;
  idleMs: number;
}

export interface BrowserSessionStoreOptions {
  /** Opens a live page + driver. Injected so tests need no browser. */
  open: (opts: DrivablePageOptions) => Promise<{ drivable: DrivablePage; driver: PageDriver }>;
  /** Hard cap on concurrent sessions. Default 4 (HYPERCRAWL_MAX_SESSIONS). */
  maxSessions?: number;
  /** Idle time before a session is swept. Default 5 minutes. */
  ttlMs?: number;
  /** Absolute lifetime cap: a session is closed this long after it opened, even while in use. */
  maxAgeMs?: number;
  /** Injected clock for tests. */
  now?: () => number;
}

/**
 * Bounded, TTL-swept store of live browser sessions.
 *
 * Each entry pins a real Chromium context, so on a single VM an unbounded store
 * is an outage waiting to happen — Ghost caps the same thing with
 * GHOST_MAX_CONTEXTS. The cap and the idle sweep live here so no individual
 * tool has to remember them.
 */
export class BrowserSessionStore {
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly owned = new Map<string, SessionEntry>();
  private readonly closing = new Map<string, Promise<void>>();
  private readonly pending = new Set<Promise<unknown>>();
  private pendingOpens = 0;
  private disposed = false;
  private disposal?: Promise<void>;
  private readonly opener: BrowserSessionStoreOptions["open"];
  private readonly maxSessions: number;
  private readonly ttlMs: number;
  private readonly maxAgeMs: number;
  private readonly now: () => number;

  constructor(opts: BrowserSessionStoreOptions) {
    this.opener = opts.open;
    this.maxSessions = opts.maxSessions ?? 4;
    this.ttlMs = opts.ttlMs ?? 5 * 60_000;
    this.maxAgeMs = opts.maxAgeMs ?? 20 * 60_000;
    if (!Number.isSafeInteger(this.maxSessions) || this.maxSessions < 1)
      throw new Error("Browser capacity must be a positive safe integer");
    if (!Number.isSafeInteger(this.ttlMs) || this.ttlMs < 1)
      throw new Error("Browser TTL must be a positive safe integer");
    this.now = opts.now ?? Date.now;
  }

  private track<T>(operation: Promise<T>): Promise<T> {
    this.pending.add(operation);
    void operation.then(() => this.pending.delete(operation), () => this.pending.delete(operation));
    return operation;
  }

  private closeOwned(id: string, entry: SessionEntry): Promise<void> {
    const existing = this.closing.get(id);
    if (existing) return existing;
    const operation = Promise.resolve().then(() => entry.drivable.close()).then(() => { this.owned.delete(id); });
    this.closing.set(id, operation);
    void operation.then(() => this.closing.delete(id), () => this.closing.delete(id));
    return operation;
  }

  /** Open a session. Throws `max_sessions` when the cap is already met. */
  async open(opts: DrivablePageOptions, tenantId = "local", profileOpener?: () => Promise<{ drivable: DrivablePage; driver: PageDriver }>): Promise<string> {
    if (this.disposed) throw new Error("browser session store is disposed");
    if (this.owned.size + this.pendingOpens >= this.maxSessions) {
      throw new Error(
        `max_sessions: ${this.owned.size + this.pendingOpens}/${this.maxSessions} browser pages are open, opening, or awaiting cleanup. ` +
          `Close one with hypercrawl_browser {action:"close"}, or raise HYPERCRAWL_MAX_SESSIONS.`,
      );
    }
    this.pendingOpens++;
    const opening = Promise.resolve().then(() => (profileOpener ? profileOpener() : this.opener(opts))).then((opened) => {
      this.pendingOpens--;
      const id = randomUUID();
      const entry = { tenantId, linkedInProfile: !!profileOpener, drivable: opened.drivable, driver: opened.driver, openedAt: 0, lastUsedAt: 0 };
      this.owned.set(id, entry);
      const t = this.now();
      entry.openedAt = t; entry.lastUsedAt = t;
      if (this.disposed) throw new Error("browser session store is disposed");
      this.sessions.set(id, entry);
      return id;
    }, (error: unknown) => { this.pendingOpens--; throw error; });
    return this.track(opening);
  }

  /** Fetch a session and mark it active (resets its idle clock). */
  get(id: string, tenantId = "local"): SessionEntry | null {
    const s = this.sessions.get(id);
    if (!s || s.tenantId !== tenantId) return null;
    s.lastUsedAt = this.now();
    return s;
  }

  /**
   * Release a visible session. Returns false for an unknown id. Failed closes
   * hide the entry but retain ownership and capacity until disposal retries.
   */
  async close(id: string, tenantId = "local"): Promise<boolean> {
    const s = this.sessions.get(id);
    if (!s || s.tenantId !== tenantId) return false;
    this.sessions.delete(id);
    // Keep failed handles owned so terminal disposal can retry or report them.
    return this.track(this.closeOwned(id, s).then(() => true, () => true));
  }

  list(tenantId = "local"): SessionInfo[] {
    const t = this.now();
    return [...this.sessions.entries()].filter(([, s]) => s.tenantId === tenantId).map(([id, s]) => ({
      id,
      url: s.driver.currentUrl(),
      openedAt: s.openedAt,
      idleMs: t - s.lastUsedAt,
    }));
  }

  /** Close every session idle beyond the TTL or older than the absolute cap. Returns how many were swept. */
  async sweep(): Promise<number> {
    const t = this.now();
    const stale = [...this.sessions.entries()]
      .filter(([, s]) => t - s.lastUsedAt > this.ttlMs || t - s.openedAt > this.maxAgeMs);
    return this.track((async () => {
      for (const [id, s] of stale) await this.close(id, s.tenantId);
      return stale.length;
    })());
  }

  async closeAll(): Promise<void> {
    return this.track((async () => {
      for (const [id, s] of [...this.sessions.entries()]) await this.close(id, s.tenantId);
    })());
  }

  /** Fence new opens and await all owned pages, including unfinished opens/closes. */
  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.disposed = true;
    this.sessions.clear();
    const disposal = (async () => {
      await Promise.allSettled([...this.pending]);
      const results = await Promise.allSettled([...this.owned].map(([id, entry]) => this.closeOwned(id, entry)));
      const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
      if (errors.length) throw new AggregateError(errors, "Failed to dispose browser sessions");
    })();
    this.disposal = disposal;
    // A later call may retry failed handles; the store stays closed to new opens.
    void disposal.catch(() => { if (this.disposal === disposal) this.disposal = undefined; });
    return disposal;
  }
}
