# Ghost Browser Surface — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Expose the stateful browser-driving surface Ghost has and HyperCrawl does not — a session-scoped page handle plus the twelve browser primitives — along with the toolgen, auth, and ops tools, and the runtime gaps that need no database.

**Architecture:** `PageDriver` (`packages/agent/src/types.ts:273`) already implements ten of Ghost's twelve primitives, and `withDrivablePage` (`packages/core/src/browser.ts:462`) already returns a caller-owned handle with explicit `close()`. So this is mostly **exposure**, not new capability: a bounded session store in `mcp-server` holds live drivers across MCP calls, and each primitive becomes a thin tool over it. Four driver methods are genuinely new (`select`, `download`, `listTabs`, `closeTab`), and all four go through the backend-agnostic `DriverPage.evaluate()` seam so neither Playwright nor Puppeteer needs special-casing.

**Tech Stack:** TypeScript 5.7 (`strict`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `moduleResolution: "Bundler"`), Node ≥ 20, npm workspaces, vitest 4, zod 3, Playwright 1.49 / Puppeteer 24.

Implements the database-free portion of milestone 8 of
[`docs/superpowers/specs/2026-08-07-native-platform-providers-design.md`](../specs/2026-08-07-native-platform-providers-design.md).

## Scope boundary — why this is "Plan 5" and not all of milestone 8

Milestone 8 splits cleanly along a Postgres seam. Everything here needs no database and can start immediately, in parallel with Plans 1–4:

| In this plan (DB-free) | Deferred to Plan 6 (needs Plan 2's schema) |
|---|---|
| Session handle + 12 browser primitives | Monitors (5 tools) — need `schedules` / `runs` |
| `analyze`, `quality` | Macros (4 tools) — need a `macros` table |
| `auth_save`, `auth_list` as MCP tools | Research (3 tools) — needs `research_sessions` |
| `metrics`, `events`, `speed`, `setup` | `export` — needs `datasets` |
| Downloads via in-page fetch | Run-attributed `artifacts` blob store |
| Response cache, resource blocking, browser caps, breaker env | Monitor throttling (`MIN_INTERVAL`, `MAX_CONCURRENT_CHECKS`) |

Tool count after this plan: 13 existing + 1 from Plan 1 + 23 here = **37**. Plan 6 adds 13 more for **50**, against Ghost's ~39.

## Global Constraints

- **ESM with explicit extensions.** Every relative import ends in `.js`. `moduleResolution` is `"Bundler"` so the extension is optional, but every existing file uses it — match the convention.
- **`verbatimModuleSyntax` is on.** Type-only imports MUST use `import type { … }`.
- **`noUncheckedIndexedAccess` is on.** Array and record lookups yield `T | undefined`; narrow or use `!`.
- **Tests colocated** as `*.test.ts`. Run with `npx vitest run <path>`. Do not change `pool: "forks"` / `fileParallelism: false`.
- **Typecheck** with `npx tsc -p tsconfig.json`, clean before every commit.
- **Commits:** Conventional Commits. `--no-verify` prohibited.
- **Branch:** `feat/be-ghost-browser-surface`, cut from `main`. Independent of Plan 1's branch.
- **Avoid `exec` immediately followed by an open paren.** The repo's security hook (`security_reminder_hook.py`) substring-matches that sequence and flags it as a `child_process` shell call, blocking the write once per `(file, rule)` per session. Prefer `String.match()` over the `RegExp` equivalent — identical behavior for a non-global regex. Note this rule is self-referential: a doc that spells the pattern out literally trips it too, so describe it rather than quoting it.
- **Every browser session must be releasable.** A tool that opens a page with no path to `close()` is a leak on a single-VM deployment. Session TTL and the max-session cap are correctness requirements, not polish.
- **Backend-agnostic.** New driver behavior goes through `DriverPage.evaluate()` or existing `DriverPage` methods. Do not import Playwright or Puppeteer types into `mcp-server`.

---

## File Structure

**New**

| File | Responsibility |
|---|---|
| `packages/mcp-server/src/browser-sessions.ts` | Bounded, TTL-swept store of live `{DrivablePage, PageDriver}` handles |
| `packages/mcp-server/src/browser-tools.ts` | The 15 session + primitive MCP tools |
| `packages/mcp-server/src/analyze-tools.ts` | `hypercrawl_analyze`, `hypercrawl_quality` |
| `packages/mcp-server/src/ops-tools.ts` | `hypercrawl_metrics`, `_events`, `_speed`, `_setup` |
| `packages/core/src/cache.ts` | TTL + max-entry response cache |

**Modified**

| File | Change |
|---|---|
| `packages/core/src/backend/driver-types.ts:72` | Add `select`, `download`, `listTabs`, `closeTab` to `PageDriver` |
| `packages/agent/src/driver.ts:108` | Implement the four new methods in `createDriver` |
| `packages/core/src/browser.ts:398` | Add `blockResources` to `DrivablePageOptions` |
| `packages/core/src/proxy.ts` | Read `HYPERCRAWL_CB_*` env for breaker thresholds |
| `packages/core/src/index.ts` | Export the cache |
| `packages/mcp-server/src/index.ts` | Register the new tool groups |
| `docs/USAGE.md` | Document every new tool and env var |

---

### Task 1: Bounded browser-session store

**Files:**
- Create: `packages/mcp-server/src/browser-sessions.ts`
- Test: `packages/mcp-server/src/browser-sessions.test.ts`

**Interfaces:**
- Consumes: `DrivablePage`, `DrivablePageOptions` from `@hypercrawl/core`; `PageDriver` from `@hypercrawl/agent`
- Produces: `BrowserSessionStore` class with `open(opts): Promise<string>`, `get(id): SessionEntry | null`, `close(id): Promise<boolean>`, `list(): SessionInfo[]`, `sweep(): Promise<number>`, `closeAll(): Promise<void>`; types `SessionEntry`, `SessionInfo`, `BrowserSessionStoreOptions`

**Why bounded:** every session holds a real Chromium context on one VM. Ghost caps this with `GHOST_MAX_CONTEXTS`; without an equivalent, an agent that opens sessions in a loop exhausts the box. The store owns the cap and the idle sweep so no individual tool has to.

- [ ] **Step 1: Write the failing test**

Create `packages/mcp-server/src/browser-sessions.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { BrowserSessionStore } from "./browser-sessions.js";

/** A fake opener: returns a closable handle and records closes. */
function fakeOpener() {
  const closed: string[] = [];
  let n = 0;
  return {
    closed,
    open: async () => {
      const id = `p${++n}`;
      return {
        drivable: {
          page: {} as never,
          close: async () => {
            closed.push(id);
          },
        },
        driver: { currentUrl: () => `https://example.com/${id}` } as never,
      };
    },
  };
}

