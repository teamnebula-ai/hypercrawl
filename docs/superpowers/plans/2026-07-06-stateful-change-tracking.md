# Stateful Change Tracking + Data-Intent Hashing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `hypercrawl_crawl_site` gains `track: true` — the server persists each stream's `{url: hash}` baseline in Postgres and auto-classifies changes across crawls, for both markdown and data intents.

**Architecture:** Approach A from the approved spec (`docs/superpowers/specs/2026-07-06-hypercrawl-stateful-change-tracking-design.md`): one `crawl_snapshots` row per (tenant, stream) holding the whole jsonb hash map; diffing stays in the existing pure functions (`classifyChange`/`removedUrls`); a `SnapshotStore` repository mirrors `SessionStore`; the MCP controller gets a structural `snapshots` seam. A new pure `dataHash` (canonical JSON → sha256) lets `intent=data` reuse the same classification model.

**Tech Stack:** TypeScript, drizzle-orm/drizzle-kit (Postgres + RLS), zod, vitest, @testcontainers/postgresql.

## Global Constraints

- Every tracking failure is NON-FATAL and LOUD: the crawl result is always returned; failures surface in `tracking.error` (precedent: `upsertApiTemplate` catch-and-log in `packages/mcp-server/src/index.ts:467`).
- `track` OVERRIDES `previousHashes` when both are passed; the override is recorded in `tracking.note`.
- A failed baseline READ must never classify (unknown baseline ≠ empty baseline); a genuinely missing row classifies everything `"new"`.
- Stateless `previousHashes` behavior (PR #103) must not change for markdown intent.
- RLS on `crawl_snapshots` identical to the other tenant tables (`tenant_id = current_tenant_id()`, role `hypercrawlApp`).
- Conventional Commits; never `--no-verify`; branch `feat/be-stateful-change-tracking` (already exists, stacked on `feat/be-traversal-enhancements`).
- Postgres-backed suites guard with `hasContainerRuntime()` / `describe.skipIf` — never hard-fail where Docker is absent.
- Run tests per file with `npx vitest run <path>`; full gate is `npm test` + `npm run typecheck`.

---

### Task 1: `crawl_snapshots` schema + migration + RLS test

**Files:**
- Modify: `packages/db/src/schema.ts` (add table after `capabilityMemory`, add type exports, update header comment "Six tables" → "Seven tables")
- Create: `packages/db/drizzle/0002_*.sql` (generated — do not hand-write)
- Test: `packages/db/src/__tests__/rls.test.ts` (extend)

**Interfaces:**
- Consumes: existing `tenants`, `hypercrawlApp`, drizzle helpers already imported in `schema.ts`.
- Produces: `crawlSnapshots` drizzle table (columns: `id`, `tenantId`, `streamKey`, `intent`, `seedUrl`, `hashes: Record<string,string>`, `pageCount`, `createdAt`, `updatedAt`); type exports `CrawlSnapshotRow` / `NewCrawlSnapshotRow`. Unique on `(tenant_id, stream_key)` named `uq_crawl_snapshots_tenant_stream` (this backs the lookup — no separate index needed).

- [ ] **Step 1: Write the failing RLS test**

Append inside `describe.skipIf(!RUN)("RLS cross-tenant isolation", ...)` in `packages/db/src/__tests__/rls.test.ts` (tenants `A`/`B` are already seeded by the suite; `asTenant` helper already exists):

```ts
it("tenant A sees only its own crawl_snapshots (B invisible)", async () => {
  await admin.query(
    `INSERT INTO crawl_snapshots (tenant_id, stream_key, intent, seed_url, hashes, page_count)
     VALUES ('A', 'https://a.com/#markdown', 'markdown', 'https://a.com/', '{"https://a.com/":"h1"}', 1),
            ('B', 'https://b.com/#markdown', 'markdown', 'https://b.com/', '{"https://b.com/":"h2"}', 1)`
  );
  const rows = await asTenant("A", async (c) => {
    const r = await c.query<{ tenant_id: string; stream_key: string }>(
      "SELECT tenant_id, stream_key FROM crawl_snapshots"
    );
    return r.rows;
  });
  expect(rows).toHaveLength(1);
  expect(rows[0]!.tenant_id).toBe("A");
  expect(rows[0]!.stream_key).toBe("https://a.com/#markdown");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/db/src/__tests__/rls.test.ts`
Expected: FAIL with `relation "crawl_snapshots" does not exist` (or the whole suite SKIPPED if no Docker — then start colima first: `colima start`).

- [ ] **Step 3: Add the table to the schema**

In `packages/db/src/schema.ts`, after the `capabilityMemory` block and before TYPE EXPORTS:

```ts
// =============================================================================
// CRAWL SNAPSHOTS
// =============================================================================

/**
 * Crawl snapshots — stateful change tracking for hypercrawl_crawl_site. One row
 * = the LATEST {url: hash} baseline for one tracked stream (tenant + stream_key).
 * The diff itself runs in code (@hypercrawl/core classifyChange/removedUrls);
 * this table is storage only. `intent` rides on the row (not the key): a stream
 * never mixes markdown and data hashes — an intent mismatch on load is treated
 * as no-baseline and the save overwrites (see the 2026-07-06 design spec).
 */
export const crawlSnapshots = pgTable(
  "crawl_snapshots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    /** Caller's `trackAs`, or the default `${origin}${pathname}#${intent}` key. */
    streamKey: text("stream_key").notNull(),
    intent: text("intent").notNull(),
    /** Observability: the seed URL of the crawl that produced this baseline. */
    seedUrl: text("seed_url").notNull(),
    hashes: jsonb("hashes").$type<Record<string, string>>().notNull(),
    /** Object.keys(hashes).length — listings without loading the map. */
    pageCount: integer("page_count").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("uq_crawl_snapshots_tenant_stream").on(table.tenantId, table.streamKey),
    pgPolicy("hc_crawl_snapshots", {
      as: "permissive",
      for: "all",
      to: hypercrawlApp,
      using: sql`tenant_id = current_tenant_id()`,
      withCheck: sql`tenant_id = current_tenant_id()`,
    }),
  ]
).enableRLS();
```

And in TYPE EXPORTS:

```ts
export type CrawlSnapshotRow = typeof crawlSnapshots.$inferSelect;
export type NewCrawlSnapshotRow = typeof crawlSnapshots.$inferInsert;
```

Also change the header comment's `Six tables forming the SaaS data foundation.` to `Seven tables forming the SaaS data foundation.`

- [ ] **Step 4: Generate the migration**

Run: `cd packages/db && DATABASE_URL=postgres://placeholder npm run db:generate && cd ../..`
Expected: a new `packages/db/drizzle/0002_<slug>.sql` containing `CREATE TABLE "crawl_snapshots"`, the unique constraint, `ENABLE ROW LEVEL SECURITY`, and `CREATE POLICY "hc_crawl_snapshots"`. Inspect it — it must NOT touch existing tables.

