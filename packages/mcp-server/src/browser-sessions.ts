import { randomUUID } from "node:crypto";
import type { DrivablePage, DrivablePageOptions } from "@hypercrawl/core";
import type { PageDriver } from "@hypercrawl/agent";

/** A live session: the owned page handle plus the driver bound to it. */
export interface SessionEntry {
  tenantId: string;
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
  private readonly opener: BrowserSessionStoreOptions["open"];
  private readonly maxSessions: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(opts: BrowserSessionStoreOptions) {
    this.opener = opts.open;
    this.maxSessions = opts.maxSessions ?? 4;
    this.ttlMs = opts.ttlMs ?? 5 * 60_000;
    this.now = opts.now ?? Date.now;
  }

  /** Open a session. Throws `max_sessions` when the cap is already met. */
  async open(opts: DrivablePageOptions, tenantId = "local"): Promise<string> {
    if (this.sessions.size >= this.maxSessions) {
      throw new Error(
        `max_sessions: ${this.sessions.size}/${this.maxSessions} browser sessions are open. ` +
          `Close one with hypercrawl_browser_close, or raise HYPERCRAWL_MAX_SESSIONS.`,
      );
    }
    const { drivable, driver } = await this.opener(opts);
    const id = randomUUID();
    const t = this.now();
    this.sessions.set(id, { tenantId, drivable, driver, openedAt: t, lastUsedAt: t });
    return id;
  }

  /** Fetch a session and mark it active (resets its idle clock). */
  get(id: string, tenantId = "local"): SessionEntry | null {
    const s = this.sessions.get(id);
    if (!s || s.tenantId !== tenantId) return null;
    s.lastUsedAt = this.now();
    return s;
  }

  /**
   * Release a session. Returns false for an unknown id. A close() that throws
   * (page already gone) still drops the entry — otherwise a dead handle would
   * occupy a slot forever.
   */
  async close(id: string, tenantId = "local"): Promise<boolean> {
    const entry = this.sessions.get(id);
    if (!entry || entry.tenantId !== tenantId) return false;
    return this.release(id);
  }

  private async release(id: string): Promise<boolean> {
    const s = this.sessions.get(id);
    if (!s) return false;
    this.sessions.delete(id);
    try {
      await s.drivable.close();
    } catch {
      // Handle is gone; reclaiming the slot is what mattered.
    }
    return true;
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

  /** Close every session idle beyond the TTL. Returns how many were swept. */
  async sweep(): Promise<number> {
    const t = this.now();
    const stale = [...this.sessions.entries()]
      .filter(([, s]) => t - s.lastUsedAt > this.ttlMs)
      .map(([id]) => id);
    for (const id of stale) await this.release(id);
    return stale.length;
  }

  async closeAll(): Promise<void> {
    for (const id of [...this.sessions.keys()]) await this.release(id);
  }
}
