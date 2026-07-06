# Stateful change tracking + data-intent hashing — design

Date: 2026-07-06
Status: Approved (Shawn, 2026-07-06) — decisions (a) Approach A, (b) `track` overrides
`previousHashes`, (c) `tracking` response shape below
Branch: `feat/be-stateful-change-tracking` (stacked on `feat/be-traversal-enhancements`, PR #103)

## Problem

PR #103 shipped **stateless** cross-crawl change tracking on `hypercrawl_crawl_site`
(markdown intent): every page returns a `contentHash`, and a caller who passes back the
prior crawl's `{url: hash}` map via `previousHashes` gets each page classified
new/unchanged/changed plus a top-level `removed` list. Two items were explicitly
deferred in the 2026-07-04 site-traversal design:

1. **Stateful (DB-backed) tracking** — the caller should not have to persist and re-send
   a hash map between crawls. "Crawl this site and tell me what changed since last time"
   should be one flag.
2. **Change tracking for `intent=data`** — the stateless mechanism only hashes markdown.
   Structured-data crawls (the acquire ladder's output) have no change classification.

## Scope (v1)

In scope:
- `dataHash()` — a stable content fingerprint for structured (`intent=data`) payloads,
  so both intents share one change-classification model.
- `crawl_snapshots` table + `SnapshotStore` repository — persist the latest `{url: hash}`
  map per (tenant, stream).
- `hypercrawl_crawl_site` gains `track` (boolean) and `trackAs` (stream name): load the
  prior snapshot, classify, save the new snapshot, report via a `tracking` response field.

Out of scope (deferred, not rejected):
- Snapshot history (N previous crawls, point-in-time diffs). v1 keeps exactly one
  baseline per stream — the latest crawl.
- Tracking on `hypercrawl_map` (URL inventory diffs) and `hypercrawl_search`.
- Webhooks / notifications on change. The `tracking` field is the surface; callers poll.

## Approaches considered

- **A — one row per (tenant, stream) holding the whole `{url: hash}` map as jsonb
  (chosen).** The diff runs in code by reusing the existing pure functions
  (`classifyChange`, `removedUrls` in `packages/core/src/content-hash.ts`) — the DB is
  storage only. Mirrors the established house pattern: `sessions` stores one blob per
  (tenant, domain); `capability_memory` is keyed per-tenant rows behind a repository
  class. Load-then-save is two queries per tracked crawl.
- **B — one row per (stream, url), diff via SQL set operations.** Rejected: moves
  change-classification logic out of the tested pure functions into SQL; row churn scales
  with pages × crawls; per-crawl upsert becomes a bulk delete+insert. No query ever needs
  per-URL rows (we always read the whole map).
- **C — external KV blob (file / object storage).** Rejected: adds an infra dependency
  the stack doesn't have; loses RLS tenant isolation; the Postgres foundation exists
  precisely for this kind of per-tenant state.

Approach A's practical bound: a jsonb map at ~170 bytes/entry (URL + 64-hex sha256) is
~1.7 MB for a 10,000-page crawl — well inside Postgres jsonb comfort, and crawls are
already bounded by `maxPages`.

## Key decisions (approved)

1. **Approach A** (one row per stream, jsonb map).
2. **`track` overrides `previousHashes` when both are passed.** Passing both is
   ambiguous — the DB baseline and the caller's map may disagree. Silent merging or
   silent preference of the caller's map would make results unexplainable. `track: true`
   wins (the caller opted into managed state); the response's `tracking.note` says
   `"previousHashes ignored: track=true uses the stored snapshot"` so the override is
   loud, and the docstring states it.
3. **`tracking` response field shape** — see Data flow below.

## Architecture

Layered so each piece tests independently, matching the DDD split (pure logic in
`packages/core`, storage in `packages/db` + `packages/registry`, thin controller in
`packages/mcp-server`).

### 1. Core: `dataHash` (`packages/core/src/content-hash.ts`)

```ts
/** Stable fingerprint (sha256 hex) of a structured-data payload. Key order never
 *  affects the hash; array order does (arrays are data, not sets). */
export function dataHash(data: unknown): string;
```

- Canonicalize then hash: serialize with object keys sorted recursively (arrays keep
  order), then sha256 the canonical JSON. `undefined` inside objects is dropped (matches
  JSON semantics); top-level `undefined`/non-serializable throws — callers only hash
  pages that produced data.
- Pure, colocated with `contentHash` so both intents share `classifyChange` /
  `removedUrls` unchanged — those functions already operate on opaque `{url: hash}` maps
  and do not care what was hashed.

### 2. DB: `crawl_snapshots` table (`packages/db/src/schema.ts`)

One row = the latest baseline for one tracked stream.

| column | type | notes |
|---|---|---|
| `id` | uuid PK | `defaultRandom()` |
| `tenant_id` | text FK → tenants, cascade | RLS predicate column |
| `stream_key` | text | caller's `trackAs`, or the default key (below) |
| `intent` | text | `"markdown"` \| `"data"` — a stream never mixes hash kinds |
| `seed_url` | text | observability: what crawl produced this baseline |
| `hashes` | jsonb | the `{url: hash}` map |
| `page_count` | integer | `Object.keys(hashes).length`, for listings without loading the map |
| `created_at` / `updated_at` | timestamptz | house convention |

- `unique(tenant_id, stream_key)` — one baseline per stream.
- `index(tenant_id, stream_key)` for the lookup; RLS `pgPolicy` identical to the other
  tenant tables (`tenant_id = current_tenant_id()`, role `hypercrawlApp`).
- Migration via `drizzle-kit generate` (next in sequence after `0001_*`), plus the RLS
  policy riding in the generated SQL as with existing tables.
- `intent` is part of the row, not the key: re-crawling a stream with a different
  intent treats the load as **no baseline** (`firstRun: true`) and the save overwrites,
  with `tracking.note` explaining the reset (see Error handling). Comparing markdown
  hashes to data hashes would report 100% "changed" — noise, not signal.

### 3. Repository: `SnapshotStore` (`packages/registry/src/snapshots.ts`)

Follows `SessionStore` exactly: class with optional injected `Db`, lazy `getDb()` on
first use (service-role client, tenant isolation enforced in code by explicit
`tenant_id` filtering), module-level convenience wrappers, re-exported from
`packages/registry/src/index.ts`.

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
  /** null when the stream has no baseline yet. */
  loadSnapshot(tenantId: string, streamKey: string): Promise<CrawlSnapshot | null>;
  /** Insert-or-replace the stream's baseline (onConflictDoUpdate on (tenant, stream)). */
  saveSnapshot(tenantId: string, snap: Omit<CrawlSnapshot, "updatedAt">): Promise<void>;
}
```

### 4. Controller: `hypercrawl_crawl_site` (`packages/mcp-server/src/site-tools.ts`)

New inputs on `crawlShape`:

```ts
track: z.boolean().optional(),      // opt into DB-backed tracking
trackAs: z.string().optional(),     // stream name; default derived from the crawl
```

- **Default stream key** when `trackAs` is omitted:
  `${origin}${pathname}#${intent}` of the seed URL (normalized, no query/fragment).
  Deterministic, so repeat crawls of the same seed+intent hit the same stream without
  the caller inventing names. `trackAs` exists for callers who crawl one seed under
  different scopes and want separate baselines.
- **Injection seam**: `SiteToolDeps` gains an optional structural member (house style —
  same reason `AcquireOutcomeLike` is structural):

  ```ts
  snapshots?: {
    load: (tenantId: string, streamKey: string) => Promise<CrawlSnapshot | null>;
    save: (tenantId: string, snap: Omit<CrawlSnapshot, "updatedAt">) => Promise<void>;
  };
  ```

  `packages/mcp-server/src/index.ts` wires it to a real `SnapshotStore` when the DB is
  configured; tests inject fakes. When `track: true` but `deps.snapshots` is absent
  (server started without a DB), the crawl runs and `tracking.error` says tracking
  needs the database — degrade-loud, never fatal (the `upsertApiTemplate` precedent).
- **Both intents**: markdown pages hash as today (`contentHash(markdown)`); data pages
  gain `dataHash: dataHash(o.data)` when the ladder returned `data` (blocked pages and
  pages with no `data` are excluded from the snapshot — they have no comparable
  content). `classifyChange` runs against the loaded baseline for both.
  `removed` semantics under `intent=data`: the "seen" set is every successfully
  *crawled* URL, not just hashed ones — a page whose extraction failed this run is
  neither `removed` (it still exists) nor classified (no hash); it drops out of the new
  snapshot and reports `"new"` on its next successful extraction.
- The **stateless path is unchanged**: `previousHashes` without `track` behaves exactly
  as shipped in PR #103. `intent=data` + `previousHashes` now also classifies (small,
  free generalization once `dataHash` exists — the stateless docstring gains a line).

