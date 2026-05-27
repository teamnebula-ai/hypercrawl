# HyperCrawl Phase 2 (Tool Generation + Structured Extraction) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Generate reusable per-site tool definitions with Claude (resilient selectors) and run structured extraction against them — from both the MCP server and the CLI.

**Architecture:** New `@hypercrawl/toolgen` package: a DOM digest is sent to an injectable `LlmClient`; the response is parsed/validated into a `Template` (Phase 1 schema). `core` gains `reduceDom`. `mcp-server` gains a `hypercrawl_generate` tool (DI: a `generate` fn). `cli` gains `generate` and `extract` commands, wiring a real Anthropic client. All LLM calls are dependency-injected so CI uses a fake (no live API, no network).

**Tech Stack:** existing + `@anthropic-ai/sdk`.

**Conventions:** branch `feat/be-hypercrawl-phase2` (NOT main; no `--no-verify`); commit per task ending with `Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>`; `npm run typecheck` + `npx vitest run` stay green; `.js` import specifiers; `XxxSchema`+`Xxx`.

---

### Task 1: `core` — reduceDom (LLM-friendly DOM digest)

**Files:** Create `packages/core/src/reduce-dom.ts`; modify `packages/core/src/index.ts`; Test `packages/core/src/reduce-dom.test.ts`.

`reduceDom(html, maxChars=12000)` strips noise (reuse the markdown NOISE list), then walks the body emitting one compact line per element that carries a tag + identifying attributes (id, class, data-*, role, aria-label, slot) + a short text snippet, capping total output at `maxChars`. This gives Claude the structure needed to author selectors without the full HTML.

- [ ] **Step 1 — failing test** `packages/core/src/reduce-dom.test.ts`:
```ts
import { describe, it, expect } from "vitest";
import { reduceDom } from "./reduce-dom.js";

describe("reduceDom", () => {
  it("emits tag + id/class/data attributes for structural elements", () => {
    const out = reduceDom(`<main><h3 class="title" data-testid="t">Hello</h3><a href="/x">link</a></main>`);
    expect(out).toContain("h3");
    expect(out).toContain("title");
    expect(out).toContain("data-testid");
    expect(out).toContain("Hello");
  });
  it("drops script/style noise", () => {
    const out = reduceDom(`<body><script>evil()</script><p>keep</p></body>`);
    expect(out).toContain("keep");
    expect(out).not.toContain("evil");
  });
  it("caps output length at maxChars", () => {
    const big = "<div>" + "<p class='r'>row</p>".repeat(5000) + "</div>";
    expect(reduceDom(big, 1000).length).toBeLessThanOrEqual(1000);
  });
});
```
- [ ] **Step 2** run it, expect FAIL.
- [ ] **Step 3 — implement** `packages/core/src/reduce-dom.ts`:
```ts
import * as cheerio from "cheerio";

const NOISE = ["script", "style", "noscript", "iframe", "svg"];
const KEEP_ATTRS = ["id", "class", "role", "aria-label", "slot", "name", "type", "href"];

export function reduceDom(html: string, maxChars = 12000): string {
  const $ = cheerio.load(html);
  for (const sel of NOISE) $(sel).remove();
  const lines: string[] = [];
  let used = 0;
  $("body *").each((_, el) => {
    if (used >= maxChars) return false;
    const tag = (el as { tagName?: string }).tagName;
    if (!tag) return;
    const $el = $(el);
    const attrs: string[] = [];
    const raw = ($el.attr() ?? {}) as Record<string, string>;
    for (const a of KEEP_ATTRS) if (raw[a]) attrs.push(`${a}="${raw[a].slice(0, 80)}"`);
    for (const k of Object.keys(raw)) if (k.startsWith("data-")) attrs.push(`${k}="${raw[k].slice(0, 80)}"`);
    const text = $el.clone().children().remove().end().text().trim().replace(/\s+/g, " ").slice(0, 80);
    const line = `<${tag}${attrs.length ? " " + attrs.join(" ") : ""}>${text}`;
    if (used + line.length + 1 > maxChars) return false;
    lines.push(line);
    used += line.length + 1;
    return;
  });
  return lines.join("\n");
}
```
Append to `packages/core/src/index.ts`: `export * from "./reduce-dom.js";`
- [ ] **Step 4** run test (PASS 3), `npm run typecheck` green, full `npx vitest run` green.
- [ ] **Step 5 — commit** `feat(core): reduceDom DOM digest for LLM tool generation`.

