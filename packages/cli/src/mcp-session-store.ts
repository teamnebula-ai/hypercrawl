/**
 * Which replica owns each live MCP browser session.
 *
 * The MCP protocol layer is already stateless (`sessionIdGenerator: undefined`):
 * every HTTP POST builds its own protocol server, so `initialize` on replica A and
 * `tools/list` on replica B both work with no shared state. What cannot move is a
 * live browser session (`hypercrawl_browser_open` returns a `sessionId` backed by a
 * Chromium page in one process). This store records `sessionId -> owner URL` so a
 * request for that session landing on another replica is forwarded to its owner
 * (see mcp-session-router.ts).
 *
 * Memory store: one process (or several server instances in one process, as in
 * tests). Postgres store: `hypercrawl.mcp_session_owners`, tenant-scoped with RLS.
 */
import { sql } from "@hypercrawl/db/orm";
import { withTenantContext, type Db } from "@hypercrawl/db";

export interface SessionOwnerStore {
  readonly kind: "memory" | "postgres";
  claim(tenantId: string, sessionId: string, ownerUrl: string, ttlMs: number): Promise<void>;
  /** The owner URL of a live session, or null when unknown or expired. */
  lookup(tenantId: string, sessionId: string): Promise<string | null>;
  release(tenantId: string, sessionId: string): Promise<void>;
}

export class MemorySessionOwnerStore implements SessionOwnerStore {
  readonly kind = "memory" as const;
  private readonly owners = new Map<string, { tenantId: string; ownerUrl: string; expiresAt: number }>();
  constructor(private readonly now: () => number = Date.now) {}

  async claim(tenantId: string, sessionId: string, ownerUrl: string, ttlMs: number): Promise<void> {
    const t = this.now();
    for (const [id, row] of this.owners) if (row.expiresAt <= t) this.owners.delete(id);
    this.owners.set(sessionId, { tenantId, ownerUrl, expiresAt: t + ttlMs });
  }

  async lookup(tenantId: string, sessionId: string): Promise<string | null> {
    const row = this.owners.get(sessionId);
    if (!row || row.tenantId !== tenantId || row.expiresAt <= this.now()) return null;
    return row.ownerUrl;
  }

  async release(tenantId: string, sessionId: string): Promise<void> {
    const row = this.owners.get(sessionId);
    if (row?.tenantId === tenantId) this.owners.delete(sessionId);
  }
}

type TenantRunner = <T>(tenantId: string, fn: (db: Db) => Promise<T>) => Promise<T>;

export class PostgresSessionOwnerStore implements SessionOwnerStore {
  readonly kind = "postgres" as const;
  constructor(private readonly inTenant: TenantRunner = withTenantContext) {}

  async claim(tenantId: string, sessionId: string, ownerUrl: string, ttlMs: number): Promise<void> {
    await this.inTenant(tenantId, async (db) => {
      await db.execute(sql`DELETE FROM hypercrawl.mcp_session_owners WHERE tenant_id = ${tenantId} AND expires_at <= now()`);
      await db.execute(sql`
        INSERT INTO hypercrawl.mcp_session_owners (session_id, tenant_id, owner_url, expires_at)
        VALUES (${sessionId}, ${tenantId}, ${ownerUrl}, now() + make_interval(secs => ${ttlMs / 1000}))
        ON CONFLICT (session_id) DO UPDATE SET owner_url = excluded.owner_url, expires_at = excluded.expires_at`);
    });
  }

  async lookup(tenantId: string, sessionId: string): Promise<string | null> {
    return this.inTenant(tenantId, async (db) => {
      const result = await db.execute(sql`
        SELECT owner_url FROM hypercrawl.mcp_session_owners
        WHERE session_id = ${sessionId} AND tenant_id = ${tenantId} AND expires_at > now()`);
      const row = (result as unknown as { rows: Array<{ owner_url?: string }> }).rows[0];
      return row?.owner_url ?? null;
    });
  }

  async release(tenantId: string, sessionId: string): Promise<void> {
    await this.inTenant(tenantId, (db) =>
      db.execute(sql`DELETE FROM hypercrawl.mcp_session_owners WHERE session_id = ${sessionId} AND tenant_id = ${tenantId}`));
  }
}

/** HYPERCRAWL_SESSION_STORE: auto (Postgres when DATABASE_URL is set) | memory | postgres. */
export function createSessionOwnerStore(env: NodeJS.ProcessEnv = process.env): SessionOwnerStore {
  const mode = env.HYPERCRAWL_SESSION_STORE ?? "auto";
  if (mode === "postgres" || (mode !== "memory" && env.DATABASE_URL)) return new PostgresSessionOwnerStore();
  return new MemorySessionOwnerStore();
}

/** A browser session lives at most 20 minutes (BrowserSessionStore maxAge) plus one sweep interval. */
export const SESSION_OWNER_TTL_MS = 21 * 60_000;

interface SessionStoreLike {
  open(opts: unknown, tenantId?: string, ...rest: unknown[]): Promise<string>;
  close(id: string, tenantId?: string): Promise<boolean>;
}

/**
 * Record ownership of every session this replica opens, and drop it on close.
 * Patches the store instance (sweep/closeAll call `this.close`, so they release
 * too). Returns a function that releases every claim, for shutdown.
 */
export function trackSessionOwnership(
  store: SessionStoreLike,
  owners: SessionOwnerStore,
  selfUrl: string,
  opts: { ttlMs?: number; onError?: (error: unknown) => void } = {},
): () => Promise<void> {
  const ttlMs = opts.ttlMs ?? SESSION_OWNER_TTL_MS;
  const onError = opts.onError ?? ((error: unknown) =>
    console.error(`hypercrawl: session ownership store failed: ${error instanceof Error ? error.message : String(error)}`));
  const claimed = new Map<string, string>();
  const open = store.open.bind(store);
  const close = store.close.bind(store);
  store.open = async (o: unknown, tenantId = "local", ...rest: unknown[]) => {
    const id = await open(o, tenantId, ...rest);
    // Ownership failure degrades to single-replica behaviour; the session still works here.
    try { await owners.claim(tenantId, id, selfUrl, ttlMs); claimed.set(id, tenantId); } catch (error) { onError(error); }
    return id;
  };
  store.close = async (id: string, tenantId?: string) => {
    const closed = await close(id, tenantId);
    const owner = claimed.get(id);
    if (closed && owner !== undefined) {
      claimed.delete(id);
      await owners.release(owner, id).catch(onError);
    }
    return closed;
  };
  return async () => {
    const all = [...claimed];
    claimed.clear();
    await Promise.all(all.map(([id, tenantId]) => owners.release(tenantId, id).catch(onError)));
  };
}
