# HyperCrawl — Agent + Learn-mode parity on Puppeteer — Batch 2 Design

- **Date:** 2026-06-20
- **Status:** Approved (design); pending implementation
- **Scope:** Batch 2 of the 4-batch program. Stacked on Batch 1
  (`feat/be-puppeteer-backend-batch1`, PR #41).
- **Depends on:** Batch 1's `BrowserBackend` seam (`@hypercrawl/core/backend/`).

## Summary

Bring the two remaining Playwright-only paths to parity on the Puppeteer backend:
(1) the **DOM-driven LLM agent** (`@hypercrawl/agent` `driver.ts` — `read_page` snapshot,
click/type, tabs, screenshot) and (2) **`learn` mode** (live network recording →
api-replay). Both are achieved by introducing a **backend-neutral `DriverPage`**
abstraction and a Puppeteer recording session, then routing the agent and learn paths
through the `backend` selector added in Batch 1. After Batch 2 a job can ask for
`backend: "puppeteer"` on the agent and on learn/acquire, not just on capture.

## Goal & non-goals

**Goal:** `withDrivablePage`, the agent `PageDriver`, and the learn recording session all
run on either backend, selected per job; default stays `playwright`; existing agent and
learn behavior is byte-for-byte unchanged on the Playwright path.

**Non-goals (Batch 2):** Vercept computer-use (Batch 3); form-submission flows (Batch 4);
any change to the model loop (`loop.ts`), tool schemas beyond adding `backend`/`headless`,
or the session store.

## Background (current Playwright-only surfaces)

- `packages/agent/src/driver.ts` — `createPlaywrightDriver(page: Page)`. Uses
  Playwright-specific calls the structural interfaces don't cover: `page.locator(sel)`,
  `page.getByRole(role,{name})`, `page.getByText(text)`, `loc.fill/type/press/click`,
  `page.mouse.{click,wheel}`, `page.keyboard.{type,press}`, `context.newPage()` (tabs),
  `page.bringToFront()`, `page.screenshot()`, `page.evaluate(fn,arg)`. The loop logic
  (ref snapshot via `page.evaluate`, resolve→x/y fallback, tab tracking) is backend-neutral.
- `packages/core/src/browser.ts` `withDrivablePage` — returns a raw Playwright `Page`
  (Batch 1 left this on Playwright, added only `headless`).
- `packages/core/src/learn-browser.ts` `openBrowserRecordingSession` — Playwright wiring
  of `withDrivablePage` + `recordApiTraffic`. `recordApiTraffic`/`findDataResponse`
  (`network.ts`) are already structural; Puppeteer's `HTTPResponse` satisfies `ResponseLike`.

## Architecture

### 1. Backend-neutral `DriverPage` (in `@hypercrawl/core/backend/`)

A small element/page surface the agent driver needs, satisfied by both backends:

```ts
export interface DriverHandle {        // a resolved element
  click(): Promise<void>;
  fill(text: string): Promise<void>;   // clear + set value
  type(text: string): Promise<void>;   // append keystrokes
  pressEnter(): Promise<void>;
}

export interface DriverPage {
  url(): string;
  title(): Promise<string>;
  content(): Promise<string>;
  goto(url: string, opts: { waitUntil: WaitUntil }): Promise<void>;
  evaluate<T>(fn: string | ((arg: unknown) => T), arg?: unknown): Promise<T>;
  /** Resolve ref/selector/role+text → handle (null when only x/y given). */
  resolve(p: { ref?: string; selector?: string; role?: string; text?: string },
          refs: Map<string, { selector: string }>): Promise<DriverHandle | null>;
  mouseClick(x: number, y: number): Promise<void>;
  mouseWheel(dx: number, dy: number): Promise<void>;
  keyboardType(text: string): Promise<void>;
  keyboardPress(key: string): Promise<void>;
  newTab(): Promise<DriverPage>;       // tab management
  bringToFront(): Promise<void>;
  isClosed(): boolean;
  screenshotPng(): Promise<Buffer>;
}
```

### 2. Backend exposes a drivable page

Extend `BrowserBackend` with:

```ts
openDrivable(spec: OpenPageSpec): Promise<{ driver: DriverPage; close(): Promise<void> }>;
```

- `PlaywrightBackend.openDrivable` wraps today's `withDrivablePage` context/page in
  `createPlaywrightDriverPage(page)`.
- `PuppeteerBackend.openDrivable` opens a stealth Puppeteer page (reusing Batch 1's
  context setup: UA/proxy/sessions/headless) wrapped in `createPuppeteerDriverPage(page)`.

`browser.ts` `withDrivablePage` is backendized: `getBackend(resolveBackend(opts.backend))
.openDrivable(spec)`, gaining `backend?` (it already has `headless?`). It returns a
`DriverPage` + `close`. The injected-`browser` test escape hatch keeps returning a
Playwright-wrapped driver.

### 3. Driver adapters (in `@hypercrawl/agent`)

- Refactor `driver.ts`: the loop logic moves into `createDriver(driverPage: DriverPage)`
  — the `read_page` snapshot (`driverPage.evaluate`), resolve→x/y fallback, tab tracking,
  challenge wait, captcha. ALL the today-Playwright primitive calls go through `DriverPage`.
- `createPlaywrightDriverPage(page: Page)` — adapter mapping `DriverPage` to Playwright
  (`locator`/`getByRole`/`getByText`, `fill/type/press`, `mouse`/`keyboard`, `newPage`,
  `screenshot`). Behavior identical to today.
- `createPuppeteerDriverPage(page: PuppeteerPage)` — adapter mapping `DriverPage` to
  Puppeteer: resolve via `page.$(selector)` / `page.$x` / evaluate-based role+text match;
  `fill` = focus + select-all + type (Puppeteer has no `fill`); `type` = `el.type`;
  `pressEnter` = `el.press('Enter')`; `mouseClick`/`mouseWheel` via `page.mouse`;
  `keyboardType`/`keyboardPress` via `page.keyboard`; tabs via `browser.newPage()` +
  target tracking; `screenshotPng` via `page.screenshot({type:'png',encoding:'binary'})`.
- `createPlaywrightDriver(page)` stays as a thin back-compat wrapper:
  `createDriver(createPlaywrightDriverPage(page))`.

### 4. Learn-mode parity (in `@hypercrawl/core`)

- `recordApiTraffic` / `findDataResponse` reused unchanged (Puppeteer `HTTPResponse`
  satisfies `ResponseLike` — `url/status/headers/json/request().method()/.resourceType()`).
- Add `openPuppeteerRecordingSession`: opens a Puppeteer drivable page, attaches
  `page.on('response', …)` via `recordApiTraffic`, exposes the `RecordingHandle`
  (`navigate`/`settle`/`content`/`recorder`/`close`).
- `makeLearnApi` already takes an injected `OpenRecordingSession` — wire a backend-aware
  opener so `acquireData`'s learn path uses the requested backend.

### 5. Consumer surface

- The `hypercrawl_agent` MCP tool gains optional `backend` (`"playwright"|"puppeteer"`)
  and `headless` (boolean), threaded to the agent's `withDrivablePage`/run options.
- The `data` tool's **learn** tier honors the same `backend` (Batch 1 wired its capture
  tier; Batch 2 wires its recording tier).