## Data flow

```
crawl_site(track: true, trackAs?)
  → resolve streamKey (trackAs ?? default key)
  → snapshots.load(tenant, streamKey)          [absent/error → baseline = none, note/error]
  → crawl as today (traverse → markdown | acquire ladder)
  → per page: hash (contentHash | dataHash) → classifyChange(url, hash, baseline.hashes)
  → removed = removedUrls(baseline.hashes, crawled-ok urls)
  → snapshots.save(tenant, { streamKey, intent, seedUrl, hashes: thisCrawl })
       [error → tracking.error, crawl output still returned]
  → response
```

The `tracking` response field (approved shape) — present only when `track: true`:

```jsonc
{
  "pages": [ { "url", "markdown?", "data?", "ok", "contentHash?", "dataHash?", "change?" } ],
  "count": 12,
  "stoppedReason": "complete",
  "tracking": {
    "stream": "https://example.com/#markdown",  // resolved stream key
    "firstRun": false,          // true when no baseline existed (all pages "new")
    "baselineAt": "2026-07-05T09:12:00Z",       // prior snapshot's updatedAt; omitted on firstRun
    "changes": { "new": 2, "changed": 1, "unchanged": 9 },  // tallied from per-page classifications
    "removed": ["https://example.com/gone"],
    "saved": true,              // false when the post-crawl save failed
    "note?": "previousHashes ignored: track=true uses the stored snapshot",
    "error?": "snapshot load failed: <msg>"     // degrade-loud; crawl output unaffected
  }
}
```