- [ ] **Step 5: Run test to verify it passes**

Run: `npx vitest run packages/db/src/__tests__/rls.test.ts`
Expected: PASS (test-helpers apply ALL `NNNN_*.sql` in order, so 0002 lands automatically).

- [ ] **Step 6: Commit**

```bash
git add packages/db/src/schema.ts packages/db/drizzle/
git commit -m "feat(db): crawl_snapshots table + RLS for stateful change tracking"
```

---

### Task 2: `dataHash` — canonical-JSON fingerprint (pure, core)

**Files:**
- Modify: `packages/core/src/content-hash.ts`
- Test: `packages/core/src/content-hash.test.ts` (extend)
- Modify (only if needed): `packages/core/src/index.ts` — check how `contentHash` is exported; add `dataHash` to the same export statement.

**Interfaces:**
- Produces: `export function dataHash(data: unknown): string` — sha256 hex of the canonical JSON (object keys sorted recursively, array order preserved, `undefined` members dropped); throws `Error` on non-JSON-serializable input. Re-exported from `@hypercrawl/core`.

- [ ] **Step 1: Write the failing tests**

Append to `packages/core/src/content-hash.test.ts`:

```ts
describe("dataHash", () => {
  it("is invariant to object key order, recursively", () => {
    const a = dataHash({ b: 1, a: { d: 2, c: 3 } });
    const b = dataHash({ a: { c: 3, d: 2 }, b: 1 });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is sensitive to array order (arrays are data, not sets)", () => {
    expect(dataHash({ items: [1, 2] })).not.toBe(dataHash({ items: [2, 1] }));
  });

  it("distinguishes values and handles null + nesting", () => {
    expect(dataHash({ a: 1 })).not.toBe(dataHash({ a: "1" }));
    expect(dataHash(null)).toBe(dataHash(null));
    expect(dataHash({ a: null })).not.toBe(dataHash({}));
    expect(dataHash([{ x: [{ y: 0 }] }])).toBe(dataHash([{ x: [{ y: 0 }] }]));
  });

  it("drops undefined object members (matches JSON semantics)", () => {
    expect(dataHash({ a: 1, gone: undefined })).toBe(dataHash({ a: 1 }));
  });

  it("throws on non-serializable input", () => {
    expect(() => dataHash(undefined)).toThrow();
    expect(() => dataHash(() => 0)).toThrow();
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => dataHash(circular)).toThrow();
  });
});
```

Add `dataHash` to the existing import from `./content-hash.js` at the top of the test file, and `describe` to the vitest import if not already there.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run packages/core/src/content-hash.test.ts`
Expected: FAIL — `dataHash` is not exported.

- [ ] **Step 3: Implement**

Append to `packages/core/src/content-hash.ts`:

```ts
/**
 * Stable fingerprint (sha256 hex) of a structured-data payload — the data-intent
 * counterpart of contentHash. Canonical JSON: object keys sorted recursively so
 * key order never affects the hash; array order DOES (arrays are data, not sets);
 * `undefined` members drop (JSON semantics). Throws on input JSON cannot
 * represent (undefined, functions, circular refs) — callers only hash pages that
 * actually produced data.
 */
export function dataHash(data: unknown): string {
  const json = JSON.stringify(sortKeys(data));
  if (json === undefined) throw new Error("dataHash: value is not JSON-serializable");
  return createHash("sha256").update(json, "utf8").digest("hex");
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return Object.fromEntries(entries.map(([k, v]) => [k, sortKeys(v)]));
  }
  return value;
}
```

(`createHash` is already imported at the top of the file. Circular refs throw inside `JSON.stringify` — TypeError is fine, the test only asserts a throw.)

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run packages/core/src/content-hash.test.ts`
Expected: PASS (all — including the pre-existing contentHash/classifyChange tests).

- [ ] **Step 5: Verify the re-export and commit**

Check `packages/core/src/index.ts`: if it re-exports named symbols from `./content-hash.js`, add `dataHash`; if it uses `export *`, nothing to do. Then:

```bash
npm run typecheck
git add packages/core/src/content-hash.ts packages/core/src/content-hash.test.ts packages/core/src/index.ts
git commit -m "feat(core): dataHash — canonical-JSON fingerprint for data-intent tracking"
```

---

### Task 3: `SnapshotStore` repository (registry)

**Files:**
- Create: `packages/registry/src/snapshots.ts`
- Test: `packages/registry/src/snapshots.test.ts`
- Modify: `packages/registry/src/index.ts` (add `export * from "./snapshots.js";`)

**Interfaces:**
- Consumes: `crawlSnapshots` table + `getDb`/`Db` from `@hypercrawl/db` (Task 1); `startRegistryTestDb`/`stopRegistryTestDb`/`hasContainerRuntime` from `./test-helpers.js`.
- Produces:

```ts
export interface CrawlSnapshot {
  streamKey: string;
  intent: "markdown" | "data";
  seedUrl: string;
  hashes: Record<string, string>;
  updatedAt: Date;
}
export class SnapshotStore {
  constructor(db?: Db);
  loadSnapshot(tenantId: string, streamKey: string): Promise<CrawlSnapshot | null>;
  saveSnapshot(tenantId: string, snap: Omit<CrawlSnapshot, "updatedAt">): Promise<void>;
}
```

