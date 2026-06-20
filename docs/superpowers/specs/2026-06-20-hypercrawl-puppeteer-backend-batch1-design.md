# HyperCrawl — Pluggable Browser Backend + Puppeteer (stealth) + Headful — Batch 1 Design

- **Date:** 2026-06-20
- **Status:** Approved (design); pending implementation plan
- **Author:** Shawn Reddy (with Claude)
- **Scope:** Batch 1 of a 4-batch program (see "Program context" below)

## Summary

Add a pluggable browser-backend layer to `@hypercrawl/core` so the engine can run
a job on either **Playwright** (today's default) or a true **Puppeteer** runtime
(`puppeteer-extra` + `puppeteer-extra-plugin-stealth`), selected per job. Puppeteer
is the stealth/anti-bot escalation for hard targets where the Playwright-Chromium
path gets blocked. Batch 1 brings the Puppeteer backend to parity on **capture,
proxy, and authed sessions**, adds **headful (non-headless)** as a per-job option on
both backends, and exposes the selection through `FetchOptions`/`DrivablePageOptions`
and the MCP tools. The default path is unchanged, so existing callers are unaffected.

## Goal & non-goals

**Goal:** genuine per-job choice between two browser runtimes, with Puppeteer giving
`puppeteer-extra-plugin-stealth`-grade evasion plus headful operation, while every
other engine feature (proxy rotation + circuit-breaker, JS-challenge waiting, captcha
solving, hydration/extraction, pagination, the encrypted per-tenant session store)
keeps working unchanged over whichever backend a job picks.

**Non-goals (Batch 1):**
- The DOM-driven LLM **agent** on Puppeteer → **Batch 2**.
- `learn` / api-replay on Puppeteer → **Batch 2** (the capture primitive already
  works; only the recording-session wiring is deferred).
- Vercept **computer-use** driver → **Batch 3**.
- End-to-end **form-submission / "execute applications"** flows → **Batch 4**.
- No changes to the session store schema, RLS, proxy pool, or captcha solver.

## Program context (why batches)

This design is Batch 1 of a staged program turning HyperCrawl into a multi-modality
automation engine consumable by both Hyperscale and the Cliqk outbound platform:

1. **Batch 1 (this doc):** `BrowserBackend` seam + Puppeteer backend (capture /
   stealth / proxy / sessions) + headful.
2. **Batch 2:** Agent + `learn`-mode parity on Puppeteer (backend-neutral `DriverPage`).
3. **Batch 3:** Vercept computer-use driver (vision-based modality over a headful
   live page). *Vercept's developer API surface must be verified before designing.*
4. **Batch 4:** Form-submission / end-to-end "execute applications" flows.

Each batch is its own spec → plan → PR. The downstream **Cliqk port** consumes the
result; nothing Cliqk-specific enters `@hypercrawl/core`.

## Background: why this is tractable

`@hypercrawl/core` is already written against **minimal structural interfaces** so
"Playwright's X satisfies it," rather than against Playwright's concrete types in the
shared logic:

- `ActionablePage`, `NavigablePage`, `ChallengePage`, `InitScriptTarget` (`browser.ts`)
- `SolvablePage` (`captcha.ts`)
- `ResponseLike`, `ResponseEmitter` (`network.ts`)
- `OpenRecordingSession` / `RecordingHandle` (`learn-browser.ts`)

Because the shared capture/challenge/captcha/proxy-feedback/hydration code only ever
sees those surfaces, a second backend only has to (a) launch a browser, (b) open a
realistic context+page, and (c) return a page object that satisfies those interfaces.
Notably, Puppeteer's `HTTPResponse` already satisfies `ResponseLike`
(`.url()/.status()/.headers()/.json()/.request().method()/.request().resourceType()`),
so `recordApiTraffic`/`findDataResponse` need no changes — only the recording-session
wiring (Batch 2) does.

## Architecture

### The `BrowserBackend` seam

New module group: `packages/core/src/backend/`.

```ts
// backend/types.ts
import type { ActionablePage, NavigablePage, ChallengePage } from "../browser.js";
import type { ResponseEmitter } from "../network.js";
import type { StorageState } from "../browser.js";

export type BackendId = "playwright" | "puppeteer";

/** Resolved, backend-neutral spec for opening a realistic page.
 *  Caller has already resolved proxyUrl (resolveProxyUrl) and stealth flag. */
export interface OpenPageSpec {
  headless?: boolean;                 // default true
  launchArgs?: string[];              // merged with serverBrowserArgs(...)
  userAgent?: string;                 // default DEFAULT_USER_AGENT
  viewport?: { width: number; height: number };
  extraHTTPHeaders?: Record<string, string>;
  locale?: string;
  proxyUrl?: string;                  // already resolved
  storageState?: StorageState;        // authed session (cookies + origins)
  stealth?: boolean;                  // default true
}

/** A live page normalized to the engine's structural surfaces. */
export interface EnginePage extends ActionablePage, NavigablePage, ChallengePage, ResponseEmitter {
  content(): Promise<string>;
  url(): string;
  title(): Promise<string>;
}

export interface OpenedPage {
  page: EnginePage;
  /** Tear down the context (and the browser when open() launched it). */
  close(): Promise<void>;
}

export interface BrowserBackend {
  readonly id: BackendId;
  open(spec: OpenPageSpec): Promise<OpenedPage>;
  /** null when this backend's browser binary is not installed. */
  executablePath(): string | null;
}
```

```ts
// backend/registry.ts
export function resolveBackend(opt?: BackendId, env = process.env): BackendId {
  if (opt) return opt;
  const e = env.HYPERCRAWL_BACKEND;
  if (e === "puppeteer" || e === "playwright") return e;
  return "playwright"; // default unchanged
}

export function getBackend(id: BackendId): BrowserBackend { /* playwright | puppeteer */ }
```

`resolveBackend` mirrors the existing `stealthEnabled` / `resolveProxyUrl` precedence
pattern (explicit option → env → default).

### Two implementations

- `backend/playwright.ts` — `PlaywrightBackend`. Lifts today's launch + `newContext`
  + `applyStealth` + `applyEvalShim` + `buildContextOptions` logic behind `open()`.
  Behavior identical to today; this is a refactor, not a behavior change.
- `backend/puppeteer.ts` — `PuppeteerBackend`. Uses `puppeteer-extra` with
  `puppeteer-extra-plugin-stealth` for launch + page; applies proxy, sessions, UA,
  viewport, headers, and the esbuild `__name` shim.

### How `browser.ts` changes

The **capture helpers** — `withBrowser` / `withContextPage` / `fetchRenderedHtml` /
`fetchRenderedPages` — stop calling `chromium.launch` inline and instead:

1. `const id = resolveBackend(opts.backend);`
2. `const { page, close } = await getBackend(id).open(spec);` where `spec` is built
   from the already-resolved UA/proxy/storageState/stealth/headless.
3. Run the **unchanged** shared capture pipeline against `page` (challenge wait,
   actions, captcha, `page.content()`), then `reportEnvProxyResult(...)`, then `close()`.

`withDrivablePage` (the agent / learn recording-session path) is **not** backendized in
Batch 1: its consumers (the agent `PageDriver`, `openBrowserRecordingSession`) need the
rich Playwright `Page`, and the backend-neutral `DriverPage` that lets it run on
Puppeteer is **Batch 2**. In Batch 1 it stays on Playwright and gains only the `headless`
option; `backend` routing for the drivable/agent path lands in Batch 2.

Option additions in Batch 1:

```ts
// FetchOptions (capture path — fully backendized this batch)
backend?: BackendId;   // default via resolveBackend
headless?: boolean;    // default true

// DrivablePageOptions (drive/agent path)
headless?: boolean;    // default true — added now
// backend?: BackendId — deferred to Batch 2 with the DriverPage abstraction
```

(The injected-`browser` test escape hatch stays: when `opts.browser` is supplied it is
used as-is on the Playwright path, preserving existing tests.)

## Puppeteer backend — parity details

- **Dependencies** added to `@hypercrawl/core`: `puppeteer`, `puppeteer-extra`,
  `puppeteer-extra-plugin-stealth`. (Pin to current stable majors in package.json.)
- **Stealth:** the Puppeteer backend uses `puppeteer-extra-plugin-stealth` as its
  evasion mechanism. The hand-rolled `STEALTH_SCRIPTS` (`stealth.ts`) remain the
  Playwright backend's mechanism — untouched. When `stealth: false`, the plugin is
  not registered. The esbuild `__name` identity shim is injected on **both** backends
  (`page.evaluateOnNewDocument(...)` for Puppeteer) so future in-page `evaluate` with
  named functions works.
- **Headful:** `headless: false` opens a real window locally. On the headless GCP/Docker
  host it runs under a virtual display (`xvfb-run` / an Xvfb `:99` already in the deploy
  story); `serverBrowserArgs` still appends `--no-sandbox --disable-dev-shm-usage` when
  `HYPERCRAWL_BROWSER_NOSANDBOX` is set. The deploy README gains a short "headful on the
  server" note.
- **Proxy:** launch with `--proxy-server=<host:port>` parsed from the resolved proxy
  URL; when the URL carries `user:pass`, call `page.authenticate({ username, password })`
  before navigation. The proxy circuit-breaker (`reportEnvProxyResult`) is keyed on the
  resolved URL string and is **backend-neutral** — unchanged.
- **Sessions (authed):** read from the existing encrypted per-tenant store (no store
  changes). Map `StorageState`:
  - `cookies` → `page.setCookie(...cookies)` (Playwright and Puppeteer cookie fields
    align: `name`, `value`, `domain`, `path`, `expires`, `httpOnly`, `secure`,
    `sameSite`; a thin normalizer handles `expires` sentinel and `sameSite` casing).
  - `origins` (localStorage) → a per-origin `page.evaluateOnNewDocument(...)` that
    writes the localStorage entries when `location.origin` matches, so they're present
    before site scripts run.
- **Context options:** UA (`DEFAULT_USER_AGENT` unless overridden), `viewport`
  (1366×900 default), `extraHTTPHeaders` (`Accept-Language`), `locale` — same realistic
  fingerprint the Playwright path presents, so both backends look identical on the wire
  aside from the stealth implementation.

## Per-job selection surface (consumers)

- **Library:** `FetchOptions.backend` / `.headless` and `DrivablePageOptions.backend` /
  `.headless`.
- **Env default:** `HYPERCRAWL_BACKEND=puppeteer` flips the default for a whole
  deployment (used sparingly; per-job option wins).
- **MCP tools:** `crawl`, `data` (acquire), and `extract` add to their input schemas:
  - `backend`: `"playwright" | "puppeteer"` (optional; default resolves to playwright)
  - `headless`: boolean (optional; default true)
  Threaded straight into `FetchOptions`. Existing callers omit them → behavior
  unchanged. Hyperscale / the future Cliqk port opt into `puppeteer` (and `headless:false`
  where needed) on the jobs that need it.

## What stays shared (unchanged)

`waitForChallengeResolved`, captcha solving (`solveCaptchaOnPage` + `SolvablePage`),
`gotoWithFallback`, proxy resolution + feedback loop, hydration/extraction, markdown
conversion, pagination (`collectPages`/`fetchRenderedPages` loop), the encrypted
per-tenant session store, and `recordApiTraffic` (Puppeteer `HTTPResponse` already
satisfies `ResponseLike`).

## Error handling & diagnostics

- Requesting `backend: "puppeteer"` when Puppeteer's Chromium is not installed →
  a clear, actionable error naming the one-line install fix (same UX as today's
  `chromiumStatus()` for Playwright).
- `doctor` / `status` report **both** engines' `executablePath` and install state.
- Backend launch / navigation errors propagate through the existing proxy-feedback
  failure path (a dead exit still trips out of rotation).
- No silent fallback between backends: if a job asks for Puppeteer and it can't launch,
  it errors loudly rather than quietly running on Playwright (avoids masking the very
  anti-bot escalation the caller asked for).

## Testing strategy

- **Unit (structural fakes, repo's existing pattern):**
  - `resolveBackend` precedence (option → env → default).
  - Both backends satisfy the `BrowserBackend` contract (a shared contract test
    parameterized over a fake-injected variant).
  - Puppeteer cookie/localStorage mapping (`StorageState` → `setCookie` args +
    init-script) via a fake page.
  - Proxy-arg construction (`--proxy-server` + `authenticate` call) via a fake launcher.
- **Integration smoke (gated):** `describe.skipIf(!puppeteerInstalled)` launches real
  Puppeteer headless **and** headful against a local HTML fixture and asserts:
  `navigator.webdriver === undefined` (stealth active), the realistic UA is present,
  cookie seeding lands, and `page.content()` returns the fixture.
- All existing Playwright tests stay green (default backend unchanged).

## File change map (Batch 1)

**New**
- `packages/core/src/backend/types.ts`
- `packages/core/src/backend/registry.ts`
- `packages/core/src/backend/playwright.ts`
- `packages/core/src/backend/puppeteer.ts`
- `packages/core/src/backend/*.test.ts` (registry, contract, puppeteer mapping)

**Edit**
- `packages/core/src/browser.ts` — delegate the capture helpers
  (`withBrowser`/`withContextPage`/`fetchRenderedHtml`/`fetchRenderedPages`) to the
  backend; add `backend`+`headless` to `FetchOptions` and `headless` to
  `DrivablePageOptions` (drivable-path `backend` routing is Batch 2).
- `packages/core/src/index.ts` — export the backend surface.
- `packages/core/package.json` — add `puppeteer`, `puppeteer-extra`,
  `puppeteer-extra-plugin-stealth`.
- `packages/mcp-server/src/*` — add `backend`/`headless` to `crawl` / `data` /
  `extract` tool input schemas; thread to `FetchOptions`.
- `packages/hypercrawl-mcp/src/*` and CLI `doctor` — report both engines.
- `deploy/` docs — short headful-on-server (xvfb) note.

**Unchanged**
- registry/session store, RLS, captcha, proxy pool, hydration, network, and the
  agent driver (Batch 2).

## Cliqk portability

The backend lives entirely in `@hypercrawl/core` and is selected by a plain
option/env. The future Cliqk port (separate cross-org cycle) consumes HyperCrawl
identically — whether as the deployed MCP server or embedded — passing
`backend: "puppeteer"` (and `headless: false` where a target needs it) on the jobs
that need it. No Cliqk-specific code enters core.

## Open questions / risks

- **Bundle / install weight:** adding Puppeteer pulls a second Chromium download.
  Mitigation: it's an opt-in backend; document the install step; `doctor` surfaces it.
- **Headful on the server:** depends on the Xvfb/virtual-display story on the GCP VM;
  Batch 1 documents it and the smoke test covers headful locally. Real-server headful
  is exercised when Batch 3 (computer-use) needs it.
- **Cookie `sameSite` / `expires` edge cases** between Playwright `storageState` and
  Puppeteer `setCookie` — covered by the mapping unit test; expand fixtures if a real
  authed domain surfaces a mismatch.