---

### Task 2: `@hypercrawl/toolgen` — generateTemplate (DI LLM)

**Files:** Create `packages/toolgen/package.json`, `tsconfig.json`, `src/index.ts`, `src/generate.ts`, `src/prompt.ts`; Test `src/generate.test.ts`.

Define `LlmClient { complete(prompt: string): Promise<string> }`. `generateTemplate(input, llm)` where `input = { url, html, now? }`: derive domain + url_pattern from the URL, build the prompt (embeds `reduceDom(html)`), call `llm.complete`, strip ``` fences, `JSON.parse`, then validate/coerce into a `Template` via `TemplateSchema` (stamping domain/url_pattern/created_at/updated_at). Throws a clear error if the LLM output isn't valid JSON or fails schema (no silent empty).

- [ ] **Step 1 — failing test** `packages/toolgen/src/generate.test.ts`:
```ts
import { describe, it, expect } from "vitest";
import { generateTemplate, type LlmClient } from "./index.js";

const cannedTools = JSON.stringify({
  tools: [{
    name: "reddit_extract_posts",
    description: "Extract posts.",
    inputSchema: { type: "object", properties: {}, required: [] },
    _ghost_meta: {
      domain: "www.reddit.com", url_pattern: "www.reddit.com/r/{slug}/",
      type: "extract", version: 1, generated_at: "2026-02-23T00:00:00.000Z",
      selectors: { title: { primary: { method: "by_context", selector: "h3", confidence: 0.9 }, fallbacks: [] } },
    },
  }],
});

const fakeLlm = (out: string): LlmClient => ({ complete: async () => out });

describe("generateTemplate", () => {
  it("parses LLM JSON into a valid Template stamped with domain + timestamps", async () => {
    const t = await generateTemplate(
      { url: "https://www.reddit.com/r/news/", html: "<main><h3>Post</h3></main>", now: "2026-05-27T00:00:00.000Z" },
      fakeLlm(cannedTools),
    );
    expect(t.domain).toBe("www.reddit.com");
    expect(t.tools[0]!.name).toBe("reddit_extract_posts");
    expect(t.created_at).toBe("2026-05-27T00:00:00.000Z");
  });
  it("tolerates a fenced ```json code block", async () => {
    const t = await generateTemplate(
      { url: "https://x.com/", html: "<main>x</main>" },
      fakeLlm("```json\n" + cannedTools + "\n```"),
    );
    expect(t.tools).toHaveLength(1);
  });
  it("throws on non-JSON LLM output (no silent empty)", async () => {
    await expect(
      generateTemplate({ url: "https://x.com/", html: "<p>x</p>" }, fakeLlm("sorry I cannot")),
    ).rejects.toThrow();
  });
});
```
- [ ] **Step 2** run, expect FAIL.
- [ ] **Step 3 — implement.**
`packages/toolgen/package.json`:
```json
{
  "name": "@hypercrawl/toolgen",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "exports": { ".": "./src/index.ts" },
  "dependencies": { "@hypercrawl/core": "*", "@hypercrawl/shared": "*", "@anthropic-ai/sdk": "^0.39.0" }
}
```
`packages/toolgen/tsconfig.json`: same shape as other packages (extends ../../tsconfig.base.json, rootDir src, outDir dist, include [src]).
`packages/toolgen/src/prompt.ts`:
```ts
import { reduceDom } from "@hypercrawl/core";

export function buildPrompt(url: string, html: string): string {
  return [
    "You generate web-scraping tool definitions for a single web page.",
    "Return ONLY JSON: { \"tools\": ToolDef[] } where each ToolDef is",
    "{ name, description, inputSchema (JSON Schema object), _ghost_meta: { domain, url_pattern, type:\"extract\", version:1, generated_at, selectors: { <field>: { primary:{method,selector,confidence}, fallbacks:[...] } } } }.",
    "method is \"by_data\" (data-*/id/testid) or \"by_context\" (tag/class/structure). confidence in [0,1].",
    "Prefer stable selectors; give 1-2 fallbacks per field.",
    `URL: ${url}`,
    "DOM digest:",
    reduceDom(html),
  ].join("\n");
}
```
`packages/toolgen/src/generate.ts`:
```ts
import { TemplateSchema, type Template, type ToolDef, ToolDefSchema } from "@hypercrawl/shared";
import { z } from "zod";
import { buildPrompt } from "./prompt.js";

