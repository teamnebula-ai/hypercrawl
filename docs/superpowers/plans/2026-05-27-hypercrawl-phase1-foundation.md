# HyperCrawl Phase 1 (Foundation) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stand up the HyperCrawl monorepo and deliver general-web to LLM-ready-markdown extraction end to end through a CLI and a stdio MCP server, with a SQLite tool registry that imports the legacy `~/.hypercrawl/registry.db`.

**Architecture:** TypeScript ESM monorepo (npm workspaces). `shared` holds zod schemas + config. `core` does Playwright rendering, HTML-to-markdown, and the resilient selector resolver (primary + ranked fallbacks). `registry` is a better-sqlite3 store schema-compatible with the legacy DB. `mcp-server` exposes tools over the MCP SDK (dependency-injected for testability). `cli` is a thin layer over the packages. Everything runs via `tsx` (no build step in Phase 1); tests run via `vitest`.

**Tech Stack:** Node >=20, TypeScript (ESM, `moduleResolution: Bundler`), tsx, vitest, zod, playwright, cheerio, turndown, better-sqlite3, @modelcontextprotocol/sdk.

**Conventions:**
- Workspace package names: `@hypercrawl/{shared,core,registry,mcp-server,cli}`. Imports use the package name, never relative cross-package paths.
- zod objects are named `XxxSchema`; the inferred type is `Xxx`.
- MCP tools are prefixed `hypercrawl_`. The persisted tool-def metadata key stays `_ghost_meta` for drop-in compatibility with the legacy registry (per spec section 4.2).
- Commit after every task. Branch: continue on `feat/be-hypercrawl-spec` (already checked out) — do NOT commit to `main`.

---

## File Structure

```
hypercrawl/
  package.json                      # root, npm workspaces, scripts
  tsconfig.base.json                # shared compiler options
  vitest.config.ts                  # test discovery
  .nvmrc                            # node version pin
  packages/
    shared/
      package.json
      tsconfig.json
      src/index.ts                  # re-exports
      src/schema.ts                 # zod schemas + types (Selector..Template)
      src/schema.test.ts
      src/config.ts                 # env + data-dir resolution
      src/config.test.ts
    core/
      package.json
      tsconfig.json
      src/index.ts
      src/selector.ts               # rankedSelectors + resolveSelector
      src/selector.test.ts
      src/markdown.ts               # htmlToMarkdown
      src/markdown.test.ts
      src/browser.ts                # fetchRenderedHtml
      src/browser.test.ts
      src/extract.ts                # runExtractTool (selectors -> data)
      src/extract.test.ts
    registry/
      package.json
      tsconfig.json
      src/index.ts
      src/db.ts                     # openDb + migrate
      src/db.test.ts
      src/store.ts                  # Registry class (CRUD + importLegacy)
      src/store.test.ts
    mcp-server/
      package.json
      tsconfig.json
      src/index.ts                  # createServer(deps)
      src/server.test.ts
    cli/
      package.json
      tsconfig.json
      src/index.ts                  # parseArgs dispatch + main
      src/commands.ts               # doctor/crawl/tools/extract/serve impls
      src/commands.test.ts
```

---

### Task 1: Monorepo bootstrap + tooling

**Files:**
- Create: `package.json`
- Create: `tsconfig.base.json`
- Create: `vitest.config.ts`
- Create: `.nvmrc`
- Create: `packages/shared/package.json`
- Create: `packages/shared/tsconfig.json`
- Create: `packages/shared/src/index.ts`
- Test: `packages/shared/src/smoke.test.ts`

- [ ] **Step 1: Write the failing test**

`packages/shared/src/smoke.test.ts`:
```ts
import { describe, it, expect } from "vitest";
import { PACKAGE_NAME } from "./index.js";

describe("toolchain smoke", () => {
  it("imports a workspace module", () => {
    expect(PACKAGE_NAME).toBe("@hypercrawl/shared");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/shared/src/smoke.test.ts`
Expected: FAIL — `vitest` not installed / cannot find `./index.js`.

- [ ] **Step 3: Create the toolchain files**

`.nvmrc`:
```
20
```

`package.json`:
```json
{
  "name": "hypercrawl",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "engines": { "node": ">=20" },
  "workspaces": ["packages/*"],
  "scripts": {
    "test": "vitest run",
    "test:watch": "vitest",
    "typecheck": "tsc -b",
    "doctor": "tsx packages/cli/src/index.ts doctor",
    "serve": "tsx packages/cli/src/index.ts serve"
  },
  "devDependencies": {
    "@types/node": "^22.10.0",
    "tsx": "^4.19.0",
    "typescript": "^5.7.0",
    "vitest": "^2.1.0"
  }
}
```

`tsconfig.base.json`:
```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "lib": ["ES2023"],
    "types": ["node"],
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "declaration": true,
    "skipLibCheck": true,
    "esModuleInterop": true,
    "resolveJsonModule": true,
    "verbatimModuleSyntax": true
  }
}
```

`vitest.config.ts`:
```ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/**/src/**/*.test.ts"],
    environment: "node",
  },
});
```

`packages/shared/package.json`:
```json
{
  "name": "@hypercrawl/shared",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "exports": { ".": "./src/index.ts" },
  "dependencies": { "zod": "^3.24.0" }
}
```

`packages/shared/tsconfig.json`:
```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "rootDir": "src", "outDir": "dist" },
  "include": ["src"]
}
```

`packages/shared/src/index.ts`:
```ts
export const PACKAGE_NAME = "@hypercrawl/shared";
```

- [ ] **Step 4: Install and run the test**

Run: `npm install && npx vitest run packages/shared/src/smoke.test.ts`
Expected: PASS (1 test).

> Note on imports: source uses `./index.js` specifiers (NodeNext-style) even though files are `.ts` — vitest and tsx resolve these correctly. Keep this convention in every package.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "chore: bootstrap monorepo toolchain (npm workspaces, vitest, tsx, shared pkg)"
```

---

### Task 2: `shared` — zod schemas & types

**Files:**
- Create: `packages/shared/src/schema.ts`
- Modify: `packages/shared/src/index.ts`
- Test: `packages/shared/src/schema.test.ts`

- [ ] **Step 1: Write the failing test**

`packages/shared/src/schema.test.ts`:
```ts
import { describe, it, expect } from "vitest";
import { TemplateSchema, ToolDefSchema, SelectorSetSchema } from "./schema.js";

const validSet = {
  primary: { method: "by_data", selector: "shreddit-post", confidence: 0.9 },
  fallbacks: [{ method: "by_context", selector: "article", confidence: 0.8 }],
};