Per-page `change` stays on the pages (as in the stateless design); `tracking` carries
the aggregate + stream metadata so a caller can act on "anything changed?" without
re-scanning pages. The stateless `removed` top-level field remains for the
`previousHashes` path; under `track` the list lives in `tracking.removed` (single home
per mode — no duplication).

## Error handling

All tracking failures are **non-fatal and loud** — the crawl result is never held
hostage by tracking state (precedent: `upsertApiTemplate` failures in
`hypercrawl_acquire`/`hypercrawl_data` log and continue):

| failure | behavior |
|---|---|
| `track: true`, no `deps.snapshots` (no DB configured) | crawl runs; `tracking.error` explains; `saved: false` |
| snapshot load fails (DB down) | classify-all-new is WRONG (would misreport) → skip classification: pages carry hashes but no `change`; `tracking.error` set; save still attempted |
| no baseline row (genuine first run) | `firstRun: true`, every page `"new"`, `removed: []`, save proceeds |
| baseline intent ≠ this crawl's intent | treated as no baseline (`firstRun: true`) + `tracking.note` explaining the reset; save overwrites |
| snapshot save fails | full crawl + classification returned; `saved: false`, `tracking.error` set |
| `track: true` and `previousHashes` both passed | `track` wins; `tracking.note` records the override |

The load-fail row is the one deliberate asymmetry: a missing row means "first run"
(classify everything new — true), but a failed read means "unknown baseline" (classifying
everything new would be false). The two must not be conflated.

## Testing (TDD)

- **`content-hash.test.ts`** (extend): `dataHash` — key-order invariance (`{a,b}` ≡
  `{b,a}` recursively), array order sensitivity, primitives/nesting/null, `undefined`
  members dropped, throws on non-serializable input. (No markdown/data hash-namespace
  separation needed: a stream never mixes intents by design.)
- **`snapshots.test.ts`** (registry, ephemeral Postgres like `sessions.test.ts`):
  load-missing → null; save-then-load round-trip; overwrite on same (tenant, stream);
  tenant isolation (tenant B cannot load tenant A's stream); `page_count` maintained.
- **`site-tools.test.ts`** (extend, fake `snapshots`): first run (`firstRun`, all new,
  save called with the right map); second run (classifications + `removed` +
  `baselineAt`); `trackAs` naming + default-key derivation; `track`+`previousHashes`
  override note; load-fail (no `change` fields, error, save still attempted); save-fail
  (`saved: false`); no-`deps.snapshots` error; `intent=data` hashing via fake acquire
  (only pages with `data` enter the snapshot); intent-mismatch reset note; stateless
  `previousHashes` path unchanged (regression).
- **RLS test** (`packages/db/src/__tests__/rls.test.ts` extend): `crawl_snapshots`
  respects `current_tenant_id()` like the other six tables.

## Rollout

1. Schema + migration + RLS test.
2. `dataHash` (pure, TDD).
3. `SnapshotStore` repository + tests.
4. Controller wiring (`track`/`trackAs`, `tracking` field) + tests; docstring updates.
5. USAGE.md / README tool-table updates; deploy to hypercrawl-vm follows the standard
   git-pull deploy (plus `drizzle-kit migrate` against the configured DB).