export interface LlmClient {
  complete(prompt: string): Promise<string>;
}

export interface GenerateInput {
  url: string;
  html: string;
  now?: string;
}

function stripFences(s: string): string {
  const m = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  return (m ? m[1]! : s).trim();
}

const ResponseSchema = z.object({ tools: z.array(ToolDefSchema) });

export async function generateTemplate(input: GenerateInput, llm: LlmClient): Promise<Template> {
  const u = new URL(input.url);
  const domain = u.hostname;
  const url_pattern = `${u.hostname}${u.pathname}`;
  const now = input.now ?? new Date().toISOString();

  const raw = await llm.complete(buildPrompt(input.url, input.html));
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripFences(raw));
  } catch {
    throw new Error(`toolgen: LLM did not return valid JSON. Got: ${raw.slice(0, 200)}`);
  }
  const { tools } = ResponseSchema.parse(parsed);
  const stampedTools: ToolDef[] = tools.map((t) => ({
    ...t,
    _ghost_meta: { ...t._ghost_meta, domain, url_pattern, generated_at: now },
  }));
  return TemplateSchema.parse({
    domain, url_pattern, template_version: "1.0.0", version: 1, hit_count: 0,
    created_at: now, updated_at: now, tools: stampedTools,
  });
}
```
`packages/toolgen/src/index.ts`:
```ts
export * from "./generate.js";
export * from "./anthropic.js";
```
Create `packages/toolgen/src/anthropic.ts` stub for now: `export {};` (replaced in Task 3).
- [ ] **Step 4** `npm install`, run test (PASS 3), typecheck green, full suite green.
- [ ] **Step 5 — commit** `feat(toolgen): generateTemplate from a DI LLM client`.

---

### Task 3: `toolgen` — Anthropic client adapter

**Files:** replace `packages/toolgen/src/anthropic.ts`; Test `packages/toolgen/src/anthropic.test.ts`.

`createAnthropicClient(apiKey, model="claude-sonnet-4-6"): LlmClient` wraps `@anthropic-ai/sdk`. Unit test only verifies it constructs and exposes `complete` (no live call).

- [ ] **Step 1 — failing test** `packages/toolgen/src/anthropic.test.ts`:
```ts
import { describe, it, expect } from "vitest";
import { createAnthropicClient } from "./anthropic.js";

describe("createAnthropicClient", () => {
  it("returns an LlmClient with a complete() method", () => {
    const c = createAnthropicClient("sk-test");
    expect(typeof c.complete).toBe("function");
  });
});
```
- [ ] **Step 2** run, expect FAIL.
- [ ] **Step 3 — implement** `packages/toolgen/src/anthropic.ts`:
```ts
import Anthropic from "@anthropic-ai/sdk";
import type { LlmClient } from "./generate.js";