describe("BrowserSessionStore", () => {
  it("opens a session and returns a retrievable id", async () => {
    const store = new BrowserSessionStore({ open: fakeOpener().open });
    const id = await store.open({});
    expect(typeof id).toBe("string");
    expect(store.get(id)).not.toBeNull();
  });

  it("refuses to exceed maxSessions", async () => {
    const store = new BrowserSessionStore({ open: fakeOpener().open, maxSessions: 2 });
    await store.open({});
    await store.open({});
    await expect(store.open({})).rejects.toThrow(/max_sessions/);
  });

  it("closes a session and releases its handle", async () => {
    const f = fakeOpener();
    const store = new BrowserSessionStore({ open: f.open });
    const id = await store.open({});
    expect(await store.close(id)).toBe(true);
    expect(store.get(id)).toBeNull();
    expect(f.closed).toHaveLength(1);
  });

  it("returns false when closing an unknown id", async () => {
    const store = new BrowserSessionStore({ open: fakeOpener().open });
    expect(await store.close("nope")).toBe(false);
  });

  it("frees a slot after close so a new session fits", async () => {
    const store = new BrowserSessionStore({ open: fakeOpener().open, maxSessions: 1 });
    const id = await store.open({});
    await store.close(id);
    await expect(store.open({})).resolves.toBeTypeOf("string");
  });

  it("sweeps sessions idle past the TTL and leaves fresh ones", async () => {
    let now = 1_000;
    const store = new BrowserSessionStore({
      open: fakeOpener().open,
      ttlMs: 100,
      now: () => now,
    });
    const stale = await store.open({});
    now = 1_050;
    const fresh = await store.open({});
    now = 1_120; // stale idle 120 > 100; fresh idle 70 < 100
    expect(await store.sweep()).toBe(1);
    expect(store.get(stale)).toBeNull();
    expect(store.get(fresh)).not.toBeNull();
  });

  it("get() touches lastUsedAt so an active session survives the TTL", async () => {
    let now = 1_000;
    const store = new BrowserSessionStore({
      open: fakeOpener().open,
      ttlMs: 100,
      now: () => now,
    });
    const id = await store.open({});
    now = 1_080;
    store.get(id); // touch
    now = 1_150; // only 70ms since the touch
    expect(await store.sweep()).toBe(0);
    expect(store.get(id)).not.toBeNull();
  });

  it("lists open sessions with their url and idle age", async () => {
    let now = 5_000;
    const store = new BrowserSessionStore({ open: fakeOpener().open, now: () => now });
    const id = await store.open({});
    now = 5_250;
    const rows = store.list();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(id);
    expect(rows[0]!.url).toBe("https://example.com/p1");
    expect(rows[0]!.idleMs).toBe(250);
  });

  it("closeAll releases every handle", async () => {
    const f = fakeOpener();
    const store = new BrowserSessionStore({ open: f.open });
    await store.open({});
    await store.open({});
    await store.closeAll();
    expect(store.list()).toHaveLength(0);
    expect(f.closed).toHaveLength(2);
  });

  it("still forgets a session whose close() throws", async () => {
    const store = new BrowserSessionStore({
      open: async () => ({
        drivable: {
          page: {} as never,
          close: async () => {
            throw new Error("already gone");
          },
        },
        driver: { currentUrl: () => "https://x" } as never,
      }),
    });
    const id = await store.open({});
    expect(await store.close(id)).toBe(true);
    expect(store.get(id)).toBeNull();
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run packages/mcp-server/src/browser-sessions.test.ts`
Expected: FAIL — `Cannot find module './browser-sessions.js'`

- [ ] **Step 3: Implement the store**

Create `packages/mcp-server/src/browser-sessions.ts`:

```ts
import { randomUUID } from "node:crypto";
import type { DrivablePage, DrivablePageOptions } from "@hypercrawl/core";
import type { PageDriver } from "@hypercrawl/agent";

/** A live session: the owned page handle plus the driver bound to it. */
export interface SessionEntry {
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
  async open(opts: DrivablePageOptions): Promise<string> {
    if (this.sessions.size >= this.maxSessions) {
      throw new Error(
        `max_sessions: ${this.sessions.size}/${this.maxSessions} browser sessions are open. ` +
          `Close one with hypercrawl_browser_close, or raise HYPERCRAWL_MAX_SESSIONS.`,
      );
    }
    const { drivable, driver } = await this.opener(opts);
    const id = randomUUID();
    const t = this.now();
    this.sessions.set(id, { drivable, driver, openedAt: t, lastUsedAt: t });
    return id;
  }

  /** Fetch a session and mark it active (resets its idle clock). */
  get(id: string): SessionEntry | null {
    const s = this.sessions.get(id);
    if (!s) return null;
    s.lastUsedAt = this.now();
    return s;
  }

  /**
   * Release a session. Returns false for an unknown id. A close() that throws
   * (page already gone) still drops the entry — otherwise a dead handle would
   * occupy a slot forever.
   */
  async close(id: string): Promise<boolean> {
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

  list(): SessionInfo[] {
    const t = this.now();
    return [...this.sessions.entries()].map(([id, s]) => ({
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
    for (const id of stale) await this.close(id);
    return stale.length;
  }

  async closeAll(): Promise<void> {
    for (const id of [...this.sessions.keys()]) await this.close(id);
  }
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `npx vitest run packages/mcp-server/src/browser-sessions.test.ts && npx tsc -p tsconfig.json`
Expected: PASS — 10 tests; typecheck clean

- [ ] **Step 5: Commit**

```bash
git add packages/mcp-server/src/browser-sessions.ts packages/mcp-server/src/browser-sessions.test.ts
git commit -m "feat(mcp-server): bounded browser-session store

Holds live {DrivablePage, PageDriver} handles across MCP calls so the browser
primitives can act on the same page. Capped and TTL-swept: each entry pins a
real Chromium context, so an unbounded store is an outage on a single VM.

A close() that throws still drops the entry — a dead handle must not hold a
slot forever."
```

---

### Task 2: Four missing driver methods

**Files:**
- Modify: `packages/core/src/backend/driver-types.ts:72`
- Modify: `packages/agent/src/driver.ts:108`
- Test: `packages/agent/src/driver-new-methods.test.ts`

**Interfaces:**
- Consumes: `DriverPage`, `DriverResult` from `@hypercrawl/core`
- Produces: `PageDriver.select(params: SelectParams): Promise<DriverResult>`, `PageDriver.download(params: DownloadParams): Promise<DriverResult>`, `PageDriver.listTabs(): Promise<TabInfo[]>`, `PageDriver.closeTab(params: CloseTabParams): Promise<DriverResult>`; types `SelectParams {selector: string; value: string}`, `DownloadParams {url: string; filename?: string}`, `CloseTabParams {index: number}`, `TabInfo {index: number; url: string; active: boolean}`

**Backend-agnostic requirement:** `select` and `download` go through `DriverPage.evaluate()`, which both backends implement. Do not branch on backend.

- [ ] **Step 1: Write the failing test**

Create `packages/agent/src/driver-new-methods.test.ts`:

```ts
import { describe, it, expect, vi } from "vitest";
import { createDriver } from "./driver.js";
import type { DriverPage } from "@hypercrawl/core";

function fakePage(overrides: Partial<DriverPage> = {}): DriverPage {
  return {
    url: () => "https://example.com/",
    title: async () => "T",
    content: async () => "<html></html>",
    goto: async () => {},
    evaluate: vi.fn(async () => true as never),
    resolve: async () => null,
    ...overrides,
  } as unknown as DriverPage;
}

describe("PageDriver.select", () => {
  it("sets the value and reports success", async () => {
    const evaluate = vi.fn(async () => true as never);
    const d = createDriver(fakePage({ evaluate }));
    const r = await d.select({ selector: "#country", value: "US" });
    expect(r.ok).toBe(true);
    expect(evaluate).toHaveBeenCalledWith(expect.any(String), {
      selector: "#country",
      value: "US",
    });
  });

  it("reports failure when the element is not found", async () => {
    const d = createDriver(fakePage({ evaluate: vi.fn(async () => false as never) }));
    const r = await d.select({ selector: "#missing", value: "US" });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("#missing");
  });
});

describe("PageDriver.listTabs", () => {
  it("reports one tab for a fresh driver, marked active", async () => {
    const d = createDriver(fakePage());
    expect(await d.listTabs()).toEqual([
      { index: 0, url: "https://example.com/", active: true },
    ]);
  });
});

describe("PageDriver.closeTab", () => {
  it("refuses to close the last remaining tab", async () => {
    const d = createDriver(fakePage());
    const r = await d.closeTab({ index: 0 });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("last remaining tab");
  });

  it("rejects an out-of-range index", async () => {
    const d = createDriver(fakePage());
    const r = await d.closeTab({ index: 7 });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("no tab at index 7");
  });
});

describe("PageDriver.download", () => {
  it("fetches in-page and reports the byte count", async () => {
    const evaluate = vi.fn(async () => ({ ok: true, bytes: 1234 }) as never);
    const d = createDriver(fakePage({ evaluate }));
    const r = await d.download({ url: "https://example.com/f.pdf", filename: "f.pdf" });
    expect(r.ok).toBe(true);
    expect(r.detail).toContain("1234");
  });

  it("reports failure when the in-page fetch fails", async () => {
    const evaluate = vi.fn(async () => ({ ok: false, status: 404 }) as never);
    const d = createDriver(fakePage({ evaluate }));
    const r = await d.download({ url: "https://example.com/missing.pdf" });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("404");
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run packages/agent/src/driver-new-methods.test.ts`
Expected: FAIL — `d.select is not a function`

- [ ] **Step 3: Extend the `PageDriver` interface**

In `packages/core/src/backend/driver-types.ts`, add these types near the other param interfaces:

```ts
export interface SelectParams {
  /** CSS selector for the <select> element. */
  selector: string;
  /** The option value to choose. */
  value: string;
}

export interface DownloadParams {
  /** Absolute URL to fetch. Runs in-page so the session's cookies apply. */
  url: string;
  /** Suggested filename. Defaults to the URL's last path segment. */
  filename?: string;
}

export interface CloseTabParams {
  /** Zero-based tab index, in open order. */
  index: number;
}

export interface TabInfo {
  index: number;
  url: string;
  active: boolean;
}
```

Add to the `PageDriver` interface, after `switchTab`:

```ts
  /** Choose an option in a <select>. Backend-agnostic (runs via evaluate). */
  select(params: SelectParams): Promise<DriverResult>;
  /** Fetch a URL in-page (session cookies apply) and return its byte count. */
  download(params: DownloadParams): Promise<DriverResult>;
  /** Every open tab, in open order, with the active one flagged. */
  listTabs(): Promise<TabInfo[]>;
  /** Close a tab by index. Refuses to close the last remaining tab. */
  closeTab(params: CloseTabParams): Promise<DriverResult>;
```

- [ ] **Step 4: Implement in `createDriver`**

In `packages/agent/src/driver.ts`, add the four methods to the object returned by `createDriver`. `pages` is the driver's existing internal tab array and `activeIndex` its existing active pointer — reuse them; do not introduce parallel state.

```ts
    async select({ selector, value }) {
      const SET_SELECT = `(arg) => {
        const el = document.querySelector(arg.selector);
        if (!el) return false;
        el.value = arg.value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }`;
      const ok = await pages[activeIndex]!.evaluate<boolean>(SET_SELECT, { selector, value });
      return ok
        ? { ok: true, detail: `selected ${value} in ${selector}` }
        : { ok: false, error: `select: no element matched ${selector}` };
    },

    async download({ url, filename }) {
      // In-page fetch so the session's cookies and origin apply. A server-side
      // fetch would lose the authenticated context the session exists to carry.
      const FETCH_BYTES = `async (arg) => {
        const res = await fetch(arg.url, { credentials: 'include' });
        if (!res.ok) return { ok: false, status: res.status };
        const buf = await res.arrayBuffer();
        return { ok: true, bytes: buf.byteLength };
      }`;
      const out = await pages[activeIndex]!.evaluate<
        { ok: true; bytes: number } | { ok: false; status: number }
      >(FETCH_BYTES, { url });
      if (!out.ok) return { ok: false, error: `download failed: HTTP ${out.status}` };
      const name = filename ?? url.split("/").pop() ?? "download";
      return { ok: true, detail: `downloaded ${name} (${out.bytes} bytes)` };
    },

    async listTabs() {
      return pages.map((p, index) => ({
        index,
        url: p.url(),
        active: index === activeIndex,
      }));
    },

    async closeTab({ index }) {
      if (index < 0 || index >= pages.length) {
        return { ok: false, error: `closeTab: no tab at index ${index}` };
      }
      if (pages.length === 1) {
        return {
          ok: false,
          error:
            "closeTab: refusing to close the last remaining tab — close the session instead",
        };
      }
      pages.splice(index, 1);
      if (activeIndex >= pages.length) activeIndex = pages.length - 1;
      else if (index < activeIndex) activeIndex -= 1;
      return { ok: true, detail: `closed tab ${index}; ${pages.length} remain` };
    },
```

If `createDriver` declares `activeIndex` with `const`, change it to `let` so `closeTab` can reindex.

- [ ] **Step 5: Run to verify it passes**

Run: `npx vitest run packages/agent/src/driver-new-methods.test.ts && npx tsc -p tsconfig.json`
Expected: PASS — 8 tests. Typecheck may FAIL in other `PageDriver` implementors that now miss the four methods.

- [ ] **Step 6: Satisfy every other `PageDriver` implementor**

Run `npx tsc -p tsconfig.json` and fix each reported implementor. `createPlaywrightDriver` and `createPuppeteerDriver` (`driver.ts:418`, `:428`) both delegate to `createDriver`, so they inherit the methods for free. Any test fake declaring `PageDriver` needs the four added — return `{ ok: false, error: "not implemented in fake" }` and `[]` respectively.

Run: `npx vitest run && npx tsc -p tsconfig.json`
Expected: all PASS, typecheck clean

- [ ] **Step 7: Commit**

```bash
git add -A
git commit -m "feat(agent): select, download, listTabs, closeTab driver methods

The four Ghost browser primitives PageDriver lacked. All go through
DriverPage.evaluate(), so Playwright and Puppeteer both get them with no
backend branch.

download fetches in-page with credentials so the session's authenticated
context applies — a server-side fetch would lose the cookies the session
exists to carry.

closeTab refuses the last tab: closing it would leave a driver with no page."
```

---

### Task 3: Expose the browser primitives as MCP tools

**Files:**
- Create: `packages/mcp-server/src/browser-tools.ts`
- Test: `packages/mcp-server/src/browser-tools.test.ts`
- Modify: `packages/mcp-server/src/index.ts`

**Interfaces:**
- Consumes: `BrowserSessionStore` (Task 1), the extended `PageDriver` (Task 2)
- Produces: `registerBrowserTools(server: McpServer, store: BrowserSessionStore): void`

**Tools registered (15):** `hypercrawl_browser_open`, `_close`, `_list`, `_navigate`, `_click`, `_type`, `_select`, `_scroll`, `_key`, `_screenshot`, `_read_page`, `_download`, `_tab_open`, `_tab_list`, `_tab_close`.

- [ ] **Step 1: Write the failing test**

Create `packages/mcp-server/src/browser-tools.test.ts`:

```ts
import { describe, it, expect, vi } from "vitest";
import { registerBrowserTools } from "./browser-tools.js";
import { BrowserSessionStore } from "./browser-sessions.js";

/** Minimal McpServer stand-in that records registrations. */
function fakeServer() {
  const tools = new Map<string, { config: unknown; handler: (args: never) => Promise<never> }>();
  return {
    tools,
    registerTool: (
      name: string,
      config: unknown,
      handler: (args: never) => Promise<never>,
    ) => {
      tools.set(name, { config, handler });
    },
    call: (name: string, args: unknown) => tools.get(name)!.handler(args as never),
  };
}

function storeWithFakeDriver() {
  const driver = {
    currentUrl: () => "https://example.com/",
    navigate: vi.fn(async () => ({ ok: true, detail: "navigated" })),
    click: vi.fn(async () => ({ ok: true, detail: "clicked" })),
    screenshot: vi.fn(async () => "iVBORw0KGgo="),
  };
  const store = new BrowserSessionStore({
    open: async () => ({
      drivable: { page: {} as never, close: async () => {} },
      driver: driver as never,
    }),
  });
  return { store, driver };
}

const textOf = (res: { content: Array<{ text?: string }> }) => res.content[0]!.text ?? "";

describe("registerBrowserTools", () => {
  it("registers every browser tool", () => {
    const s = fakeServer();
    registerBrowserTools(s as never, storeWithFakeDriver().store);
    for (const n of [
      "hypercrawl_browser_open",
      "hypercrawl_browser_close",
      "hypercrawl_browser_list",
      "hypercrawl_browser_navigate",
      "hypercrawl_browser_click",
      "hypercrawl_browser_type",
      "hypercrawl_browser_select",
      "hypercrawl_browser_scroll",
      "hypercrawl_browser_key",
      "hypercrawl_browser_screenshot",
      "hypercrawl_browser_read_page",
      "hypercrawl_browser_download",
      "hypercrawl_browser_tab_open",
      "hypercrawl_browser_tab_list",
      "hypercrawl_browser_tab_close",
    ]) {
      expect(s.tools.has(n), `missing ${n}`).toBe(true);
    }
  });

  it("open returns a session id", async () => {
    const s = fakeServer();
    registerBrowserTools(s as never, storeWithFakeDriver().store);
    const res = await s.call("hypercrawl_browser_open", {});
    expect(JSON.parse(textOf(res as never)).sessionId).toBeTypeOf("string");
  });

  it("a primitive on an unknown session fails loudly, not silently", async () => {
    const s = fakeServer();
    registerBrowserTools(s as never, storeWithFakeDriver().store);
    const res = await s.call("hypercrawl_browser_click", {
      sessionId: "nope",
      selector: "#x",
    });
    expect(textOf(res as never)).toContain("no open browser session");
  });

  it("routes a click to the session's driver", async () => {
    const s = fakeServer();
    const { store, driver } = storeWithFakeDriver();
    registerBrowserTools(s as never, store);
    const open = await s.call("hypercrawl_browser_open", {});
    const sessionId = JSON.parse(textOf(open as never)).sessionId;
    await s.call("hypercrawl_browser_click", { sessionId, selector: "#go" });
    expect(driver.click).toHaveBeenCalledWith({ selector: "#go" });
  });

  it("screenshot returns an image block, not text", async () => {
    const s = fakeServer();
    const { store } = storeWithFakeDriver();
    registerBrowserTools(s as never, store);
    const open = await s.call("hypercrawl_browser_open", {});
    const sessionId = JSON.parse(textOf(open as never)).sessionId;
    const res = (await s.call("hypercrawl_browser_screenshot", { sessionId })) as never as {
      content: Array<{ type: string; mimeType?: string }>;
    };
    expect(res.content[0]!.type).toBe("image");
    expect(res.content[0]!.mimeType).toBe("image/png");
  });

  it("surfaces the max_sessions cap as a readable error", async () => {
    const s = fakeServer();
    const store = new BrowserSessionStore({
      open: async () => ({
        drivable: { page: {} as never, close: async () => {} },
        driver: { currentUrl: () => "https://x" } as never,
      }),
      maxSessions: 1,
    });
    registerBrowserTools(s as never, store);
    await s.call("hypercrawl_browser_open", {});
    const res = await s.call("hypercrawl_browser_open", {});
    expect(textOf(res as never)).toContain("max_sessions");
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run packages/mcp-server/src/browser-tools.test.ts`
Expected: FAIL — `Cannot find module './browser-tools.js'`

- [ ] **Step 3: Implement the tool group**

Create `packages/mcp-server/src/browser-tools.ts`:

```ts
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { PageDriver } from "@hypercrawl/agent";
import type { BrowserSessionStore } from "./browser-sessions.js";

type TextResult = { content: Array<{ type: "text"; text: string }> };
const text = (t: string): TextResult => ({ content: [{ type: "text" as const, text: t }] });

/**
 * The stateful browser surface. Every primitive takes a `sessionId` because
 * driving a page is inherently stateful — click-then-type must hit the same
 * page — while MCP calls are otherwise independent.
 *
 * An unknown sessionId fails LOUDLY. Silently opening a fresh page would make
 * a multi-step interaction look successful while every step landed on a
 * different blank page.
 */
export function registerBrowserTools(server: McpServer, store: BrowserSessionStore): void {
  const sessionId = z.string().describe("Session id from hypercrawl_browser_open.");

  /** Resolve a session, or return the loud not-found payload. */
  const withSession = async (
    id: string,
    fn: (driver: PageDriver) => Promise<TextResult>,
  ): Promise<TextResult> => {
    const s = store.get(id);
    if (!s) {
      return text(
        `no open browser session "${id}". Open one with hypercrawl_browser_open; ` +
          `list live sessions with hypercrawl_browser_list.`,
      );
    }
    return fn(s.driver);
  };

  server.registerTool(
    "hypercrawl_browser_open",
    {
      description:
        "Open a persistent browser session and return its sessionId. Every other " +
        "hypercrawl_browser_* tool takes that id, so a multi-step interaction " +
        "(click, type, submit) acts on ONE page. Sessions are capped " +
        "(HYPERCRAWL_MAX_SESSIONS, default 4) and idle-swept — close yours when done.",
      inputSchema: {
        url: z.string().url().optional().describe("Navigate here immediately after opening."),
        headless: z.boolean().optional(),
        proxy: z.string().optional(),
      },
    },
    async ({ url, headless, proxy }) => {
      try {
        const id = await store.open({ headless, proxy });
        if (url) await store.get(id)?.driver.navigate({ url });
        return text(JSON.stringify({ sessionId: id, url: url ?? null }, null, 2));
      } catch (err) {
        return text(`hypercrawl_browser_open failed: ${(err as Error).message}`);
      }
    },
  );

  server.registerTool(
    "hypercrawl_browser_close",
    {
      description: "Close a browser session and release its Chromium context.",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) =>
      text((await store.close(id)) ? `closed ${id}` : `no open browser session "${id}"`),
  );

  server.registerTool(
    "hypercrawl_browser_list",
    {
      description: "List open browser sessions with their current URL and idle time.",
      inputSchema: {},
    },
    async () => text(JSON.stringify(store.list(), null, 2)),
  );

  server.registerTool(
    "hypercrawl_browser_navigate",
    {
      description: "Navigate a session's active tab to a URL.",
      inputSchema: {
        sessionId,
        url: z.string().url(),
        waitUntil: z.enum(["load", "domcontentloaded", "networkidle"]).optional(),
      },
    },
    async ({ sessionId: id, url, waitUntil }) =>
      withSession(id, async (d) => text(JSON.stringify(await d.navigate({ url, waitUntil })))),
  );

  server.registerTool(
    "hypercrawl_browser_click",
    {
      description:
        "Click an element. Target by `ref` (from hypercrawl_browser_read_page), `selector`, " +
        "or role+text. Refs are the most reliable across re-renders.",
      inputSchema: {
        sessionId,
        ref: z.string().optional(),
        selector: z.string().optional(),
        role: z.string().optional(),
        text: z.string().optional(),
      },
    },
    async ({ sessionId: id, ...params }) =>
      withSession(id, async (d) => text(JSON.stringify(await d.click(params)))),
  );

  server.registerTool(
    "hypercrawl_browser_type",
    {
      description: "Type text into an element, optionally submitting afterwards.",
      inputSchema: {
        sessionId,
        text: z.string(),
        ref: z.string().optional(),
        selector: z.string().optional(),
        submit: z.boolean().optional(),
      },
    },
    async ({ sessionId: id, ...params }) =>
      withSession(id, async (d) => text(JSON.stringify(await d.type(params)))),
  );

  server.registerTool(
    "hypercrawl_browser_select",
    {
      description: "Choose an option in a <select> dropdown by its value.",
      inputSchema: { sessionId, selector: z.string(), value: z.string() },
    },
    async ({ sessionId: id, selector, value }) =>
      withSession(id, async (d) => text(JSON.stringify(await d.select({ selector, value })))),
  );

  server.registerTool(
    "hypercrawl_browser_scroll",
    {
      description: "Scroll the page or an element.",
      inputSchema: {
        sessionId,
        direction: z.enum(["up", "down", "left", "right"]).optional(),
        amount: z.number().optional(),
        ref: z.string().optional(),
      },
    },
    async ({ sessionId: id, ...params }) =>
      withSession(id, async (d) => text(JSON.stringify(await d.scroll(params)))),
  );

  server.registerTool(
    "hypercrawl_browser_key",
    {
      description: "Press a key (Enter, Tab, Escape, ArrowDown, …).",
      inputSchema: { sessionId, key: z.string() },
    },
    async ({ sessionId: id, key }) =>
      withSession(id, async (d) => text(JSON.stringify(await d.key({ key })))),
  );

  server.registerTool(
    "hypercrawl_browser_screenshot",
    {
      description: "Capture a PNG of the session's current viewport.",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) => {
      const s = store.get(id);
      if (!s) return text(`no open browser session "${id}"`);
      const b64 = await s.driver.screenshot();
      return { content: [{ type: "image" as const, data: b64, mimeType: "image/png" }] };
    },
  );

  server.registerTool(
    "hypercrawl_browser_read_page",
    {
      description:
        "Compact snapshot of the page's interactive elements with stable `ref` ids. " +
        "Call this before clicking or typing — refs survive re-renders that break selectors.",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) =>
      withSession(id, async (d) => text(JSON.stringify(await d.readPage(), null, 2))),
  );

  server.registerTool(
    "hypercrawl_browser_download",
    {
      description:
        "Fetch a URL from inside the session so its cookies apply, and report the byte count.",
      inputSchema: { sessionId, url: z.string().url(), filename: z.string().optional() },
    },
    async ({ sessionId: id, url, filename }) =>
      withSession(id, async (d) => text(JSON.stringify(await d.download({ url, filename })))),
  );

  server.registerTool(
    "hypercrawl_browser_tab_open",
    {
      description: "Open a new tab in the session and make it active.",
      inputSchema: { sessionId, url: z.string().url().optional() },
    },
    async ({ sessionId: id, url }) =>
      withSession(id, async (d) => text(JSON.stringify(await d.openTab({ url })))),
  );

  server.registerTool(
    "hypercrawl_browser_tab_list",
    {
      description: "List the session's open tabs, flagging the active one.",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) =>
      withSession(id, async (d) => text(JSON.stringify(await d.listTabs(), null, 2))),
  );

  server.registerTool(
    "hypercrawl_browser_tab_close",
    {
      description: "Close a tab by index. Will not close the last remaining tab.",
      inputSchema: { sessionId, index: z.number().int().nonnegative() },
    },
    async ({ sessionId: id, index }) =>
      withSession(id, async (d) => text(JSON.stringify(await d.closeTab({ index })))),
  );
}
```

- [ ] **Step 4: Wire into the server**

In `packages/mcp-server/src/index.ts`, construct the store and register the group:

```ts
import { withDrivablePage } from "@hypercrawl/core";
import { createDriver } from "@hypercrawl/agent";
import { BrowserSessionStore } from "./browser-sessions.js";
import { registerBrowserTools } from "./browser-tools.js";

const browserSessions = new BrowserSessionStore({
  open: async (opts) => {
    const drivable = await withDrivablePage(opts);
    return { drivable, driver: createDriver(drivable.page as never) };
  },
  maxSessions: Number(process.env.HYPERCRAWL_MAX_SESSIONS ?? 4),
});

registerBrowserTools(server, browserSessions);
```

Add the idle sweep and shutdown hook beside the server start:

```ts
const sweepTimer = setInterval(() => {
  void browserSessions.sweep();
}, 60_000);
sweepTimer.unref();

process.once("beforeExit", () => {
  void browserSessions.closeAll();
});
```

- [ ] **Step 5: Run to verify it passes**

Run: `npx vitest run packages/mcp-server/src/browser-tools.test.ts && npx tsc -p tsconfig.json`
Expected: PASS — 6 tests; typecheck clean

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "feat(mcp-server): expose the 15 browser primitives as MCP tools

PageDriver already implemented these; nothing could drive them from outside
an agent loop. Each takes a sessionId so a multi-step interaction acts on one
page, and an unknown session fails loudly — silently opening a fresh page
would make every step look successful while landing on a different blank tab.

Sessions are swept on a 60s unref'd timer and closed on beforeExit."
```

---

### Task 4: `analyze` and `quality`

**Files:**
- Create: `packages/mcp-server/src/analyze-tools.ts`
- Test: `packages/mcp-server/src/analyze-tools.test.ts`
- Modify: `packages/mcp-server/src/index.ts`

**Interfaces:**
- Consumes: `reduceDom`, `structuralDigest` from `@hypercrawl/core` (`reduce-dom.ts:20,62`)
- Produces: `registerAnalyzeTools(server: McpServer, deps: AnalyzeDeps): void`; `scoreTool(tool: StoredTool, html: string): ToolQuality`; types `StoredTool`, `ToolQuality`, `AnalyzeDeps`

**What these do:** `analyze` reports a page's structure so a caller can decide what to generate a tool for. `quality` scores an already-generated tool against the live page — how many fields still resolve, and via primary or fallback. That is the signal a site redesign broke a template, which `heal.ts` then repairs.

- [ ] **Step 1: Write the failing test**

Create `packages/mcp-server/src/analyze-tools.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { scoreTool } from "./analyze-tools.js";

const HTML = `<html><body>
  <h1 class="title">Widget</h1>
  <span data-price="9.99">$9.99</span>
</body></html>`;

const tool = {
  name: "widget_extract",
  _meta: {
    selectors: {
      title: {
        primary: { method: "by_data", selector: "h1.title", confidence: 0.9 },
        fallbacks: [{ method: "by_context", selector: "h1", confidence: 0.5 }],
      },
      price: {
        primary: { method: "by_data", selector: "[data-price]", confidence: 0.95 },
        fallbacks: [],
      },
      missing: {
        primary: { method: "by_data", selector: ".nope", confidence: 0.8 },
        fallbacks: [{ method: "by_context", selector: "#alsonope", confidence: 0.4 }],
      },
    },
  },
};

describe("scoreTool", () => {
  it("counts fields that resolve against the live html", () => {
    const q = scoreTool(tool, HTML);
    expect(q.healthy).toBe(2);
    expect(q.broken).toBe(1);
  });

  it("reports which selector matched and its confidence", () => {
    const title = scoreTool(tool, HTML).fields.find((f) => f.field === "title")!;
    expect(title.resolved).toBe(true);
    expect(title.matchedSelector).toBe("h1.title");
    expect(title.confidence).toBe(0.9);
  });

  it("marks a field broken when neither primary nor fallback matches", () => {
    const missing = scoreTool(tool, HTML).fields.find((f) => f.field === "missing")!;
    expect(missing.resolved).toBe(false);
    expect(missing.matchedSelector).toBeUndefined();
  });

  it("falls back to a lower-confidence selector when the primary misses", () => {
    const onlyFallback = {
      name: "t",
      _meta: {
        selectors: {
          title: {
            primary: { method: "by_data", selector: ".gone", confidence: 0.9 },
            fallbacks: [{ method: "by_context", selector: "h1", confidence: 0.5 }],
          },
        },
      },
    };
    const q = scoreTool(onlyFallback, HTML);
    expect(q.healthy).toBe(1);
    expect(q.fields[0]!.matchedSelector).toBe("h1");
    expect(q.fields[0]!.confidence).toBe(0.5);
  });

  it("returns an empty report for a tool with no selectors", () => {
    const q = scoreTool({ name: "empty", _meta: { selectors: {} } }, HTML);
    expect(q.fields).toEqual([]);
    expect(q.healthy).toBe(0);
    expect(q.broken).toBe(0);
  });

  it("treats a malformed selector as unmatched rather than throwing", () => {
    const bad = {
      name: "t",
      _meta: {
        selectors: {
          title: {
            primary: { method: "by_data", selector: "h1:::bad", confidence: 0.9 },
            fallbacks: [],
          },
        },
      },
    };
    expect(() => scoreTool(bad, HTML)).not.toThrow();
    expect(scoreTool(bad, HTML).broken).toBe(1);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run packages/mcp-server/src/analyze-tools.test.ts`
Expected: FAIL — `Cannot find module './analyze-tools.js'`

- [ ] **Step 3: Implement**

Create `packages/mcp-server/src/analyze-tools.ts`:

```ts
import { z } from "zod";
import * as cheerio from "cheerio";
import type { CheerioAPI } from "cheerio";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { reduceDom, structuralDigest } from "@hypercrawl/core";

interface StoredSelector {
  method?: string;
  selector: string;
  confidence?: number;
}
interface StoredSelectorSet {
  primary: StoredSelector;
  fallbacks: StoredSelector[];
}
export interface StoredTool {
  name: string;
  _meta?: { selectors?: Record<string, StoredSelectorSet> };
}

export interface ToolQuality {
  tool: string;
  fields: Array<{
    field: string;
    resolved: boolean;
    matchedSelector?: string;
    confidence?: number;
  }>;
  healthy: number;
  broken: number;
}

/** Match count for a selector, treating a malformed one as zero (never throws). */
function matchCount($: CheerioAPI, selector: string): number {
  try {
    return $(selector).length;
  } catch {
    return 0;
  }
}

/**
 * Score a generated tool against live HTML: for each field, walk primary then
 * confidence-ordered fallbacks and report the first that resolves.
 *
 * This is the drift signal. A tool whose fields resolve only via low-confidence
 * fallbacks is one redesign from breaking, which is worth knowing BEFORE it
 * starts returning empty data in production.
 */
export function scoreTool(tool: StoredTool, html: string): ToolQuality {
  const $ = cheerio.load(html);
  const selectors = tool._meta?.selectors ?? {};
  const fields: ToolQuality["fields"] = [];

  for (const [field, set] of Object.entries(selectors)) {
    const ordered = [
      set.primary,
      ...[...set.fallbacks].sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0)),
    ];
    const hit = ordered.find((s) => matchCount($, s.selector) > 0);
    fields.push(
      hit
        ? { field, resolved: true, matchedSelector: hit.selector, confidence: hit.confidence }
        : { field, resolved: false },
    );
  }

  return {
    tool: tool.name,
    fields,
    healthy: fields.filter((f) => f.resolved).length,
    broken: fields.filter((f) => !f.resolved).length,
  };
}

export interface AnalyzeDeps {
  fetchHtml: (url: string) => Promise<string>;
  listTools: (domain: string) => Promise<StoredTool[]>;
}

export function registerAnalyzeTools(server: McpServer, deps: AnalyzeDeps): void {
  server.registerTool(
    "hypercrawl_analyze",
    {
      description:
        "Report a page's structure without extracting from it: a reduced DOM (interactive " +
        "and content-bearing elements only) plus a structural digest. Use this to decide " +
        "what is worth generating a tool for before calling hypercrawl_generate.",
      inputSchema: { url: z.string().url(), maxChars: z.number().int().positive().optional() },
    },
    async ({ url, maxChars }) => {
      const html = await deps.fetchHtml(url);
      const cap = maxChars ?? 12000;
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                url,
                bytes: html.length,
                digest: structuralDigest(html, cap),
                reduced: reduceDom(html, cap),
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerTool(
    "hypercrawl_quality",
    {
      description:
        "Score a domain's generated tools against the live page: how many fields still " +
        "resolve, and whether via the primary selector or a lower-confidence fallback. " +
        "A tool surviving only on fallbacks is one redesign from breaking — check this " +
        "before trusting a template that has not run recently.",
      inputSchema: { url: z.string().url(), domain: z.string() },
    },
    async ({ url, domain }) => {
      const [html, tools] = await Promise.all([deps.fetchHtml(url), deps.listTools(domain)]);
      const report = tools.map((t) => scoreTool(t, html));
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                url,
                domain,
                toolCount: report.length,
                totalBroken: report.reduce((n, r) => n + r.broken, 0),
                tools: report,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );
}
```

- [ ] **Step 4: Wire into the server**

In `packages/mcp-server/src/index.ts`:

```ts
import { registerAnalyzeTools } from "./analyze-tools.js";

registerAnalyzeTools(server, {
  fetchHtml: (u) => deps.fetchHtml(u),
  listTools: async (domain) => {
    const entries = await deps.registry.listByDomain(deps.tenantId, domain);
    return entries.flatMap((e) => (e.data as { tools?: unknown[] }).tools ?? []) as StoredTool[];
  },
});
```

If `Registry` exposes a differently-named domain lookup, use that — read `packages/registry/src/store.ts` and match its actual signature rather than inventing one.

- [ ] **Step 5: Run to verify it passes**

Run: `npx vitest run packages/mcp-server/src/analyze-tools.test.ts && npx tsc -p tsconfig.json`
Expected: PASS — 6 tests; typecheck clean

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "feat(mcp-server): hypercrawl_analyze and hypercrawl_quality

analyze reports page structure so a caller can decide what to generate a tool
for. quality scores stored tools against the live page and reports whether a
field resolved via its primary selector or a lower-confidence fallback — the
drift signal that a redesign is about to break a template."
```

---

### Task 5: Auth tools over MCP

**Files:**
- Modify: `packages/mcp-server/src/index.ts`
- Test: `packages/mcp-server/src/server.test.ts`

**Interfaces:**
- Consumes: `authSave(env, domain)`, `authList(env)` from `packages/cli/src/session.ts` (already exported; imported at `cli/src/index.ts:11`)
- Produces: MCP tools `hypercrawl_auth_save`, `hypercrawl_auth_list`

**Why:** both already work as CLI commands (`cli/src/index.ts:109-119`) but are unreachable from an MCP client, so a remote agent cannot capture or inspect an authenticated session. Ghost exposes both.

- [ ] **Step 1: Write the failing test**

Add to `packages/mcp-server/src/server.test.ts`, reusing that file's existing helpers:

```ts
describe("auth tools", () => {
  it("registers auth_save and auth_list", async () => {
    const names = await registeredToolNames();
    expect(names).toContain("hypercrawl_auth_save");
    expect(names).toContain("hypercrawl_auth_list");
  });

  it("auth_list returns a string payload without throwing", async () => {
    const res = await callTool("hypercrawl_auth_list", {});
    expect(res.content[0]!.text).toBeTypeOf("string");
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run packages/mcp-server/src/server.test.ts`
Expected: FAIL — tools not registered

- [ ] **Step 3: Register the tools**

In `packages/mcp-server/src/index.ts`, import `authSave` and `authList` from the CLI session module and register:

```ts
  server.registerTool(
    "hypercrawl_auth_save",
    {
      description:
        "Capture the current logged-in browser session for a domain and store it encrypted, " +
        "so later headless crawls of that domain run authenticated. Requires the Chrome " +
        "Collector extension to be connected.",
      inputSchema: { domain: z.string().describe("Bare domain, e.g. linkedin.com") },
    },
    async ({ domain }) => {
      try {
        const result = await authSave(process.env, domain);
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return {
          content: [
            {
              type: "text" as const,
              text: `hypercrawl_auth_save failed: ${(err as Error).message}`,
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    "hypercrawl_auth_list",
    {
      description:
        "List the domains with a stored authenticated session, and when each was saved.",
      inputSchema: {},
    },
    async () => {
      const entries = await authList(process.env);
      return { content: [{ type: "text" as const, text: JSON.stringify(entries, null, 2) }] };
    },
  );
```

- [ ] **Step 4: Run to verify it passes**

Run: `npx vitest run packages/mcp-server/src/server.test.ts && npx tsc -p tsconfig.json`
Expected: PASS; typecheck clean

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(mcp-server): expose auth_save and auth_list over MCP

Both already worked as CLI commands but were unreachable from an MCP client,
so a remote agent could not capture or inspect an authenticated session."
```

---

### Task 6: Ops tools

**Files:**
- Create: `packages/mcp-server/src/ops-tools.ts`
- Test: `packages/mcp-server/src/ops-tools.test.ts`
- Modify: `packages/mcp-server/src/index.ts`

**Interfaces:**
- Consumes: `AcquireRecord`, `rollup` from `@hypercrawl/core` (`observability.ts:34,107`)
- Produces: `EventRing` class with `push(r)`, `recent(n)`, `all()`; `registerOpsTools(server: McpServer, deps: OpsDeps): void`; type `OpsDeps`

**Why an in-memory ring:** `observability.ts` can roll records up, but nothing retains them between calls, so the numbers are unreachable from outside the process. A bounded ring makes `metrics`/`events`/`speed` real with no database; the durable version lands in Plan 6 over `runs`.

- [ ] **Step 1: Write the failing test**

Create `packages/mcp-server/src/ops-tools.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { EventRing } from "./ops-tools.js";
import type { AcquireRecord } from "@hypercrawl/core";

const rec = (url: string, tier: number): AcquireRecord =>
  ({ url, tier, ok: true, costUsd: 0.01, ms: 100 }) as unknown as AcquireRecord;

describe("EventRing", () => {
  it("retains pushed records", () => {
    const ring = new EventRing(10);
    ring.push(rec("https://a", 0));
    ring.push(rec("https://b", 1));
    expect(ring.all()).toHaveLength(2);
  });

  it("evicts the oldest past capacity", () => {
    const ring = new EventRing(2);
    ring.push(rec("https://a", 0));
    ring.push(rec("https://b", 1));
    ring.push(rec("https://c", 2));
    expect(ring.all()).toHaveLength(2);
    expect(ring.all()[0]!.url).toBe("https://b");
  });

  it("recent(n) returns the newest n, oldest first", () => {
    const ring = new EventRing(10);
    ring.push(rec("https://a", 0));
    ring.push(rec("https://b", 1));
    ring.push(rec("https://c", 2));
    expect(ring.recent(2).map((r) => r.url)).toEqual(["https://b", "https://c"]);
  });

  it("recent(n) beyond the held count returns everything", () => {
    const ring = new EventRing(10);
    ring.push(rec("https://a", 0));
    expect(ring.recent(50)).toHaveLength(1);
  });

  it("is empty before anything is pushed", () => {
    expect(new EventRing(5).all()).toEqual([]);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run packages/mcp-server/src/ops-tools.test.ts`
Expected: FAIL — `Cannot find module './ops-tools.js'`

- [ ] **Step 3: Implement**

Create `packages/mcp-server/src/ops-tools.ts`:

```ts
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { rollup, type AcquireRecord } from "@hypercrawl/core";

/**
 * Bounded in-memory record buffer.
 *
 * observability.ts can roll records up, but nothing retained them between
 * calls, so the numbers were unreachable. This makes metrics/events/speed real
 * with no database; the durable version lands in Plan 6 over the `runs` table.
 */
export class EventRing {
  private readonly buf: AcquireRecord[] = [];
  constructor(private readonly capacity = 500) {}

  push(r: AcquireRecord): void {
    this.buf.push(r);
    if (this.buf.length > this.capacity) {
      this.buf.splice(0, this.buf.length - this.capacity);
    }
  }

  /** The newest `n` records, oldest first. */
  recent(n: number): AcquireRecord[] {
    return this.buf.slice(Math.max(0, this.buf.length - n));
  }

  all(): AcquireRecord[] {
    return [...this.buf];
  }
}

/** p-th percentile of a numeric sample; 0 for an empty sample. */
function percentile(xs: number[], p: number): number {
  if (xs.length === 0) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  const i = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[i]!;
}

export interface OpsDeps {
  ring: EventRing;
  version: string;
  /** One line per configured/missing capability — reuse the CLI doctor's lines. */
  doctor: () => Promise<string[]>;
}

export function registerOpsTools(server: McpServer, deps: OpsDeps): void {
  server.registerTool(
    "hypercrawl_metrics",
    {
      description:
        "Aggregate acquisition metrics for this process: per-rung success rate, cost, and " +
        "latency. Use it to see which ladder rung is actually carrying traffic and what it costs.",
      inputSchema: {},
    },
    async () => ({
      content: [{ type: "text" as const, text: JSON.stringify(rollup(deps.ring.all()), null, 2) }],
    }),
  );

  server.registerTool(
    "hypercrawl_events",
    {
      description:
        "The most recent individual acquisition records (URL, rung, outcome, cost, duration). " +
        "Use this when a rollup looks wrong and you need the raw attempts behind it.",
      inputSchema: { limit: z.number().int().positive().max(500).optional() },
    },
    async ({ limit }) => ({
      content: [
        { type: "text" as const, text: JSON.stringify(deps.ring.recent(limit ?? 50), null, 2) },
      ],
    }),
  );

  server.registerTool(
    "hypercrawl_speed",
    {
      description:
        "Latency percentiles (p50/p90/p99) across retained acquisitions, overall and per rung.",
      inputSchema: {},
    },
    async () => {
      const all = deps.ring.all();
      const msOf = (r: AcquireRecord) => (r as unknown as { ms?: number }).ms ?? 0;
      const tierOf = (r: AcquireRecord) => (r as unknown as { tier?: number }).tier ?? -1;

      const byTier = new Map<number, number[]>();
      for (const r of all) {
        byTier.set(tierOf(r), [...(byTier.get(tierOf(r)) ?? []), msOf(r)]);
      }
      const ms = all.map(msOf);

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                count: all.length,
                overall: {
                  p50: percentile(ms, 50),
                  p90: percentile(ms, 90),
                  p99: percentile(ms, 99),
                },
                perTier: [...byTier.entries()]
                  .sort(([a], [b]) => a - b)
                  .map(([tier, xs]) => ({
                    tier,
                    count: xs.length,
                    p50: percentile(xs, 50),
                    p90: percentile(xs, 90),
                  })),
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerTool(
    "hypercrawl_setup",
    {
      description:
        "Report which capabilities are configured and which are inert for want of a credential " +
        "(unblocker, captcha solver, proxies, database, LLM key). Every tier degrades silently " +
        "when unconfigured, so this is how you tell 'not applicable' from 'never wired up'.",
      inputSchema: {},
    },
    async () => ({
      content: [
        {
          type: "text" as const,
          text: [`HyperCrawl ${deps.version}`, ...(await deps.doctor())].join("\n"),
        },
      ],
    }),
  );
}
```

- [ ] **Step 4: Wire into the server and feed the ring**

In `packages/mcp-server/src/index.ts`:

```ts
import { EventRing, registerOpsTools } from "./ops-tools.js";

const eventRing = new EventRing(Number(process.env.HYPERCRAWL_EVENT_RING ?? 500));

registerOpsTools(server, {
  ring: eventRing,
  version: deps.version,
  doctor: async () => doctorLines(process.env),
});
```

Push a record wherever `toAcquireRecord` is already produced (the acquire tool's completion path) — `eventRing.push(toAcquireRecord(url, outcome))`. Reuse whatever the CLI `doctor` command already prints (`packages/cli/src/commands.ts:55` builds those lines); do not write a second capability report.

- [ ] **Step 5: Run to verify it passes**

Run: `npx vitest run packages/mcp-server/src/ops-tools.test.ts && npx tsc -p tsconfig.json`
Expected: PASS — 5 tests; typecheck clean

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "feat(mcp-server): metrics, events, speed, and setup tools

observability.ts could roll records up but nothing retained them, so the
numbers were unreachable from outside the process. A bounded ring makes them
real with no database.

setup reports which tiers are configured vs inert — every tier degrades
silently when unconfigured, so this distinguishes 'not applicable' from
'never wired up'."
```

---

### Task 7: Runtime gaps — cache, resource blocking, breaker env

**Files:**
- Create: `packages/core/src/cache.ts`
- Test: `packages/core/src/cache.test.ts`
- Modify: `packages/core/src/browser.ts:398`
- Modify: `packages/core/src/proxy.ts`
- Modify: `packages/core/src/index.ts`
- Modify: `docs/USAGE.md`

**Interfaces:**
- Consumes: nothing new
- Produces: `ResponseCache` class with `get(key): string | null`, `set(key, value): void`, `size(): number`, `clear(): void`; `cacheFromEnv(env?): ResponseCache`; `DrivablePageOptions.blockResources?: string[]`

**Closes three Layer 3b gaps.** The rest: downloads (Task 2), browser caps (Task 1), named profiles + proxy strategy + WebRTC/WebGL (Plan 3), `research_sessions` + monitor throttling (Plan 6).

- [ ] **Step 1: Write the failing test**

Create `packages/core/src/cache.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { ResponseCache } from "./cache.js";

describe("ResponseCache", () => {
  it("returns a stored value before the TTL elapses", () => {
    let now = 0;
    const c = new ResponseCache({ ttlMs: 100, maxEntries: 10, now: () => now });
    c.set("k", "v");
    now = 50;
    expect(c.get("k")).toBe("v");
  });

  it("expires a value after the TTL", () => {
    let now = 0;
    const c = new ResponseCache({ ttlMs: 100, maxEntries: 10, now: () => now });
    c.set("k", "v");
    now = 101;
    expect(c.get("k")).toBeNull();
  });

  it("returns null for a key never set", () => {
    expect(new ResponseCache({ ttlMs: 100, maxEntries: 10 }).get("nope")).toBeNull();
  });

  it("evicts the oldest entry past maxEntries", () => {
    const c = new ResponseCache({ ttlMs: 1000, maxEntries: 2 });
    c.set("a", "1");
    c.set("b", "2");
    c.set("c", "3");
    expect(c.size()).toBe(2);
    expect(c.get("a")).toBeNull();
    expect(c.get("c")).toBe("3");
  });

  it("overwrites rather than duplicating on repeat set", () => {
    const c = new ResponseCache({ ttlMs: 1000, maxEntries: 5 });
    c.set("k", "1");
    c.set("k", "2");
    expect(c.size()).toBe(1);
    expect(c.get("k")).toBe("2");
  });

  it("drops an expired entry from size on read", () => {
    let now = 0;
    const c = new ResponseCache({ ttlMs: 10, maxEntries: 5, now: () => now });
    c.set("k", "v");
    now = 20;
    c.get("k");
    expect(c.size()).toBe(0);
  });

  it("clear empties it", () => {
    const c = new ResponseCache({ ttlMs: 1000, maxEntries: 5 });
    c.set("a", "1");
    c.clear();
    expect(c.size()).toBe(0);
  });

  it("is disabled when ttlMs is 0 — set is a no-op", () => {
    const c = new ResponseCache({ ttlMs: 0, maxEntries: 5 });
    c.set("k", "v");
    expect(c.get("k")).toBeNull();
    expect(c.size()).toBe(0);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run packages/core/src/cache.test.ts`
Expected: FAIL — `Cannot find module './cache.js'`

- [ ] **Step 3: Implement the cache**

Create `packages/core/src/cache.ts`:

```ts
export interface ResponseCacheOptions {
  /** Entry lifetime in ms. 0 disables the cache entirely. */
  ttlMs: number;
  /** Hard entry cap; oldest is evicted first. */
  maxEntries: number;
  /** Injected clock for tests. */
  now?: () => number;
}

interface Entry {
  value: string;
  expiresAt: number;
}

/**
 * TTL + max-entry response cache (Ghost's GHOST_CACHE_TTL_MS /
 * GHOST_CACHE_MAX_ENTRIES).
 *
 * Matters most for monitoring: a scheduled recrawl of an unchanged page
 * otherwise refetches every time, and on metered residential bandwidth that is
 * the difference between a cheap check and an expensive one.
 *
 * Eviction is insertion-ordered via Map iteration order — set() on an existing
 * key deletes first so the entry re-enters as newest.
 */
export class ResponseCache {
  private readonly map = new Map<string, Entry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(opts: ResponseCacheOptions) {
    this.ttlMs = opts.ttlMs;
    this.maxEntries = opts.maxEntries;
    this.now = opts.now ?? Date.now;
  }

  get(key: string): string | null {
    const e = this.map.get(key);
    if (!e) return null;
    if (this.now() >= e.expiresAt) {
      this.map.delete(key);
      return null;
    }
    return e.value;
  }

  set(key: string, value: string): void {
    if (this.ttlMs <= 0) return;
    this.map.delete(key);
    this.map.set(key, { value, expiresAt: this.now() + this.ttlMs });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      this.map.delete(oldest.value);
    }
  }

  size(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
  }
}

/** Build a cache from env: HYPERCRAWL_CACHE_TTL_MS, HYPERCRAWL_CACHE_MAX_ENTRIES. */
export function cacheFromEnv(env: NodeJS.ProcessEnv = process.env): ResponseCache {
  return new ResponseCache({
    ttlMs: Number(env.HYPERCRAWL_CACHE_TTL_MS ?? 0),
    maxEntries: Number(env.HYPERCRAWL_CACHE_MAX_ENTRIES ?? 200),
  });
}
```

Add `export * from "./cache.js";` to `packages/core/src/index.ts`.

- [ ] **Step 4: Add resource blocking**

In `packages/core/src/browser.ts`, add to `DrivablePageOptions`:

```ts
  /**
   * Resource types to abort before they load: "image" | "font" | "media" |
   * "stylesheet". Defaults from HYPERCRAWL_BLOCK_RESOURCES (comma-separated).
   * Cuts page weight sharply, which matters on metered residential bandwidth.
   * Do NOT block "stylesheet" when the caller needs a screenshot.
   */
  blockResources?: string[];
```

In the context-setup path, after the page is created, apply the route filter when the list is non-empty:

```ts
  const blocked =
    opts.blockResources ??
    (process.env.HYPERCRAWL_BLOCK_RESOURCES
      ? process.env.HYPERCRAWL_BLOCK_RESOURCES.split(",").map((s) => s.trim()).filter(Boolean)
      : []);
  if (blocked.length > 0) {
    await page.route("**/*", (route) =>
      blocked.includes(route.request().resourceType()) ? route.abort() : route.continue(),
    );
  }
```

Apply on the Playwright path only. The Puppeteer backend needs `setRequestInterception` and is deliberately out of scope — leave it unblocked rather than half-implementing it.

- [ ] **Step 5: Expose the breaker thresholds**

In `packages/core/src/proxy.ts`, change the `ProxyPool` constructor defaults to consult env before the current constants:

```ts
    this.threshold =
      opts.failureThreshold ?? Number(process.env.HYPERCRAWL_CB_FAILURE_THRESHOLD ?? 3);
    this.resetMs = opts.resetMs ?? Number(process.env.HYPERCRAWL_CB_RESET_MS ?? 60_000);
```

An explicit option still wins, so every existing test that passes options is unaffected.

- [ ] **Step 6: Run the full suite**

Run: `npx vitest run && npx tsc -p tsconfig.json`
Expected: all PASS, typecheck clean

- [ ] **Step 7: Document every new tool and env var**

In `docs/USAGE.md`, add a "Browser session tools" section listing the 15 `hypercrawl_browser_*` tools, noting that every primitive takes a `sessionId` from `hypercrawl_browser_open` and that sessions must be closed. Then list `hypercrawl_analyze`, `hypercrawl_quality`, `hypercrawl_auth_save`, `hypercrawl_auth_list`, `hypercrawl_metrics`, `hypercrawl_events`, `hypercrawl_speed`, `hypercrawl_setup`.

Add an "Env" section documenting: `HYPERCRAWL_MAX_SESSIONS` (4), `HYPERCRAWL_EVENT_RING` (500), `HYPERCRAWL_CACHE_TTL_MS` (0 = disabled), `HYPERCRAWL_CACHE_MAX_ENTRIES` (200), `HYPERCRAWL_BLOCK_RESOURCES` (comma-separated, empty), `HYPERCRAWL_CB_FAILURE_THRESHOLD` (3), `HYPERCRAWL_CB_RESET_MS` (60000).

- [ ] **Step 8: Commit**

```bash
git add -A
git commit -m "feat(core): response cache, resource blocking, breaker env

Three of the Layer 3b runtime gaps against Ghost.

The cache matters most for monitoring: a scheduled recrawl of an unchanged
page otherwise refetches every time, which on metered residential bandwidth
is the difference between a cheap check and an expensive one. Disabled by
default (ttl 0) so nothing changes until it is switched on.

Breaker thresholds were constructor-only, so production could not be tuned
without a deploy. An explicit option still wins."
```

---

## Verification

```bash
npx vitest run                  # all suites green
npx tsc -p tsconfig.json        # clean
```

Manual smoke — the multi-step interaction that was impossible before this plan:

```bash
npx tsx packages/cli/src/index.ts serve --transport http
```

1. `hypercrawl_browser_open {url:"https://news.ycombinator.com"}` → returns a `sessionId`
2. `hypercrawl_browser_read_page {sessionId}` → element refs
3. `hypercrawl_browser_click {sessionId, ref:"<a ref from step 2>"}` → same page, navigated
4. `hypercrawl_browser_screenshot {sessionId}` → an image block
5. `hypercrawl_browser_list {}` → one session, small `idleMs`
6. `hypercrawl_browser_close {sessionId}` → closed
7. `hypercrawl_browser_list {}` → empty

Then confirm the cap and the ops surface:
- With `HYPERCRAWL_MAX_SESSIONS=4`, open five sessions → the fifth returns a readable `max_sessions` error, not a crash
- `hypercrawl_metrics {}` after a few `hypercrawl_acquire` calls → non-zero counts
- `hypercrawl_setup {}` → names each unconfigured tier

## What this plan does NOT do

- **No monitors, macros, research, or export.** All need Plan 2's Postgres schema. Plan 6.
- **No run-attributed artifact store.** `download` reports byte counts from an in-page fetch; persisting blobs against a run is Plan 6.
- **No WebRTC/WebGL stealth, named profiles, or proxy strategy.** Those are the identity-isolation set and belong with the account pool in Plan 3.
- **No Puppeteer resource blocking.** Playwright path only; the Puppeteer backend needs `setRequestInterception` and is deliberately left unblocked rather than half-implemented.
- **No monitor throttling.** There are no monitors yet.