describe("SelectorSetSchema", () => {
  it("accepts a valid selector set", () => {
    expect(SelectorSetSchema.parse(validSet).fallbacks).toHaveLength(1);
  });
  it("rejects confidence > 1", () => {
    const bad = { primary: { method: "by_data", selector: "x", confidence: 2 }, fallbacks: [] };
    expect(() => SelectorSetSchema.parse(bad)).toThrow();
  });
  it("defaults fallbacks to []", () => {
    const set = SelectorSetSchema.parse({ primary: validSet.primary });
    expect(set.fallbacks).toEqual([]);
  });
});

describe("ToolDefSchema", () => {
  it("parses an MCP tool def with _ghost_meta", () => {
    const tool = ToolDefSchema.parse({
      name: "reddit_extract_posts",
      description: "Extract posts.",
      inputSchema: { type: "object", properties: {}, required: [] },
      _ghost_meta: {
        domain: "www.reddit.com",
        url_pattern: "www.reddit.com/r/{slug}/",
        type: "extract",
        version: 1,
        generated_at: "2026-02-23T00:00:00.000Z",
        selectors: { posts: validSet },
      },
    });
    expect(tool._ghost_meta.selectors.posts.primary.selector).toBe("shreddit-post");
  });
});

describe("TemplateSchema", () => {
  it("applies defaults for counters", () => {
    const t = TemplateSchema.parse({
      domain: "www.reddit.com",
      url_pattern: "www.reddit.com/r/{slug}/",
      created_at: "2026-02-23T00:00:00.000Z",
      updated_at: "2026-02-23T00:00:00.000Z",
      tools: [],
    });
    expect(t.hit_count).toBe(0);
    expect(t.version).toBe(1);
    expect(t.template_version).toBe("1.0.0");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/shared/src/schema.test.ts`
Expected: FAIL — cannot find `./schema.js`.

- [ ] **Step 3: Write the schemas**

`packages/shared/src/schema.ts`:
```ts
import { z } from "zod";

export const SelectorMethodSchema = z.enum(["by_data", "by_context"]);

export const SelectorSchema = z.object({
  method: SelectorMethodSchema,
  selector: z.string().min(1),
  confidence: z.number().min(0).max(1),
});
export type Selector = z.infer<typeof SelectorSchema>;

export const SelectorSetSchema = z.object({
  primary: SelectorSchema,
  fallbacks: z.array(SelectorSchema).default([]),
});
export type SelectorSet = z.infer<typeof SelectorSetSchema>;

export const ToolTypeSchema = z.enum(["extract", "click", "fill", "navigate"]);

export const GhostMetaSchema = z.object({
  domain: z.string(),
  url_pattern: z.string(),
  type: ToolTypeSchema,
  version: z.number().int().default(1),
  generated_at: z.string(),
  selectors: z.record(z.string(), SelectorSetSchema),
});
export type GhostMeta = z.infer<typeof GhostMetaSchema>;

export const ToolDefSchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  inputSchema: z.record(z.string(), z.unknown()),
  _ghost_meta: GhostMetaSchema,
});
export type ToolDef = z.infer<typeof ToolDefSchema>;

export const TemplateSchema = z.object({
  domain: z.string(),
  url_pattern: z.string(),
  template_version: z.string().default("1.0.0"),
  version: z.number().int().default(1),
  hit_count: z.number().int().default(0),
  created_at: z.string(),
  updated_at: z.string(),
  tools: z.array(ToolDefSchema),
});
export type Template = z.infer<typeof TemplateSchema>;
```

`packages/shared/src/index.ts` (replace contents):
```ts
export const PACKAGE_NAME = "@hypercrawl/shared";
export * from "./schema.js";
export * from "./config.js";
```

> `./config.js` is created in Task 3. To keep this task green on its own, create a stub now:
> create `packages/shared/src/config.ts` with `export {};` and replace it fully in Task 3.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run packages/shared/src/schema.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(shared): zod schemas for selectors, tool defs, and templates"
```

---

### Task 3: `shared` — config & data-dir resolution

**Files:**
- Modify: `packages/shared/src/config.ts`
- Test: `packages/shared/src/config.test.ts`

- [ ] **Step 1: Write the failing test**

`packages/shared/src/config.test.ts`:
```ts
import { describe, it, expect } from "vitest";
import { loadConfig } from "./config.js";

describe("loadConfig", () => {
  it("uses HYPERCRAWL_DATA_DIR when set", () => {
    const cfg = loadConfig({ HYPERCRAWL_DATA_DIR: "/tmp/hc-test" });
    expect(cfg.dataDir).toBe("/tmp/hc-test");
    expect(cfg.dbPath).toBe("/tmp/hc-test/registry.db");
  });
  it("falls back to GHOST_DATA_DIR for legacy compatibility", () => {
    const cfg = loadConfig({ GHOST_DATA_DIR: "/tmp/legacy" });
    expect(cfg.dataDir).toBe("/tmp/legacy");
  });
  it("defaults wsPort to 9867 and reads HYPERCRAWL_WS_PORT", () => {
    expect(loadConfig({}).wsPort).toBe(9867);
    expect(loadConfig({ HYPERCRAWL_WS_PORT: "9999" }).wsPort).toBe(9999);
  });
  it("reports whether an Anthropic key is present without exposing it", () => {
    expect(loadConfig({ ANTHROPIC_API_KEY: "sk-abc" }).hasAnthropicKey).toBe(true);
    expect(loadConfig({}).hasAnthropicKey).toBe(false);
    expect(Object.values(loadConfig({ ANTHROPIC_API_KEY: "sk-abc" }))).not.toContain("sk-abc");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/shared/src/config.test.ts`
Expected: FAIL — `loadConfig` is not exported.

- [ ] **Step 3: Write the config loader**

`packages/shared/src/config.ts` (replace the stub):
```ts
import { homedir } from "node:os";
import { join } from "node:path";

export interface HyperCrawlConfig {
  dataDir: string;
  dbPath: string;
  wsPort: number;
  cookieSyncTtlMs: number;
  hasAnthropicKey: boolean;
  logLevel: string;
}

type Env = Record<string, string | undefined>;

function pick(env: Env, ...keys: string[]): string | undefined {
  for (const k of keys) if (env[k]) return env[k];
  return undefined;
}

export function loadConfig(env: Env = process.env): HyperCrawlConfig {
  const dataDir = pick(env, "HYPERCRAWL_DATA_DIR", "GHOST_DATA_DIR") ?? join(homedir(), ".hypercrawl");
  return {
    dataDir,
    dbPath: join(dataDir, "registry.db"),
    wsPort: Number(pick(env, "HYPERCRAWL_WS_PORT", "GHOST_WS_PORT") ?? 9867),
    cookieSyncTtlMs: Number(pick(env, "HYPERCRAWL_COOKIE_SYNC_TTL", "GHOST_COOKIE_SYNC_TTL") ?? 300000),
    hasAnthropicKey: Boolean(env.ANTHROPIC_API_KEY),
    logLevel: pick(env, "HYPERCRAWL_LOG_LEVEL", "GHOST_LOG_LEVEL") ?? "info",
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run packages/shared/src/config.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(shared): config loader with HYPERCRAWL_* env + GHOST_* fallback"
```

---

### Task 4: `core` — resilient selector resolver

**Files:**
- Create: `packages/core/package.json`
- Create: `packages/core/tsconfig.json`
- Create: `packages/core/src/index.ts`
- Create: `packages/core/src/selector.ts`
- Test: `packages/core/src/selector.test.ts`

- [ ] **Step 1: Write the failing test**

`packages/core/src/selector.test.ts`:
```ts
import { describe, it, expect } from "vitest";
import * as cheerio from "cheerio";
import { rankedSelectors, resolveSelector } from "./selector.js";
import type { SelectorSet } from "@hypercrawl/shared";

const set: SelectorSet = {
  primary: { method: "by_data", selector: "shreddit-post", confidence: 0.9 },
  fallbacks: [
    { method: "by_context", selector: ".post", confidence: 0.7 },
    { method: "by_context", selector: "article", confidence: 0.8 },
  ],
};

describe("rankedSelectors", () => {
  it("puts primary first, then fallbacks by confidence desc", () => {
    expect(rankedSelectors(set).map((s) => s.selector)).toEqual([
      "shreddit-post",
      "article",
      ".post",
    ]);
  });
});

describe("resolveSelector", () => {
  it("matches the primary when present", () => {
    const $ = cheerio.load("<shreddit-post>hi</shreddit-post>");
    const r = resolveSelector($, set);
    expect(r).toMatchObject({ matched: true, selector: "shreddit-post", count: 1 });
  });
  it("falls back to the highest-confidence fallback when primary misses", () => {
    const $ = cheerio.load("<article>a</article><article>b</article>");
    const r = resolveSelector($, set);
    expect(r).toMatchObject({ matched: true, selector: "article", count: 2, confidence: 0.8 });
  });
  it("returns matched:false with the tried list when nothing matches", () => {
    const $ = cheerio.load("<div>nope</div>");
    const r = resolveSelector($, set);
    expect(r.matched).toBe(false);
    if (!r.matched) expect(r.tried).toEqual(["shreddit-post", "article", ".post"]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/core/src/selector.test.ts`
Expected: FAIL — package/module not found.

- [ ] **Step 3: Create the package and resolver**

`packages/core/package.json`:
```json
{
  "name": "@hypercrawl/core",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "exports": { ".": "./src/index.ts" },
  "dependencies": {
    "@hypercrawl/shared": "*",
    "cheerio": "^1.0.0",
    "playwright": "^1.49.0",
    "turndown": "^7.2.0"
  },
  "devDependencies": { "@types/turndown": "^5.0.5" }
}
```

`packages/core/tsconfig.json`:
```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "rootDir": "src", "outDir": "dist" },
  "include": ["src"]
}
```

`packages/core/src/selector.ts`:
```ts
import type { CheerioAPI } from "cheerio";
import type { Selector, SelectorSet } from "@hypercrawl/shared";

export type ResolveResult =
  | { matched: true; selector: string; confidence: number; count: number }
  | { matched: false; tried: string[] };

export function rankedSelectors(set: SelectorSet): Selector[] {
  const fallbacks = [...set.fallbacks].sort((a, b) => b.confidence - a.confidence);
  return [set.primary, ...fallbacks];
}

export function resolveSelector($: CheerioAPI, set: SelectorSet): ResolveResult {
  const ranked = rankedSelectors(set);
  for (const cand of ranked) {
    const count = $(cand.selector).length;
    if (count > 0) {
      return { matched: true, selector: cand.selector, confidence: cand.confidence, count };
    }
  }
  return { matched: false, tried: ranked.map((s) => s.selector) };
}
```

`packages/core/src/index.ts`:
```ts
export * from "./selector.js";
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm install && npx vitest run packages/core/src/selector.test.ts`
Expected: PASS (5 tests). (`npm install` picks up the new workspace + cheerio/turndown/playwright.)

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(core): resilient selector resolver (primary + ranked fallbacks)"
```

---

### Task 5: `core` — HTML to markdown

**Files:**
- Create: `packages/core/src/markdown.ts`
- Modify: `packages/core/src/index.ts`
- Test: `packages/core/src/markdown.test.ts`

- [ ] **Step 1: Write the failing test**

`packages/core/src/markdown.test.ts`:
```ts
import { describe, it, expect } from "vitest";
import { htmlToMarkdown } from "./markdown.js";

describe("htmlToMarkdown", () => {
  it("converts headings and paragraphs to markdown", () => {
    const md = htmlToMarkdown("<main><h1>Title</h1><p>Hello <b>world</b></p></main>");
    expect(md).toContain("# Title");
    expect(md).toContain("Hello **world**");
  });
  it("strips script/style/nav noise", () => {
    const html = "<body><nav>menu</nav><script>alert(1)</script><main><p>keep me</p></main></body>";
    const md = htmlToMarkdown(html);
    expect(md).toContain("keep me");
    expect(md).not.toContain("alert");
    expect(md).not.toContain("menu");
  });
  it("prefers <main> content over the full body", () => {
    const html = "<body><header>site</header><main><p>article body</p></main></body>";
    expect(htmlToMarkdown(html)).toBe("article body");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/core/src/markdown.test.ts`
Expected: FAIL — cannot find `./markdown.js`.

- [ ] **Step 3: Write the converter**

`packages/core/src/markdown.ts`:
```ts
import * as cheerio from "cheerio";
import TurndownService from "turndown";

const NOISE = ["script", "style", "noscript", "iframe", "svg", "nav", "footer", "header", "form", "aside"];

export function htmlToMarkdown(html: string): string {
  const $ = cheerio.load(html);
  for (const sel of NOISE) $(sel).remove();
  const body = $("main").html() ?? $("article").html() ?? $("body").html() ?? $.root().html() ?? "";
  const td = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
  return td.turndown(body).trim();
}
```

`packages/core/src/index.ts` (append):
```ts
export * from "./markdown.js";
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run packages/core/src/markdown.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(core): HTML to LLM-ready markdown (cheerio strip + turndown)"
```

---

### Task 6: `core` — Playwright rendered fetch

**Files:**
- Create: `packages/core/src/browser.ts`
- Modify: `packages/core/src/index.ts`
- Test: `packages/core/src/browser.test.ts`

- [ ] **Step 1: Install the Chromium binary (one-time setup)**

Run: `npx playwright install chromium`
Expected: downloads/links Chromium. (Required for this task's test and for `crawl` to work.)

- [ ] **Step 2: Write the failing test (offline, file:// fixture)**

`packages/core/src/browser.test.ts`:
```ts
import { describe, it, expect, afterAll } from "vitest";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fetchRenderedHtml } from "./browser.js";

const dir = mkdtempSync(join(tmpdir(), "hc-browser-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("fetchRenderedHtml", () => {
  it("returns the rendered HTML of a page (incl. JS-set content)", async () => {
    const file = join(dir, "page.html");
    writeFileSync(
      file,
      `<html><body><div id="x">orig</div><script>document.getElementById('x').textContent='rendered'</script></body></html>`,
    );
    const html = await fetchRenderedHtml(pathToFileURL(file).href);
    expect(html).toContain("rendered");
  }, 30000);
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npx vitest run packages/core/src/browser.test.ts`
Expected: FAIL — cannot find `./browser.js`.

- [ ] **Step 4: Write the browser fetch**

`packages/core/src/browser.ts`:
```ts
import { chromium, type Browser, type LaunchOptions } from "playwright";

export interface FetchOptions {
  waitUntil?: "load" | "domcontentloaded" | "networkidle";
  timeoutMs?: number;
  launch?: LaunchOptions;
}

export async function withBrowser<T>(fn: (b: Browser) => Promise<T>, launch?: LaunchOptions): Promise<T> {
  const browser = await chromium.launch({ headless: true, ...launch });
  try {
    return await fn(browser);
  } finally {
    await browser.close();
  }
}

export async function fetchRenderedHtml(url: string, opts: FetchOptions = {}): Promise<string> {
  return withBrowser(async (browser) => {
    const page = await browser.newPage();
    await page.goto(url, {
      waitUntil: opts.waitUntil ?? "domcontentloaded",
      timeout: opts.timeoutMs ?? 30000,
    });
    return page.content();
  }, opts.launch);
}
```

`packages/core/src/index.ts` (append):
```ts
export * from "./browser.js";
```

- [ ] **Step 5: Run test to verify it passes**

Run: `npx vitest run packages/core/src/browser.test.ts`
Expected: PASS (1 test).

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "feat(core): headless Playwright rendered-HTML fetch"
```

---

### Task 7: `core` — run an extract tool against rendered HTML

**Files:**
- Create: `packages/core/src/extract.ts`
- Modify: `packages/core/src/index.ts`
- Test: `packages/core/src/extract.test.ts`

This ties the selector resolver to a tool def: given a tool's `_ghost_meta.selectors`, resolve each field against the HTML and return the matched text. Pure over an HTML string (no browser) so it is fully testable.

- [ ] **Step 1: Write the failing test**

`packages/core/src/extract.test.ts`:
```ts
import { describe, it, expect } from "vitest";
import { runExtractTool } from "./extract.js";
import type { ToolDef } from "@hypercrawl/shared";

const tool: ToolDef = {
  name: "reddit_extract_posts",
  description: "Extract posts.",
  inputSchema: { type: "object", properties: {}, required: [] },
  _ghost_meta: {
    domain: "www.reddit.com",
    url_pattern: "www.reddit.com/r/{slug}/",
    type: "extract",
    version: 1,
    generated_at: "2026-02-23T00:00:00.000Z",
    selectors: {
      title: {
        primary: { method: "by_context", selector: "h3.title", confidence: 0.9 },
        fallbacks: [{ method: "by_context", selector: "h3", confidence: 0.7 }],
      },
      author: {
        primary: { method: "by_data", selector: "[data-author]", confidence: 0.9 },
        fallbacks: [],
      },
    },
  },
};

const html = `<div><h3 class="title">First Post</h3><h3 class="title">Second</h3>
  <span data-author>alice</span></div>`;

describe("runExtractTool", () => {
  it("extracts matched fields with all values per selector", () => {
    const result = runExtractTool(tool, html);
    expect(result.fields.title).toEqual(["First Post", "Second"]);
    expect(result.fields.author).toEqual(["alice"]);
    expect(result.misses).toEqual([]);
  });
  it("reports misses for fields whose selectors all fail", () => {
    const result = runExtractTool(tool, "<div>empty</div>");
    expect(result.fields).toEqual({});
    expect(result.misses.sort()).toEqual(["author", "title"]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/core/src/extract.test.ts`
Expected: FAIL — cannot find `./extract.js`.

- [ ] **Step 3: Write the extractor**

`packages/core/src/extract.ts`:
```ts
import * as cheerio from "cheerio";
import type { ToolDef } from "@hypercrawl/shared";
import { resolveSelector } from "./selector.js";

export interface ExtractResult {
  fields: Record<string, string[]>;
  misses: string[];
}

export function runExtractTool(tool: ToolDef, html: string): ExtractResult {
  const $ = cheerio.load(html);
  const fields: Record<string, string[]> = {};
  const misses: string[] = [];

  for (const [field, set] of Object.entries(tool._ghost_meta.selectors)) {
    const resolved = resolveSelector($, set);
    if (!resolved.matched) {
      misses.push(field);
      continue;
    }
    const values = $(resolved.selector)
      .map((_, el) => $(el).text().trim())
      .get()
      .filter((t) => t.length > 0);
    fields[field] = values;
  }
  return { fields, misses };
}
```

`packages/core/src/index.ts` (append):
```ts
export * from "./extract.js";
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run packages/core/src/extract.test.ts`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(core): runExtractTool resolves tool selectors to field values"
```

---

### Task 8: `registry` — SQLite schema & migration

**Files:**
- Create: `packages/registry/package.json`
- Create: `packages/registry/tsconfig.json`
- Create: `packages/registry/src/index.ts`
- Create: `packages/registry/src/db.ts`
- Test: `packages/registry/src/db.test.ts`

- [ ] **Step 1: Write the failing test**

`packages/registry/src/db.test.ts`:
```ts
import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db.js";

const dir = mkdtempSync(join(tmpdir(), "hc-db-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("openDb", () => {
  it("creates the entries table with the legacy-compatible columns", () => {
    const db = openDb(join(dir, "registry.db"));
    const cols = db.prepare("PRAGMA table_info(entries)").all() as { name: string }[];
    const names = cols.map((c) => c.name).sort();
    expect(names).toEqual(
      ["created_at", "data", "domain", "hit_count", "updated_at", "url_pattern", "version"].sort(),
    );
    db.close();
  });
  it("creates request_log and content_hash_map tables", () => {
    const db = openDb(join(dir, "registry2.db"));
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all() as { name: string }[];
    const names = tables.map((t) => t.name);
    expect(names).toContain("request_log");
    expect(names).toContain("content_hash_map");
    db.close();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/registry/src/db.test.ts`
Expected: FAIL — package/module not found.

- [ ] **Step 3: Create the package and DB layer**

`packages/registry/package.json`:
```json
{
  "name": "@hypercrawl/registry",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "exports": { ".": "./src/index.ts" },
  "dependencies": {
    "@hypercrawl/shared": "*",
    "better-sqlite3": "^11.7.0"
  },
  "devDependencies": { "@types/better-sqlite3": "^7.6.12" }
}
```

`packages/registry/tsconfig.json`:
```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "rootDir": "src", "outDir": "dist" },
  "include": ["src"]
}
```

`packages/registry/src/db.ts`:
```ts
import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type DB = Database.Database;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS entries (
  domain       TEXT NOT NULL,
  url_pattern  TEXT NOT NULL,
  data         TEXT NOT NULL,
  hit_count    INTEGER DEFAULT 0,
  version      INTEGER DEFAULT 1,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (domain, url_pattern)
);
CREATE INDEX IF NOT EXISTS idx_domain ON entries(domain);
CREATE INDEX IF NOT EXISTS idx_hit_count ON entries(hit_count DESC);
CREATE INDEX IF NOT EXISTS idx_updated_at ON entries(updated_at DESC);

CREATE TABLE IF NOT EXISTS content_hash_map (
  domain      TEXT NOT NULL,
  url_pattern TEXT NOT NULL,
  hash        TEXT NOT NULL,
  seen_at     TEXT NOT NULL,
  PRIMARY KEY (domain, url_pattern)
);
CREATE INDEX IF NOT EXISTS idx_ch_domain ON content_hash_map(domain);

CREATE TABLE IF NOT EXISTS request_log (
  timestamp TEXT NOT NULL,
  domain    TEXT NOT NULL,
  status    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_request_log_timestamp ON request_log(timestamp);
CREATE INDEX IF NOT EXISTS idx_request_log_domain ON request_log(domain);
`;

export function openDb(path: string): DB {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.exec(SCHEMA);
  return db;
}
```

`packages/registry/src/index.ts`:
```ts
export * from "./db.js";
export * from "./store.js";
```

> `./store.js` is created in Task 9. Create a stub now to keep this task green:
> `packages/registry/src/store.ts` containing `export {};`. Replace it fully in Task 9.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm install && npx vitest run packages/registry/src/db.test.ts`
Expected: PASS (2 tests). (`npm install` builds the better-sqlite3 native module.)

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(registry): SQLite schema (entries/content_hash_map/request_log)"
```

---

### Task 9: `registry` — Registry store (CRUD + legacy import)

**Files:**
- Modify: `packages/registry/src/store.ts`
- Test: `packages/registry/src/store.test.ts`

- [ ] **Step 1: Write the failing test**

`packages/registry/src/store.test.ts`:
```ts
import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { openDb } from "./db.js";
import { Registry } from "./store.js";
import type { Template } from "@hypercrawl/shared";

const dir = mkdtempSync(join(tmpdir(), "hc-store-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function tmpl(domain: string): Template {
  return {
    domain,
    url_pattern: `${domain}/{slug}`,
    template_version: "1.0.0",
    version: 1,
    hit_count: 0,
    created_at: "2026-02-23T00:00:00.000Z",
    updated_at: "2026-02-23T00:00:00.000Z",
    tools: [],
  };
}

describe("Registry", () => {
  it("upserts and gets a template (round-trips through JSON)", () => {
    const reg = new Registry(openDb(join(dir, "a.db")));
    reg.upsert(tmpl("www.reddit.com"));
    const got = reg.get("www.reddit.com", "www.reddit.com/{slug}");
    expect(got?.domain).toBe("www.reddit.com");
  });
  it("findByDomain returns all url_patterns for a domain", () => {
    const reg = new Registry(openDb(join(dir, "b.db")));
    reg.upsert(tmpl("x.com"));
    const second = { ...tmpl("x.com"), url_pattern: "x.com/u/{id}" };
    reg.upsert(second);
    expect(reg.findByDomain("x.com")).toHaveLength(2);
  });
  it("bumpHit increments hit_count", () => {
    const reg = new Registry(openDb(join(dir, "c.db")));
    reg.upsert(tmpl("a.com"));
    reg.bumpHit("a.com", "a.com/{slug}");
    expect(reg.get("a.com", "a.com/{slug}")?.hit_count).toBe(1);
  });
  it("importLegacy copies rows from an old-shape registry.db", () => {
    // Build a legacy DB with the old entries shape and one row.
    const legacyPath = join(dir, "legacy.db");
    const legacy = new Database(legacyPath);
    legacy.exec(`CREATE TABLE entries (domain TEXT NOT NULL, url_pattern TEXT NOT NULL,
      data TEXT NOT NULL, hit_count INTEGER DEFAULT 0, version INTEGER DEFAULT 1,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (domain, url_pattern));`);
    legacy.prepare(`INSERT INTO entries VALUES (?,?,?,?,?,?,?)`).run(
      "old.com", "old.com/{slug}", JSON.stringify(tmpl("old.com")), 5, 1,
      "2026-02-23T00:00:00.000Z", "2026-02-23T00:00:00.000Z",
    );
    legacy.close();

    const reg = new Registry(openDb(join(dir, "d.db")));
    const n = reg.importLegacy(legacyPath);
    expect(n).toBe(1);
    expect(reg.get("old.com", "old.com/{slug}")?.hit_count).toBe(5);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/registry/src/store.test.ts`
Expected: FAIL — `Registry` is not exported.

- [ ] **Step 3: Write the store**

`packages/registry/src/store.ts` (replace the stub):
```ts
import Database from "better-sqlite3";
import { TemplateSchema, type Template } from "@hypercrawl/shared";
import type { DB } from "./db.js";

interface Row {
  domain: string;
  url_pattern: string;
  data: string;
  hit_count: number;
  version: number;
  created_at: string;
  updated_at: string;
}

function rowToTemplate(row: Row): Template {
  const parsed = TemplateSchema.parse(JSON.parse(row.data));
  return { ...parsed, hit_count: row.hit_count, version: row.version, updated_at: row.updated_at };
}

export class Registry {
  constructor(private db: DB) {}

  upsert(t: Template): void {
    this.db
      .prepare(
        `INSERT INTO entries (domain, url_pattern, data, hit_count, version, created_at, updated_at)
         VALUES (@domain, @url_pattern, @data, @hit_count, @version, @created_at, @updated_at)
         ON CONFLICT(domain, url_pattern) DO UPDATE SET
           data = excluded.data, version = excluded.version, updated_at = excluded.updated_at`,
      )
      .run({
        domain: t.domain,
        url_pattern: t.url_pattern,
        data: JSON.stringify(t),
        hit_count: t.hit_count,
        version: t.version,
        created_at: t.created_at,
        updated_at: t.updated_at,
      });
  }

  get(domain: string, urlPattern: string): Template | null {
    const row = this.db
      .prepare(`SELECT * FROM entries WHERE domain = ? AND url_pattern = ?`)
      .get(domain, urlPattern) as Row | undefined;
    return row ? rowToTemplate(row) : null;
  }

  findByDomain(domain: string): Template[] {
    const rows = this.db.prepare(`SELECT * FROM entries WHERE domain = ?`).all(domain) as Row[];
    return rows.map(rowToTemplate);
  }

  listAll(): Template[] {
    const rows = this.db.prepare(`SELECT * FROM entries ORDER BY hit_count DESC`).all() as Row[];
    return rows.map(rowToTemplate);
  }

  bumpHit(domain: string, urlPattern: string): void {
    this.db
      .prepare(`UPDATE entries SET hit_count = hit_count + 1 WHERE domain = ? AND url_pattern = ?`)
      .run(domain, urlPattern);
  }

  recordRequest(domain: string, status: string): void {
    this.db
      .prepare(`INSERT INTO request_log (timestamp, domain, status) VALUES (?, ?, ?)`)
      .run(new Date().toISOString(), domain, status);
  }

  importLegacy(srcPath: string): number {
    const src = new Database(srcPath, { readonly: true });
    try {
      const rows = src.prepare(`SELECT * FROM entries`).all() as Row[];
      const tx = this.db.transaction((items: Row[]) => {
        for (const row of items) {
          this.db
            .prepare(
              `INSERT INTO entries (domain, url_pattern, data, hit_count, version, created_at, updated_at)
               VALUES (?,?,?,?,?,?,?)
               ON CONFLICT(domain, url_pattern) DO UPDATE SET
                 data = excluded.data, hit_count = excluded.hit_count,
                 version = excluded.version, updated_at = excluded.updated_at`,
            )
            .run(row.domain, row.url_pattern, row.data, row.hit_count, row.version, row.created_at, row.updated_at);
        }
      });
      tx(rows);
      return rows.length;
    } finally {
      src.close();
    }
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run packages/registry/src/store.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(registry): Registry store with CRUD and legacy importLegacy"
```

---

### Task 10: `mcp-server` — dependency-injected server factory

**Files:**
- Create: `packages/mcp-server/package.json`
- Create: `packages/mcp-server/tsconfig.json`
- Create: `packages/mcp-server/src/index.ts`
- Test: `packages/mcp-server/src/server.test.ts`

The server factory takes its dependencies as arguments (a `fetchHtml` function, a `Registry`, and a version string) so tests can inject a fake fetcher and an in-memory registry, and so the CLI can wire real ones.

- [ ] **Step 1: Write the failing test**

`packages/mcp-server/src/server.test.ts`:
```ts
import { describe, it, expect } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { openDb, Registry } from "@hypercrawl/registry";
import { createServer } from "./index.js";

async function connectedClient(deps: Parameters<typeof createServer>[0]) {
  const server = createServer(deps);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

describe("createServer", () => {
  it("exposes hypercrawl_status reporting the version", async () => {
    const reg = new Registry(openDb(":memory:"));
    const client = await connectedClient({ fetchHtml: async () => "<html></html>", registry: reg, version: "9.9.9" });
    const res = await client.callTool({ name: "hypercrawl_status", arguments: {} });
    const text = (res.content as { type: string; text: string }[])[0].text;
    expect(text).toContain("9.9.9");
  });

  it("hypercrawl_crawl returns markdown for the fetched page", async () => {
    const reg = new Registry(openDb(":memory:"));
    const client = await connectedClient({
      fetchHtml: async () => "<main><h1>Doc</h1><p>body</p></main>",
      registry: reg,
      version: "1.0.0",
    });
    const res = await client.callTool({ name: "hypercrawl_crawl", arguments: { url: "https://x.test" } });
    const text = (res.content as { type: string; text: string }[])[0].text;
    expect(text).toContain("# Doc");
  });

  it("lists registered tools including hypercrawl_tools", async () => {
    const reg = new Registry(openDb(":memory:"));
    const client = await connectedClient({ fetchHtml: async () => "", registry: reg, version: "1.0.0" });
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["hypercrawl_status", "hypercrawl_crawl", "hypercrawl_tools"]));
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/mcp-server/src/server.test.ts`
Expected: FAIL — package/module not found.

- [ ] **Step 3: Create the package and server factory**

`packages/mcp-server/package.json`:
```json
{
  "name": "@hypercrawl/mcp-server",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "exports": { ".": "./src/index.ts" },
  "dependencies": {
    "@hypercrawl/core": "*",
    "@hypercrawl/registry": "*",
    "@hypercrawl/shared": "*",
    "@modelcontextprotocol/sdk": "^1.12.1",
    "zod": "^3.24.0"
  }
}
```

`packages/mcp-server/tsconfig.json`:
```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "rootDir": "src", "outDir": "dist" },
  "include": ["src"]
}
```

`packages/mcp-server/src/index.ts`:
```ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { htmlToMarkdown, runExtractTool } from "@hypercrawl/core";
import type { Registry } from "@hypercrawl/registry";

export interface ServerDeps {
  fetchHtml: (url: string) => Promise<string>;
  registry: Registry;
  version: string;
}

export function createServer(deps: ServerDeps): McpServer {
  const server = new McpServer({ name: "hypercrawl", version: deps.version });

  server.registerTool(
    "hypercrawl_status",
    { description: "Report HyperCrawl version and registry tool count.", inputSchema: {} },
    async () => {
      const count = deps.registry.listAll().length;
      return { content: [{ type: "text", text: `HyperCrawl ${deps.version} — ${count} site templates in registry.` }] };
    },
  );

  server.registerTool(
    "hypercrawl_crawl",
    {
      description: "Fetch a URL (rendered) and return LLM-ready markdown.",
      inputSchema: { url: z.string().url(), format: z.enum(["markdown", "html"]).optional() },
    },
    async ({ url, format }) => {
      const html = await deps.fetchHtml(url);
      const out = format === "html" ? html : htmlToMarkdown(html);
      deps.registry.recordRequest(new URL(url).hostname, "ok");
      return { content: [{ type: "text", text: out }] };
    },
  );

  server.registerTool(
    "hypercrawl_tools",
    {
      description: "List generated site tools in the registry, optionally filtered by domain.",
      inputSchema: { domain: z.string().optional() },
    },
    async ({ domain }) => {
      const templates = domain ? deps.registry.findByDomain(domain) : deps.registry.listAll();
      const lines = templates.flatMap((t) => t.tools.map((tool) => `${t.domain}  ${tool.name} — ${tool.description}`));
      return { content: [{ type: "text", text: lines.length ? lines.join("\n") : "No tools in registry." }] };
    },
  );

  server.registerTool(
    "hypercrawl_extract",
    {
      description: "Run a generated extract tool against a URL and return matched fields.",
      inputSchema: { url: z.string().url(), domain: z.string(), tool: z.string() },
    },
    async ({ url, domain, tool }) => {
      const templates = deps.registry.findByDomain(domain);
      const def = templates.flatMap((t) => t.tools).find((t) => t.name === tool);
      if (!def) {
        return { isError: true, content: [{ type: "text", text: `Tool ${tool} not found for ${domain}.` }] };
      }
      const html = await deps.fetchHtml(url);
      const result = runExtractTool(def, html);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  return server;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm install && npx vitest run packages/mcp-server/src/server.test.ts`
Expected: PASS (3 tests).

> If `registerTool`'s signature differs in the installed SDK version, check `node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.d.ts` for the exact `inputSchema` shape (it expects a zod raw shape object) and adjust. Do not change tool names or behavior.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(mcp-server): DI server factory with status/crawl/tools/extract"
```

---

### Task 11: `cli` — commands (doctor, crawl, tools, extract) + serve

**Files:**
- Create: `packages/cli/package.json`
- Create: `packages/cli/tsconfig.json`
- Create: `packages/cli/src/commands.ts`
- Create: `packages/cli/src/index.ts`
- Test: `packages/cli/src/commands.test.ts`

Commands are written as functions that return strings (testable); `index.ts` parses argv and prints. `serve` starts the stdio MCP server and is exercised manually (Step 6), not unit-tested.

- [ ] **Step 1: Write the failing test**

`packages/cli/src/commands.test.ts`:
```ts
import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { doctor, toolsCmd } from "./commands.js";

const dir = mkdtempSync(join(tmpdir(), "hc-cli-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("doctor", () => {
  it("reports node + data dir + anthropic key status", async () => {
    const out = await doctor({ HYPERCRAWL_DATA_DIR: join(dir, "d1"), ANTHROPIC_API_KEY: "sk-x" });
    expect(out).toContain("Node");
    expect(out).toContain(join(dir, "d1"));
    expect(out).toContain("Anthropic key: present");
  });
  it("flags a missing anthropic key", async () => {
    const out = await doctor({ HYPERCRAWL_DATA_DIR: join(dir, "d2") });
    expect(out).toContain("Anthropic key: MISSING");
  });
});

describe("toolsCmd", () => {
  it("reports an empty registry on a fresh data dir", () => {
    const out = toolsCmd({ HYPERCRAWL_DATA_DIR: join(dir, "d3") }, undefined);
    expect(out).toContain("No tools");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/cli/src/commands.test.ts`
Expected: FAIL — package/module not found.

- [ ] **Step 3: Create the package and commands**

`packages/cli/package.json`:
```json
{
  "name": "@hypercrawl/cli",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "bin": { "hypercrawl": "./src/index.ts" },
  "exports": { ".": "./src/index.ts" },
  "dependencies": {
    "@hypercrawl/core": "*",
    "@hypercrawl/mcp-server": "*",
    "@hypercrawl/registry": "*",
    "@hypercrawl/shared": "*",
    "@modelcontextprotocol/sdk": "^1.12.1"
  }
}
```

`packages/cli/tsconfig.json`:
```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "rootDir": "src", "outDir": "dist" },
  "include": ["src"]
}
```

`packages/cli/src/commands.ts`:
```ts
import { existsSync } from "node:fs";
import { fetchRenderedHtml, htmlToMarkdown } from "@hypercrawl/core";
import { openDb, Registry } from "@hypercrawl/registry";
import { loadConfig } from "@hypercrawl/shared";

type Env = Record<string, string | undefined>;

export async function doctor(env: Env = process.env): Promise<string> {
  const cfg = loadConfig(env);
  const lines: string[] = [];
  lines.push(`Node: ${process.version}`);
  lines.push(`Data dir: ${cfg.dataDir}`);
  lines.push(`Registry DB: ${cfg.dbPath} (${existsSync(cfg.dbPath) ? "exists" : "will be created"})`);
  lines.push(`Anthropic key: ${cfg.hasAnthropicKey ? "present" : "MISSING"}`);
  lines.push(`WS bridge port: ${cfg.wsPort}`);
  return lines.join("\n");
}

export async function crawlCmd(env: Env, url: string, format: "markdown" | "html"): Promise<string> {
  const html = await fetchRenderedHtml(url);
  return format === "html" ? html : htmlToMarkdown(html);
}

export function toolsCmd(env: Env, domain: string | undefined): string {
  const cfg = loadConfig(env);
  const reg = new Registry(openDb(cfg.dbPath));
  const templates = domain ? reg.findByDomain(domain) : reg.listAll();
  const lines = templates.flatMap((t) => t.tools.map((tool) => `${t.domain}\t${tool.name}\t${tool.description}`));
  return lines.length ? lines.join("\n") : "No tools in registry. Run `hypercrawl generate <url>` (Phase 2) or `import`.";
}

export function importCmd(env: Env, srcPath: string): string {
  const cfg = loadConfig(env);
  const reg = new Registry(openDb(cfg.dbPath));
  const n = reg.importLegacy(srcPath);
  return `Imported ${n} templates from ${srcPath} into ${cfg.dbPath}.`;
}
```

`packages/cli/src/index.ts`:
```ts
#!/usr/bin/env tsx
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { fetchRenderedHtml } from "@hypercrawl/core";
import { openDb, Registry } from "@hypercrawl/registry";
import { loadConfig } from "@hypercrawl/shared";
import { createServer } from "@hypercrawl/mcp-server";
import { crawlCmd, doctor, importCmd, toolsCmd } from "./commands.js";

const VERSION = "0.1.0";

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      format: { type: "string", default: "markdown" },
      domain: { type: "string" },
    },
  });
  const [cmd, arg] = positionals;

  switch (cmd) {
    case "doctor":
      console.log(await doctor());
      return;
    case "crawl":
      if (!arg) throw new Error("usage: hypercrawl crawl <url> [--format markdown|html]");
      console.log(await crawlCmd(process.env, arg, values.format === "html" ? "html" : "markdown"));
      return;
    case "tools":
      console.log(toolsCmd(process.env, values.domain ?? arg));
      return;
    case "import":
      if (!arg) throw new Error("usage: hypercrawl import <path-to-registry.db>");
      console.log(importCmd(process.env, arg));
      return;
    case "serve": {
      const cfg = loadConfig();
      const registry = new Registry(openDb(cfg.dbPath));
      const server = createServer({ fetchHtml: (u) => fetchRenderedHtml(u), registry, version: VERSION });
      await server.connect(new StdioServerTransport());
      return; // stays alive on stdio
    }
    default:
      console.log(
        [
          "hypercrawl <command>",
          "  doctor                      env/health check",
          "  crawl <url> [--format ..]   fetch + markdown (or html)",
          "  tools [--domain d]          list registry tools",
          "  import <registry.db>        import a legacy registry",
          "  serve                       run the MCP server over stdio",
        ].join("\n"),
      );
  }
}

main().catch((err) => {
  console.error(String(err instanceof Error ? err.message : err));
  process.exitCode = 1;
});
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm install && npx vitest run packages/cli/src/commands.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Verify the CLI end to end (manual)**

Run: `npx tsx packages/cli/src/index.ts doctor`
Expected: prints Node version, data dir, registry path, Anthropic key status, WS port.

Run: `npx tsx packages/cli/src/index.ts crawl https://example.com`
Expected: prints markdown containing "Example Domain". (Requires `npx playwright install chromium` from Task 6.)

- [ ] **Step 6: Verify `serve` over stdio (manual MCP smoke)**

Run:
```bash
printf '%s\n' \
 '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}' \
 '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
 '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
 | npx tsx packages/cli/src/index.ts serve
```
Expected: JSON responses; the `tools/list` result lists `hypercrawl_status`, `hypercrawl_crawl`, `hypercrawl_tools`, `hypercrawl_extract`.

- [ ] **Step 7: Commit**

```bash
git add -A
git commit -m "feat(cli): hypercrawl CLI (doctor/crawl/tools/import/serve)"
```

---

### Task 12: Full test sweep, docs, and Phase 1 wrap

**Files:**
- Modify: `README.md`
- Create: `docs/USAGE.md`
- Create: `.env.example`

- [ ] **Step 1: Run the entire test suite**

Run: `npx vitest run`
Expected: all suites pass (shared, core, registry, mcp-server, cli).

- [ ] **Step 2: Typecheck the workspace**

Run: `npx tsc -b packages/shared packages/core packages/registry packages/mcp-server packages/cli`
Expected: no type errors. (Fix any surfaced type issues before continuing.)

- [ ] **Step 3: Write `.env.example`**

`.env.example`:
```bash
# HyperCrawl configuration (all optional; sensible defaults applied)
HYPERCRAWL_DATA_DIR=
HYPERCRAWL_WS_PORT=9867
HYPERCRAWL_COOKIE_SYNC_TTL=300000
HYPERCRAWL_LOG_LEVEL=info
# Required for Phase 2 tool generation:
ANTHROPIC_API_KEY=
```

- [ ] **Step 4: Write `docs/USAGE.md`**

`docs/USAGE.md`:
```markdown
# HyperCrawl Usage (Phase 1)

## Setup
    npm install
    npx playwright install chromium

## CLI
    npx tsx packages/cli/src/index.ts doctor
    npx tsx packages/cli/src/index.ts crawl https://example.com
    npx tsx packages/cli/src/index.ts crawl https://example.com --format html
    npx tsx packages/cli/src/index.ts tools
    npx tsx packages/cli/src/index.ts import ~/.hypercrawl/registry.db
    npx tsx packages/cli/src/index.ts serve   # MCP server over stdio

## Register with Claude Code (local)
Add to your MCP config:
    { "command": "npx", "args": ["tsx", "<repo>/packages/cli/src/index.ts", "serve"] }

Tools exposed: hypercrawl_status, hypercrawl_crawl, hypercrawl_tools, hypercrawl_extract.

Phase 2 (tool generation + structured extraction), Phase 3 (extension + on-demand cookies),
and Phase 4 (neb-server runtime) are tracked in separate plans.
```

- [ ] **Step 5: Update `README.md` status line**

In `README.md`, replace the `Status:` line with:
```markdown
Status: Phase 1 (foundation) complete — general web to markdown via CLI + stdio MCP, SQLite registry with legacy import. See `docs/USAGE.md`. Phases 2-4 in `docs/superpowers/plans/`.
```

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "docs: Phase 1 usage, .env.example, README status"
```

---

## Self-Review

**Spec coverage (Phase 1 scope only):**
- Section 4 packages: `shared` (Tasks 2-3), `core` (Tasks 4-7), `registry` (Tasks 8-9), `mcp-server` (Task 10), `cli` (Task 11). OK (`bridge`/`extension`/`server`/`toolgen` are explicitly Phases 2-4.)
- Section 3.1 general web to markdown: Tasks 5, 6, 10 (`hypercrawl_crawl`), 11 (`crawl`). OK
- Section 4.2 registry schema-compat + `_ghost_meta` retained: Tasks 2, 8, 9. OK
- Legacy `registry.db` import: Task 9 + `import` command (Task 11). OK
- Section 6 errors (no silent empty): `hypercrawl_extract` returns `isError` when a tool is missing (Task 10); `runExtractTool` reports `misses` (Task 7). Full typed `auth_required`/`bridge_unavailable` errors are Phase 3 (cookies) — out of Phase 1 scope.
- Section 7 testing: every task is TDD with fixtures; browser test is offline via `file://`; no live LLM/network in CI. OK
- Section 8 Phase 1 deliverable "general web to markdown works end to end": Task 11 Steps 5-6. OK

**Placeholder scan:** No "TBD/TODO/handle errors appropriately" left. Stubs (`config.ts`, `store.ts`) are explicitly created and then fully replaced in a named later task in the same plan. OK

**Type consistency:** `ServerDeps { fetchHtml, registry, version }` is used identically in Task 10 and wired in Task 11. `Registry` methods (`upsert/get/findByDomain/listAll/bumpHit/recordRequest/importLegacy`) defined in Task 9 are the exact ones called in Tasks 10-11. `runExtractTool` / `htmlToMarkdown` / `fetchRenderedHtml` / `resolveSelector` signatures match across core tasks and consumers. Schema names (`TemplateSchema`/`Template`, `SelectorSetSchema`/`SelectorSet`, `ToolDefSchema`/`ToolDef`) follow the `XxxSchema`+`Xxx` convention consistently. OK

**Note for executor:** dependency versions are pinned to recent majors; if `npm install` resolves a different minor, prefer the lockfile and only adjust if an API in this plan breaks (notably the MCP SDK `registerTool` shape — see Task 10 note).