- Defaults unchanged → omitted = playwright + headless.

## What stays shared / unchanged

The model loop (`loop.ts`), tool definitions/types, ref-snapshot DOM script,
challenge/captcha helpers, `recordApiTraffic`/`findDataResponse`, `learnApiFromCaptured`,
the session store, and the entire Batch 1 capture path.

## Testing

- `DriverPage` adapter unit tests for BOTH backends via fakes: ref→selector resolution,
  fill-vs-type semantics, x/y fallback, tab open/switch/close, screenshot returns base64,
  keyboard/mouse mapping.
- `createDriver` loop test over a fake `DriverPage` (backend-agnostic) — proves the loop
  logic is shared; the existing Playwright driver test keeps passing through the wrapper.
- Learn parity: `openPuppeteerRecordingSession` records a synthetic JSON response (fake)
  and `makeLearnApi` distills it; backend selection routes correctly.
- Gated real smoke (`skipIf(!puppeteerInstalled)`): drive a local fixture form on the
  Puppeteer backend — `read_page` returns refs, `type` fills a field, `click` submits,
  `screenshot` returns PNG bytes.
- Full suite + typecheck green; all existing agent/learn tests unchanged.

## File change map (Batch 2)

**New:** `packages/core/src/backend/driver-types.ts` (DriverPage/DriverHandle);
`packages/agent/src/driver-playwright.ts` + `driver-puppeteer.ts` (adapters) + tests;
`packages/core/src/learn-puppeteer.ts` (recording session) + test.

**Edit:** `backend/types.ts` (+`openDrivable`), `backend/playwright.ts` +
`backend/puppeteer.ts` (implement `openDrivable`), `core/src/browser.ts`
(`withDrivablePage` backendized, +`backend`), `agent/src/driver.ts` (extract
`createDriver`; keep `createPlaywrightDriver` wrapper), `agent/src/index.ts` exports,
`agent` runAgent wiring (thread backend), `core/src/learn-browser.ts` /
`waterfall`/`acquireData` wiring, `mcp-server` agent + data(learn) schemas,
`packages/agent/package.json` (+puppeteer for types, already a core dep).

**Unchanged:** loop.ts, tool types, session store, Batch 1 capture path, default behavior.

## Risks

- **Role/text resolution on Puppeteer** has no `getByRole`/`getByText`; the adapter
  resolves via the in-page ref markers (already set by the shared snapshot) plus an
  evaluate-based accessible-name match. The ref path (the agent's primary) is exact;
  role+text is the fallback and is covered by tests.
- **Tab/target tracking** differs (Puppeteer `browserContext.pages()` / `targetcreated`);
  the adapter encapsulates it so the shared loop is unaffected.