- [ ] **Step 1: Write the failing tests**

Create `packages/registry/src/snapshots.test.ts`:

```ts
/**
 * SnapshotStore tests — against an EPHEMERAL Postgres (testcontainers).
 * Proves: load-missing → null; save→load round-trip; upsert replaces the
 * baseline; tenant isolation in code; page_count maintained.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { SnapshotStore } from "./snapshots.js";
import {
  startRegistryTestDb,
  stopRegistryTestDb,
  hasContainerRuntime,
  type RegistryTestEnv,
} from "./test-helpers.js";

const RUN = hasContainerRuntime();
let env: RegistryTestEnv;
let store: SnapshotStore;

if (RUN) {
  beforeAll(async () => {
    env = await startRegistryTestDb(["local", "other"]);
    store = new SnapshotStore(env.db);
  }, 180_000);

  afterAll(async () => {
    await stopRegistryTestDb(env);
  });
}

describe.skipIf(!RUN)("SnapshotStore (per-tenant crawl baselines)", () => {
  it("loadSnapshot returns null for a stream with no baseline", async () => {
    expect(await store.loadSnapshot("local", "https://x.test/#markdown")).toBeNull();
  });

  it("save → load round-trips the snapshot", async () => {
    await store.saveSnapshot("local", {
      streamKey: "https://x.test/#markdown",
      intent: "markdown",
      seedUrl: "https://x.test/",
      hashes: { "https://x.test/": "h1", "https://x.test/a": "h2" },
    });
    const got = await store.loadSnapshot("local", "https://x.test/#markdown");
    expect(got).not.toBeNull();
    expect(got!.intent).toBe("markdown");
    expect(got!.seedUrl).toBe("https://x.test/");
    expect(got!.hashes).toEqual({ "https://x.test/": "h1", "https://x.test/a": "h2" });
    expect(got!.updatedAt).toBeInstanceOf(Date);
  });

  it("saveSnapshot replaces an existing baseline for the same (tenant, stream)", async () => {
    await store.saveSnapshot("local", {
      streamKey: "https://dupe.test/#data",
      intent: "data",
      seedUrl: "https://dupe.test/",
      hashes: { "https://dupe.test/": "old" },
    });
    await store.saveSnapshot("local", {
      streamKey: "https://dupe.test/#data",
      intent: "data",
      seedUrl: "https://dupe.test/",
      hashes: { "https://dupe.test/": "new", "https://dupe.test/b": "b1" },
    });
    const got = await store.loadSnapshot("local", "https://dupe.test/#data");
    expect(got!.hashes).toEqual({ "https://dupe.test/": "new", "https://dupe.test/b": "b1" });
    // exactly one row for the stream
    const r = await env.admin.query(
      "SELECT page_count FROM crawl_snapshots WHERE tenant_id = $1 AND stream_key = $2",
      ["local", "https://dupe.test/#data"],
    );
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]!.page_count).toBe(2);
  });

  it("tenant isolation: another tenant cannot load the stream", async () => {
    expect(await store.loadSnapshot("other", "https://x.test/#markdown")).toBeNull();
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run packages/registry/src/snapshots.test.ts`
Expected: FAIL — cannot resolve `./snapshots.js`.

- [ ] **Step 3: Implement the store**

Create `packages/registry/src/snapshots.ts`:

```ts
/**
 * Per-tenant crawl-snapshot store — the persistence half of hypercrawl_crawl_site's
 * stateful change tracking (2026-07-06 design spec). One row per (tenant, stream):
 * the LATEST {url: hash} baseline. The diff runs in @hypercrawl/core's pure
 * functions; this store only loads/saves the map.
 *
 * Backed by @hypercrawl/db's SERVICE client (BYPASSRLS) like SessionStore;
 * tenant isolation is enforced in code by filtering tenant_id explicitly.
 */

import { and, eq } from "drizzle-orm";
import { getDb, crawlSnapshots, type Db } from "@hypercrawl/db";

export interface CrawlSnapshot {
  streamKey: string;
  intent: "markdown" | "data";
  seedUrl: string;
  hashes: Record<string, string>;
  updatedAt: Date;
}

export class SnapshotStore {
  private _db: Db | undefined;

  /**
   * @param db Service-role drizzle client. When omitted, the lazy service
   *   client (getDb()) is resolved on FIRST METHOD CALL — never at
   *   construction. Tests inject a client bound to an ephemeral Postgres.
   */
  constructor(db?: Db) {
    this._db = db;
  }

  private get db(): Db {
    if (!this._db) this._db = getDb();
    return this._db;
  }

  /** The stream's stored baseline, or null when the stream has none yet. */
  async loadSnapshot(tenantId: string, streamKey: string): Promise<CrawlSnapshot | null> {
    const rows = await this.db
      .select({
        streamKey: crawlSnapshots.streamKey,
        intent: crawlSnapshots.intent,
        seedUrl: crawlSnapshots.seedUrl,
        hashes: crawlSnapshots.hashes,
        updatedAt: crawlSnapshots.updatedAt,
      })
      .from(crawlSnapshots)
      .where(and(eq(crawlSnapshots.tenantId, tenantId), eq(crawlSnapshots.streamKey, streamKey)))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    return { ...row, intent: row.intent as CrawlSnapshot["intent"] };
  }

  /** Insert-or-replace the stream's baseline (one baseline per stream). */
  async saveSnapshot(tenantId: string, snap: Omit<CrawlSnapshot, "updatedAt">): Promise<void> {
    const pageCount = Object.keys(snap.hashes).length;
    await this.db
      .insert(crawlSnapshots)
      .values({
        tenantId,
        streamKey: snap.streamKey,
        intent: snap.intent,
        seedUrl: snap.seedUrl,
        hashes: snap.hashes,
        pageCount,
      })
      .onConflictDoUpdate({
        target: [crawlSnapshots.tenantId, crawlSnapshots.streamKey],
        set: {
          intent: snap.intent,
          seedUrl: snap.seedUrl,
          hashes: snap.hashes,
          pageCount,
          updatedAt: new Date(),
        },
      });
  }
}
```