export function createAnthropicClient(apiKey: string, model = "claude-sonnet-4-6"): LlmClient {
  const client = new Anthropic({ apiKey });
  return {
    async complete(prompt: string): Promise<string> {
      const res = await client.messages.create({
        model,
        max_tokens: 4096,
        messages: [{ role: "user", content: prompt }],
      });
      return res.content
        .filter((b): b is Anthropic.TextBlock => b.type === "text")
        .map((b) => b.text)
        .join("");
    },
  };
}
```
- [ ] **Step 4** run test (PASS), typecheck green, full suite green. (If the installed SDK's content-block type name differs, adapt the filter to the real type while keeping behavior: concatenate text blocks.)
- [ ] **Step 5 — commit** `feat(toolgen): Anthropic LlmClient adapter`.

---

### Task 4: `mcp-server` — hypercrawl_generate tool

**Files:** modify `packages/mcp-server/src/index.ts`; modify `packages/mcp-server/src/server.test.ts`; modify `packages/mcp-server/package.json` (add `@hypercrawl/toolgen` dep).

Extend `ServerDeps` with `generate?: (input: { url: string; html: string }) => Promise<Template>`. Register `hypercrawl_generate` (input `{ url }`): if `deps.generate` is missing return an `isError` result explaining toolgen isn't configured (no API key); else fetch html, call generate, `registry.upsert`, return a summary of the tools created. Keep all existing tools/behavior.

- [ ] **Step 1 — failing test:** add to `server.test.ts` a test injecting a fake `generate` that returns a Template with one tool; call `hypercrawl_generate` with a url; assert the response mentions the created tool name AND that `registry.findByDomain(domain)` now returns it. Also assert `listTools` now includes `hypercrawl_generate` (and harden the existing list assertion to include `hypercrawl_extract`).
- [ ] **Step 2** run, expect FAIL.
- [ ] **Step 3 — implement:** add the tool in `createServer`; add `generate?` to `ServerDeps`; import `Template` type from `@hypercrawl/shared`. Summary text: `Generated N tools for <domain>: name1, name2`.
- [ ] **Step 4** run tests (all pass), typecheck green, full suite green.
- [ ] **Step 5 — commit** `feat(mcp-server): hypercrawl_generate tool (DI toolgen)`.

---

### Task 5: `cli` — generate + extract commands

**Files:** modify `packages/cli/src/commands.ts`, `packages/cli/src/index.ts`, `packages/cli/package.json` (add `@hypercrawl/toolgen`); Test `packages/cli/src/commands.test.ts`.

- `generateCmd(env, url, llm?)`: resolve config; if no `llm` and no Anthropic key → return a clear "set ANTHROPIC_API_KEY" message (no crash); else fetch html, `generateTemplate`, `registry.upsert`, return summary. Accept an optional injected `llm` for tests.
- `extractCmd(env, url, domain, toolName)`: load the tool from the registry, fetch html, `runExtractTool`, return JSON (or a clear "tool not found" message).
- Wire both into `index.ts` (`generate <url>`, `extract <url> --domain <d> --tool <t>`). `generate` builds the real Anthropic client from `cfg` when key present.

- [ ] **Step 1 — failing test:** in `commands.test.ts` add: `generateCmd` with an injected fake llm writes a template discoverable via a fresh `toolsCmd` on the same data dir; `generateCmd` with no key + no llm returns the "ANTHROPIC_API_KEY" message; `extractCmd` against a registry seeded (via Registry) with a tool returns extracted field JSON.
- [ ] **Step 2** run, expect FAIL.
- [ ] **Step 3 — implement** commands + argv wiring (add `--tool` option to parseArgs; `extract` reads `--domain`/`--tool`).
- [ ] **Step 4** run tests (pass), typecheck green, full suite green. Manual: `npx tsx packages/cli/src/index.ts generate <url>` prints the key-missing message when no key (or generates if key present).
- [ ] **Step 5 — commit** `feat(cli): generate + extract commands`.

---

### Task 6: Sweep + docs

**Files:** modify `docs/USAGE.md`, `README.md`.

- [ ] **Step 1** full `npx vitest run` (all green) + `npm run typecheck` (green). If not green, BLOCKED.
- [ ] **Step 2** USAGE.md: add `generate`/`extract` usage + note `ANTHROPIC_API_KEY` required for `generate`.
- [ ] **Step 3** README status → "Phase 2 complete — AI tool generation + structured extraction".
- [ ] **Step 4 — commit** `docs: Phase 2 usage + status`.

---

## Self-Review
- Spec §3.2 (structured site extraction) + §4.1 toolgen contract → Tasks 1-5. ✓
- LLM never called in CI (DI fake) → Tasks 2,4,5. ✓
- No silent empty: generateTemplate throws on bad LLM output; generate/extract commands return explicit messages. ✓
- Types consistent: `LlmClient`, `GenerateInput`, `generateTemplate`, `ServerDeps.generate` used identically across toolgen→mcp-server→cli. ✓
- `@anthropic-ai/sdk` content-block typing may vary by version — Task 3 notes the adaptation.