(No module-level convenience wrappers — `SessionStore`'s exist for the CLI; nothing consumes snapshot wrappers. YAGNI.)

Add to `packages/registry/src/index.ts`:

```ts
export * from "./snapshots.js";
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run packages/registry/src/snapshots.test.ts`
Expected: PASS (4 tests, or suite skipped without Docker — don't proceed on skip; start colima).

- [ ] **Step 5: Commit**

```bash
npm run typecheck
git add packages/registry/src/snapshots.ts packages/registry/src/snapshots.test.ts packages/registry/src/index.ts
git commit -m "feat(registry): SnapshotStore repository for crawl change-tracking baselines"
```

---

### Task 4: Stateless change classification for `intent=data`

**Files:**
- Modify: `packages/mcp-server/src/site-tools.ts` (`crawlData`, `DataPage`, imports)
- Test: `packages/mcp-server/src/site-tools.test.ts` (extend)

**Interfaces:**
- Consumes: `dataHash` from `@hypercrawl/core` (Task 2); existing `classifyChange`, `removedUrls`.
- Produces: `DataPage` gains `dataHash?: string; change?: string`; `crawlData`'s return gains `removed?: string[]` (present only when `previousHashes` was passed). Pages with no `data` get neither `dataHash` nor `change`, and are NOT listed in `removed` (they were seen).

- [ ] **Step 1: Write the failing test**

Append to `packages/mcp-server/src/site-tools.test.ts` (follow the file's existing fake-`runAcquire` pattern for data-intent tests — a `connect`-style helper that passes `runAcquire` into `registerSiteTools`):

```ts
it("intent=data + previousHashes classifies via dataHash; extraction failures are neither removed nor classified", async () => {
  const server = new McpServer({ name: "t", version: "0" });
  registerSiteTools(server, {
    fetchHtml: async (url) => SITE[url] ?? "",
    registry: { recordRequest: async () => undefined },
    tenantId: "t",
    runAcquire: async (url) =>
      url === "https://x.test/b"
        ? { blocked: true, reason: "no data" }               // extraction fails
        : { data: { page: url }, via: "api" },               // stable payload
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(a), c.connect(b)]);

  // Baseline: "/" unchanged, "/a" changed, "/gone" removed; "/b" was in the
  // baseline but fails extraction this run -> must NOT be reported removed.
  const first = parse(await c.callTool({
    name: "hypercrawl_crawl_site",
    arguments: { url: "https://x.test/", intent: "data", maxPages: 10 },
  }));
  const hashOf = (u: string) => first.pages.find((p: any) => p.url === u)?.dataHash;
  expect(hashOf("https://x.test/")).toMatch(/^[0-9a-f]{64}$/);
  expect(first.pages.find((p: any) => p.url === "https://x.test/b").dataHash).toBeUndefined();

  const out = parse(await c.callTool({
    name: "hypercrawl_crawl_site",
    arguments: {
      url: "https://x.test/",
      intent: "data",
      maxPages: 10,
      previousHashes: {
        "https://x.test/": hashOf("https://x.test/"),   // same payload -> unchanged
        "https://x.test/a": "0".repeat(64),             // different -> changed
        "https://x.test/b": "1".repeat(64),             // seen but no data -> not removed, no change
        "https://x.test/gone": "2".repeat(64),          // not seen -> removed
      },
    },
  }));
  const page = (u: string) => out.pages.find((p: any) => p.url === u);
  expect(page("https://x.test/").change).toBe("unchanged");
  expect(page("https://x.test/a").change).toBe("changed");
  expect(page("https://x.test/b").change).toBeUndefined();
  expect(out.removed).toEqual(["https://x.test/gone"]);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/mcp-server/src/site-tools.test.ts`
Expected: FAIL — `dataHash` undefined on data pages / `removed` missing.

- [ ] **Step 3: Implement in `crawlData`**

In `packages/mcp-server/src/site-tools.ts`:

1. Add `dataHash` to the `@hypercrawl/core` import.
2. Extend `DataPage`:

```ts
interface DataPage {
  url: string;
  data?: unknown;
  markdown?: string;
  via: string;
  ok: boolean;
  error?: string;
  /** sha256 of the canonical JSON of `data` (present only when data was extracted). */
  dataHash?: string;
  change?: string;
}
```

3. In `crawlData`, change the return type to `Promise<{ pages: DataPage[]; count: number; stoppedReason: string; removed?: string[] }>`, and inside the per-URL loop, after `spentSlot += ...`, replace the `pages.push({...})` with:

```ts
    let hash: string | undefined;
    if (!o.blocked && o.data !== undefined) {
      try {
        hash = dataHash(o.data);
      } catch {
        hash = undefined; // non-serializable payload -> untracked, not fatal
      }
    }
    const change = hash ? classifyChange(url, hash, a.previousHashes) : undefined;
    pages.push({
      url,
      ...(o.data !== undefined ? { data: o.data } : {}),
      ...(o.markdown !== undefined ? { markdown: o.markdown } : {}),
      via: o.via ?? "none",
      ok: !o.blocked,
      ...(o.blocked && o.reason ? { error: o.reason } : {}),
      ...(hash ? { dataHash: hash } : {}),
      ...(change ? { change } : {}),
    });
```

4. Before the final return, compute `removed` against every successfully CRAWLED url — every `pages` entry, ok or blocked, was successfully crawled during traversal (a page whose extraction failed still exists, so it is seen, not removed):

```ts
  const removed = removedUrls(a.previousHashes, pages.map((p) => p.url));
  return { pages, count: pages.length, stoppedReason, ...(a.previousHashes ? { removed } : {}) };
```

5. Update the tool description's CHANGE TRACKING sentence to say it works for both intents: replace `CHANGE TRACKING (markdown intent):` with `CHANGE TRACKING (both intents):` and append `intent=data pages carry a dataHash of their extracted data instead.` after the contentHash sentence.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run packages/mcp-server/src/site-tools.test.ts`
Expected: PASS (new test + all pre-existing ones — the stateless markdown tests are the regression gate).

- [ ] **Step 5: Commit**

```bash
npm run typecheck
git add packages/mcp-server/src/site-tools.ts packages/mcp-server/src/site-tools.test.ts
git commit -m "feat(mcp): stateless change classification for intent=data crawls"
```

---

### Task 5: `track` / `trackAs` — stateful flow + `tracking` response

**Files:**
- Modify: `packages/mcp-server/src/site-tools.ts` (schema, args, deps seam, tracking orchestration in both intents)
- Modify: `packages/mcp-server/src/index.ts` (wire `SnapshotStore` into `registerSiteTools`, DATABASE_URL-gated)
- Test: `packages/mcp-server/src/site-tools.test.ts` (extend)

**Interfaces:**
- Consumes: `SnapshotStore` + `CrawlSnapshot` from `@hypercrawl/registry` (Task 3); `dataHash` behavior from Task 4.
- Produces (used by Task 6 docs):

```ts
// site-tools.ts
export interface CrawlSnapshotLike {
  streamKey: string;
  intent: "markdown" | "data";
  seedUrl: string;
  hashes: Record<string, string>;
  updatedAt?: Date;
}
// SiteToolDeps gains:
snapshots?: {
  load: (tenantId: string, streamKey: string) => Promise<CrawlSnapshotLike | null>;
  save: (tenantId: string, snap: CrawlSnapshotLike) => Promise<void>;
};
// crawlShape gains:  track: z.boolean().optional(), trackAs: z.string().min(1).optional()
// response gains (only when track: true):
interface TrackingReport {
  stream: string;
  firstRun: boolean;
  baselineAt?: string;                                       // ISO; absent on firstRun
  changes?: { new: number; changed: number; unchanged: number }; // absent when classification skipped
  removed?: string[];                                        // absent when classification skipped
  saved: boolean;
  note?: string;
  error?: string;
}
```

- [ ] **Step 1: Write the failing tests**

Append to `packages/mcp-server/src/site-tools.test.ts`. First a fake-snapshots helper + a connect variant (place near the existing `connect`):

```ts
interface FakeSnapshotOpts {
  baseline?: import("./site-tools.js").CrawlSnapshotLike | null;
  loadError?: string;
  saveError?: string;
}
function fakeSnapshots(opts: FakeSnapshotOpts = {}) {
  const savedCalls: import("./site-tools.js").CrawlSnapshotLike[] = [];
  const loads: string[] = [];
  return {
    savedCalls,
    loads,
    seam: {
      load: async (_t: string, stream: string) => {
        loads.push(stream);
        if (opts.loadError) throw new Error(opts.loadError);
        return opts.baseline ?? null;
      },
      save: async (_t: string, snap: import("./site-tools.js").CrawlSnapshotLike) => {
        if (opts.saveError) throw new Error(opts.saveError);
        savedCalls.push(snap);
      },
    },
  };
}

async function connectTracked(snapshots?: ReturnType<typeof fakeSnapshots>["seam"]) {
  const server = new McpServer({ name: "t", version: "0" });
  registerSiteTools(server, {
    fetchHtml: async (url) => SITE[url] ?? "",
    registry: { recordRequest: async () => undefined },
    tenantId: "t",
    ...(snapshots ? { snapshots } : {}),
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}
```

Then the tests:

```ts
describe("stateful change tracking (track/trackAs)", () => {
  it("first run: all pages new, empty removed, snapshot saved under the default stream key", async () => {
    const fake = fakeSnapshots();
    const c = await connectTracked(fake.seam);
    const out = parse(await c.callTool({
      name: "hypercrawl_crawl_site",
      arguments: { url: "https://x.test/", maxPages: 10, track: true },
    }));
    expect(out.tracking.stream).toBe("https://x.test/#markdown");
    expect(out.tracking.firstRun).toBe(true);
    expect(out.tracking.baselineAt).toBeUndefined();
    expect(out.tracking.removed).toEqual([]);
    expect(out.tracking.saved).toBe(true);
    expect(out.pages.every((p: any) => !p.ok || p.change === "new")).toBe(true);
    expect(out.tracking.changes.new).toBeGreaterThan(0);
    expect(fake.savedCalls).toHaveLength(1);
    expect(fake.savedCalls[0].streamKey).toBe("https://x.test/#markdown");
    expect(fake.savedCalls[0].intent).toBe("markdown");
    expect(fake.savedCalls[0].seedUrl).toBe("https://x.test/");
    expect(Object.keys(fake.savedCalls[0].hashes).length).toBe(out.pages.filter((p: any) => p.ok).length);
  });

  it("second run: classifies against the stored baseline and reports removed + baselineAt", async () => {
    // Build real hashes with an untracked first crawl.
    const probe = parse(await (await connectTracked()).callTool({
      name: "hypercrawl_crawl_site", arguments: { url: "https://x.test/", maxPages: 10 },
    }));
    const hashOf = (u: string) => probe.pages.find((p: any) => p.url === u).contentHash;
    const when = new Date("2026-07-05T09:12:00Z");
    const fake = fakeSnapshots({
      baseline: {
        streamKey: "https://x.test/#markdown", intent: "markdown", seedUrl: "https://x.test/",
        updatedAt: when,
        hashes: {
          "https://x.test/": hashOf("https://x.test/"),   // unchanged
          "https://x.test/a": "0".repeat(64),             // changed
          "https://x.test/gone": "2".repeat(64),          // removed
        },
      },
    });
    const c = await connectTracked(fake.seam);
    const out = parse(await c.callTool({
      name: "hypercrawl_crawl_site",
      arguments: { url: "https://x.test/", maxPages: 10, track: true },
    }));
    expect(out.tracking.firstRun).toBe(false);
    expect(out.tracking.baselineAt).toBe(when.toISOString());
    const page = (u: string) => out.pages.find((p: any) => p.url === u);
    expect(page("https://x.test/").change).toBe("unchanged");
    expect(page("https://x.test/a").change).toBe("changed");
    expect(page("https://x.test/b").change).toBe("new");
    expect(out.tracking.removed).toEqual(["https://x.test/gone"]);
    expect(out.tracking.changes).toEqual({ new: 2, changed: 1, unchanged: 1 }); // b + c new
    expect(out.removed).toBeUndefined(); // stateless top-level removed only without track
    expect(out.tracking.saved).toBe(true);
  });

  it("trackAs overrides the default stream key", async () => {
    const fake = fakeSnapshots();
    const c = await connectTracked(fake.seam);
    const out = parse(await c.callTool({
      name: "hypercrawl_crawl_site",
      arguments: { url: "https://x.test/", maxPages: 10, track: true, trackAs: "docs-watch" },
    }));
    expect(out.tracking.stream).toBe("docs-watch");
    expect(fake.loads).toEqual(["docs-watch"]);
    expect(fake.savedCalls[0].streamKey).toBe("docs-watch");
  });

  it("track overrides previousHashes, loudly", async () => {
    const fake = fakeSnapshots(); // empty store -> firstRun, everything new
    const c = await connectTracked(fake.seam);
    const out = parse(await c.callTool({
      name: "hypercrawl_crawl_site",
      arguments: {
        url: "https://x.test/", maxPages: 10, track: true,
        previousHashes: { "https://x.test/elsewhere": "f".repeat(64) },
      },
    }));
    expect(out.tracking.note).toContain("previousHashes ignored");
    expect(out.tracking.firstRun).toBe(true);       // store baseline (none) won, not previousHashes
    expect(out.tracking.removed).toEqual([]);        // 'elsewhere' NOT reported removed
    expect(out.removed).toBeUndefined();
  });

  it("load failure: no classification, loud error, save still attempted", async () => {
    const fake = fakeSnapshots({ loadError: "db down" });
    const c = await connectTracked(fake.seam);
    const out = parse(await c.callTool({
      name: "hypercrawl_crawl_site",
      arguments: { url: "https://x.test/", maxPages: 10, track: true },
    }));
    expect(out.tracking.error).toContain("snapshot load failed");
    expect(out.pages.every((p: any) => p.change === undefined)).toBe(true);
    expect(out.tracking.changes).toBeUndefined();
    expect(out.tracking.removed).toBeUndefined();
    expect(out.tracking.saved).toBe(true);           // save still attempted (and here succeeded)
    expect(fake.savedCalls).toHaveLength(1);
  });

  it("save failure: crawl + classification returned, saved:false, loud error", async () => {
    const fake = fakeSnapshots({ saveError: "disk full" });
    const c = await connectTracked(fake.seam);
    const out = parse(await c.callTool({
      name: "hypercrawl_crawl_site",
      arguments: { url: "https://x.test/", maxPages: 10, track: true },
    }));
    expect(out.tracking.saved).toBe(false);
    expect(out.tracking.error).toContain("snapshot save failed");
    expect(out.tracking.firstRun).toBe(true);
    expect(out.pages.some((p: any) => p.change === "new")).toBe(true);
  });

  it("track without a snapshot store (no DB): loud error, crawl unaffected", async () => {
    const c = await connectTracked(undefined);
    const out = parse(await c.callTool({
      name: "hypercrawl_crawl_site",
      arguments: { url: "https://x.test/", maxPages: 10, track: true },
    }));
    expect(out.tracking.error).toMatch(/database/i);
    expect(out.tracking.saved).toBe(false);
    expect(out.pages.length).toBeGreaterThan(0);
    expect(out.pages.every((p: any) => p.change === undefined)).toBe(true);
  });

  it("baseline intent mismatch resets the stream (firstRun + note)", async () => {
    const fake = fakeSnapshots({
      baseline: {
        streamKey: "https://x.test/#markdown", intent: "data", seedUrl: "https://x.test/",
        hashes: { "https://x.test/": "d".repeat(64) },
      },
    });
    const c = await connectTracked(fake.seam);
    const out = parse(await c.callTool({
      name: "hypercrawl_crawl_site",
      arguments: { url: "https://x.test/", maxPages: 10, track: true },
    }));
    expect(out.tracking.firstRun).toBe(true);
    expect(out.tracking.note).toContain("baseline reset");
    expect(out.tracking.removed).toEqual([]);        // data baseline NOT diffed against markdown crawl
    expect(out.tracking.saved).toBe(true);
    expect(fake.savedCalls[0].intent).toBe("markdown");
  });

  it("intent=data + track: only extracted pages enter the snapshot", async () => {
    const fake = fakeSnapshots();
    const server = new McpServer({ name: "t", version: "0" });
    registerSiteTools(server, {
      fetchHtml: async (url) => SITE[url] ?? "",
      registry: { recordRequest: async () => undefined },
      tenantId: "t",
      snapshots: fake.seam,
      runAcquire: async (url) =>
        url === "https://x.test/b" ? { blocked: true, reason: "no data" } : { data: { page: url }, via: "api" },
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(a), c.connect(b)]);
    const out = parse(await c.callTool({
      name: "hypercrawl_crawl_site",
      arguments: { url: "https://x.test/", intent: "data", maxPages: 10, track: true },
    }));
    expect(out.tracking.stream).toBe("https://x.test/#data");
    expect(fake.savedCalls[0].intent).toBe("data");
    expect(fake.savedCalls[0].hashes["https://x.test/b"]).toBeUndefined();
    expect(fake.savedCalls[0].hashes["https://x.test/a"]).toMatch(/^[0-9a-f]{64}$/);
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run packages/mcp-server/src/site-tools.test.ts`
Expected: FAIL — `track`/`trackAs` rejected by the input schema (or `tracking` undefined).

- [ ] **Step 3: Implement the tracking flow**

In `packages/mcp-server/src/site-tools.ts`:

1. Export the structural snapshot type + extend `SiteToolDeps`:

```ts
/** Structural snapshot (matches @hypercrawl/registry's CrawlSnapshot without importing it). */
export interface CrawlSnapshotLike {
  streamKey: string;
  intent: "markdown" | "data";
  seedUrl: string;
  hashes: Record<string, string>;
  updatedAt?: Date;
}
```

and on `SiteToolDeps`:

```ts
  /** DB-backed snapshot store for `track` (structural — keeps this module decoupled).
   *  Absent when the server runs without a database; track then degrades loud. */
  snapshots?: {
    load: (tenantId: string, streamKey: string) => Promise<CrawlSnapshotLike | null>;
    save: (tenantId: string, snap: CrawlSnapshotLike) => Promise<void>;
  };
```

2. Extend `crawlShape` + `CrawlArgs`:

```ts
  track: z.boolean().optional(),
  trackAs: z.string().min(1).optional(),
```

```ts
  /** Opt into DB-backed change tracking: load the stream's stored baseline,
   *  classify each page against it, save this crawl as the new baseline.
   *  Overrides previousHashes when both are passed (loud note in `tracking`). */
  track?: boolean;
  /** Stream name for track. Default: `${origin}${pathname}#${intent}` of the seed. */
  trackAs?: string;
```

3. Add the tracking orchestration helpers (below `fetchOptsOf`):

```ts
interface TrackingReport {
  stream: string;
  firstRun: boolean;
  baselineAt?: string;
  changes?: { new: number; changed: number; unchanged: number };
  removed?: string[];
  saved: boolean;
  note?: string;
  error?: string;
}

interface TrackingContext {
  report: TrackingReport;
  /** Map classifyChange runs against; undefined = classification is OFF
   *  (load failed / no store). {} = first run (everything "new"). */
  baseline?: Record<string, string>;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function appendNote(report: TrackingReport, key: "note" | "error", msg: string): void {
  report[key] = report[key] ? `${report[key]}; ${msg}` : msg;
}

function defaultStreamKey(seedUrl: string, intent: "markdown" | "data"): string {
  const u = new URL(seedUrl);
  return `${u.origin}${u.pathname}#${intent}`;
}

/** Resolve the stream + baseline for a track:true crawl. undefined when track is off. */
async function beginTracking(
  deps: SiteToolDeps,
  a: CrawlArgs,
  intent: "markdown" | "data",
): Promise<TrackingContext | undefined> {
  if (!a.track) return undefined;
  const stream = a.trackAs ?? defaultStreamKey(a.url, intent);
  const report: TrackingReport = { stream, firstRun: true, saved: false };
  if (a.previousHashes) {
    appendNote(report, "note", "previousHashes ignored: track=true uses the stored snapshot");
  }
  if (!deps.snapshots) {
    appendNote(report, "error", "tracking requires the database; this server is running without one");
    return { report }; // baseline undefined -> classification off
  }
  try {
    const snap = await deps.snapshots.load(deps.tenantId, stream);
    if (!snap) return { report, baseline: {} }; // genuine first run -> all "new"
    if (snap.intent !== intent) {
      appendNote(report, "note", `baseline intent '${snap.intent}' != '${intent}': baseline reset`);
      return { report, baseline: {} };
    }
    report.firstRun = false;
    if (snap.updatedAt) report.baselineAt = snap.updatedAt.toISOString();
    return { report, baseline: snap.hashes };
  } catch (err) {
    appendNote(report, "error", `snapshot load failed: ${errMsg(err)}`);
    return { report }; // unknown baseline -> classification off (NOT all-"new")
  }
}

/** Tally + removed + save. Mutates ctx.report; the crawl result is never blocked. */
async function finishTracking(
  deps: SiteToolDeps,
  ctx: TrackingContext,
  a: CrawlArgs,
  intent: "markdown" | "data",
  thisHashes: Record<string, string>,
  seenUrls: string[],
  changes: Array<string | undefined>,
): Promise<void> {
  if (ctx.baseline) {
    const tally = { new: 0, changed: 0, unchanged: 0 };
    for (const c of changes) {
      if (c === "new" || c === "changed" || c === "unchanged") tally[c]++;
    }
    ctx.report.changes = tally;
    ctx.report.removed = removedUrls(ctx.baseline, seenUrls);
  }
  if (!deps.snapshots) return; // saved stays false; error already set in beginTracking
  try {
    await deps.snapshots.save(deps.tenantId, {
      streamKey: ctx.report.stream,
      intent,
      seedUrl: a.url,
      hashes: thisHashes,
    });
    ctx.report.saved = true;
  } catch (err) {
    appendNote(ctx.report, "error", `snapshot save failed: ${errMsg(err)}`);
  }
}
```

4. Rewire the **markdown path** of `hypercrawl_crawl_site` (the handler body after the `crawlData` branch). Replace the current page-mapping + removed + return block with:

```ts
      const tracking = await beginTracking(deps, a, "markdown");
      // classification source: managed baseline under track, else the caller's map
      const baseline = tracking ? tracking.baseline : a.previousHashes;
      const htmlByUrl = new Map<string, string>();
      const tdeps: TraverseDeps = { ...traverseDeps(deps, a, robots), onVisit: (u, html) => htmlByUrl.set(u, html) };
      const r = await traverse(a.url, tdeps, traverseOpts(a));
      const pages: { url: string; markdown?: string; ok: boolean; error?: string; contentHash?: string; change?: string }[] = r.visited.map(
        (v) => {
          if (!v.ok) return { url: v.url, ok: false, error: v.error };
          const markdown = htmlToMarkdown(htmlByUrl.get(v.url) ?? "");
          const hash = contentHash(markdown);
          const change = classifyChange(v.url, hash, baseline);
          return { url: v.url, markdown, ok: true, contentHash: hash, ...(change ? { change } : {}) };
        },
      );
      const seen = r.visited.filter((v) => v.ok).map((v) => v.url);
      if (tracking) {
        const thisHashes = Object.fromEntries(
          pages.filter((p) => p.ok && p.contentHash).map((p) => [p.url, p.contentHash!]),
        );
        await finishTracking(deps, tracking, a, "markdown", thisHashes, seen, pages.map((p) => p.change));
      }
      const removed = removedUrls(a.previousHashes, seen);
      await deps.registry.recordRequest(deps.tenantId, host, "ok");
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                pages,
                count: pages.length,
                stoppedReason: r.stoppedReason,
                ...(!a.track && a.previousHashes ? { removed } : {}),
                ...(tracking ? { tracking: tracking.report } : {}),
              },
              null,
              2,
            ),
          },
        ],
      };
```

5. Rewire the **data path**: change `crawlData`'s signature to accept the tracking context and return it —

```ts
async function crawlData(
  deps: SiteToolDeps,
  a: CrawlArgs,
  robots?: RobotsFilter,
): Promise<{ pages: DataPage[]; count: number; stoppedReason: string; removed?: string[]; tracking?: TrackingReport }> {
  const tracking = await beginTracking(deps, a, "data");
  const baseline = tracking ? tracking.baseline : a.previousHashes;
```

…inside the loop use `classifyChange(url, hash, baseline)` (replacing the Task 4 `a.previousHashes`), and replace the final return with:

```ts
  const seen = pages.map((p) => p.url);
  if (tracking) {
    const thisHashes = Object.fromEntries(
      pages.filter((p) => p.dataHash).map((p) => [p.url, p.dataHash!]),
    );
    await finishTracking(deps, tracking, a, "data", thisHashes, seen, pages.map((p) => p.change));
  }
  const removed = removedUrls(a.previousHashes, seen);
  return {
    pages,
    count: pages.length,
    stoppedReason,
    ...(!a.track && a.previousHashes ? { removed } : {}),
    ...(tracking ? { tracking: tracking.report } : {}),
  };
```

6. Append to the `hypercrawl_crawl_site` tool description:

```
"STATEFUL TRACKING: pass track=true and the server keeps the hash map per stream " +
"(trackAs names the stream; default = seed origin+path+'#'+intent): the crawl " +
"auto-compares to the stored baseline, returns a `tracking` summary ({stream, " +
"firstRun, changes, removed, saved, note?, error?}), and saves the new baseline. " +
"track overrides previousHashes. Tracking failures never fail the crawl — they " +
"surface in tracking.error."
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run packages/mcp-server/src/site-tools.test.ts`
Expected: PASS — all new tracking tests plus every pre-existing test (stateless regression).

- [ ] **Step 5: Wire the production store in `createServer`**

In `packages/mcp-server/src/index.ts`: add `SnapshotStore` to the existing `@hypercrawl/registry` import, and change the `registerSiteTools` call (follows the `CapabilityMemory` DATABASE_URL-gating precedent at index.ts:384):

```ts
  const snapshotStore = process.env.DATABASE_URL ? new SnapshotStore() : undefined;
  registerSiteTools(server, {
    fetchHtml: deps.fetchHtml,
    registry: deps.registry,
    tenantId: deps.tenantId,
    runAcquire: acquireRunner,
    ...(snapshotStore
      ? {
          snapshots: {
            load: (t: string, s: string) => snapshotStore.loadSnapshot(t, s),
            save: (t: string, snap: CrawlSnapshotLike) => snapshotStore.saveSnapshot(t, snap),
          },
        }
      : {}),
  });
```

(`CrawlSnapshotLike` is already exported from `./site-tools.js` — add it to that import. `SnapshotStore.saveSnapshot` takes `Omit<CrawlSnapshot, "updatedAt">`; `CrawlSnapshotLike` is structurally assignable.)

- [ ] **Step 6: Full gate + commit**

Run: `npm test` then `npm run typecheck`
Expected: PASS across the workspace.

```bash
git add packages/mcp-server/src/site-tools.ts packages/mcp-server/src/site-tools.test.ts packages/mcp-server/src/index.ts
git commit -m "feat(mcp): stateful change tracking on crawl_site (track/trackAs + tracking report)"
```

---

### Task 6: Documentation

**Files:**
- Modify: `docs/USAGE.md` (the `hypercrawl_crawl_site` bullet)
- Modify: `README.md` (tool table / feature list, if it mentions change tracking)
- Modify: `docs/superpowers/plans/2026-07-04-site-traversal.md` (status header: "Still deferred" line)
- Modify: `docs/superpowers/specs/2026-07-04-site-traversal-design.md` ("Out-of-scope / future" section)

**Interfaces:**
- Consumes: the shipped behavior from Tasks 1–5 (`track`, `trackAs`, `tracking` report shape, data-intent hashing).

- [ ] **Step 1: Update USAGE.md**

Extend the `hypercrawl_crawl_site` bullet with:

```
Change tracking: stateless — every page carries a `contentHash` (markdown) or `dataHash` (data); pass `previousHashes` to classify new/changed/unchanged + `removed`. Stateful — pass `track=true` (optional `trackAs` stream name) and the server stores the baseline per stream in Postgres and returns a `tracking` summary; requires DATABASE_URL, degrades loud without it.
```

- [ ] **Step 2: Update README.md**

Find the tool table / features section (`grep -n "crawl_site" README.md`); mirror the one-line summary above. If README has no per-tool detail, skip.

- [ ] **Step 3: Update the two 2026-07-04 docs**

- In `docs/superpowers/plans/2026-07-04-site-traversal.md`, replace `Still deferred: stateful DB-backed change tracking and change tracking for `intent=data`.` with `The remaining two deferred items — stateful DB-backed change tracking and change tracking for `intent=data` — shipped 2026-07-06 on `feat/be-stateful-change-tracking` (see docs/superpowers/specs/2026-07-06-hypercrawl-stateful-change-tracking-design.md).`
- In `docs/superpowers/specs/2026-07-04-site-traversal-design.md`, under `## Out-of-scope / future`, mark both bullets as shipped 2026-07-06 with a pointer to the new spec.

- [ ] **Step 4: Commit**

```bash
git add docs/USAGE.md README.md docs/superpowers/plans/2026-07-04-site-traversal.md docs/superpowers/specs/2026-07-04-site-traversal-design.md
git commit -m "docs: document stateful change tracking (track/trackAs) + data-intent hashing"
```

---

## Post-merge (not part of this plan's execution)

- Deploy to hypercrawl-vm per the standard git-pull deploy, PLUS run the new migration against the configured database (`npm run db:migrate -w @hypercrawl/db` with the production `DATABASE_URL`) before restarting `hypercrawl.service`.
- PR #104 is stacked on `feat/be-traversal-enhancements` (#103); retarget to `main` when #103 merges.
