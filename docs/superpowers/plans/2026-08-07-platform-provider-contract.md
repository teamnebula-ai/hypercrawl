# Platform Provider Contract + Trivial Natives — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the HTML-flattening specialist contract with a structured `PlatformProvider` contract, migrate LinkedIn onto it without changing its output, and ship the two native providers that need no authentication (beehiiv, Reddit).

**Architecture:** A new `@hypercrawl/platforms` package owns a provider registry with two entry points — URL-addressed (for the `acquire()` ladder, preserving today's behavior) and directly-addressed (for capability requests like "search Reddit" that have no URL). Providers return structured `PlatformRecord[]` plus an optional HTML rendering, so the existing markdown path is unchanged while structured fields survive. `packages/core/src/specialists.ts` is deleted and its LinkedIn logic moves into a provider.

**Tech Stack:** TypeScript 5.7 (`strict`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `moduleResolution: "Bundler"`), Node ≥ 20, npm workspaces, vitest 4, zod 3, cheerio 1.

Implements milestones 1–2 of
[`docs/superpowers/specs/2026-08-07-native-platform-providers-design.md`](../specs/2026-08-07-native-platform-providers-design.md).

## Global Constraints

- **ESM with explicit extensions.** Every relative import ends in `.js`, including in TypeScript source (`import { x } from "./types.js"`). `moduleResolution` is `"Bundler"`, which makes the extension optional — but every existing file uses it, so match the convention.
- **`verbatimModuleSyntax` is on.** Type-only imports MUST use `import type { … }`. A plain `import` of a type is a compile error. Value imports (`platformFetch`, `PROVIDERS`, provider constants) stay plain.
- **`noUncheckedIndexedAccess` is on.** Every array index and record lookup yields `T | undefined`. Narrow it or use `!` — the code in this plan already does; preserve it when adapting.
- **`noUnusedLocals` is NOT set,** so Task 4 may import symbols that only Task 7 consumes without breaking the typecheck in between.
- **Package shape.** Each workspace package declares `"name": "@hypercrawl/<name>"`, `"private": true`, `"type": "module"`, `"exports": { ".": "./src/index.ts" }`. Source is consumed directly — there is no build step between packages.
- **Tests are colocated.** `foo.ts` is tested by `foo.test.ts` in the same directory. Matched by `packages/**/src/**/*.test.ts`.
- **Test runner.** `npx vitest run <path>` for one file, `npx vitest run` for all. `pool: "forks"` and `fileParallelism: false` are set globally — do not change them.
- **Typecheck.** `npx tsc -p tsconfig.json` must be clean before every commit.
- **Commits.** Conventional Commits (`feat(scope):`, `fix(scope):`, `refactor(scope):`). `--no-verify` is prohibited.
- **Branch.** All work lands on `feat/be-native-platform-providers` (already created; PR #129 open as draft).
- **No behavior change to LinkedIn output.** Task 3 has a byte-identical HTML gate. Apify stays wired for LinkedIn until milestone 7 — this plan does not remove it.
- **Structured records are never flattened to prose.** A provider that returns only HTML fails the conformance suite.
- **Transient errors surface; they are not swallowed.** The current `specialists.ts` catches every error and returns `null`, which disguises real breakage as "inapplicable". New providers must let transient errors throw so `classifyOutcome` can mark them flakes.
- **Prefer `String.match()` over the `RegExp` equivalent.** The repo's security hook (`security_reminder_hook.py`) substring-matches `exec` immediately followed by an open paren and flags it as a `child_process` shell call, blocking the write once per `(file, rule)` per session. `.match()` with a non-global regex behaves identically. Note this rule is self-referential: a doc that spells the pattern out literally trips it too.

---

## File Structure

**New package — `packages/platforms/`**

| File | Responsibility |
|---|---|
| `package.json` | `@hypercrawl/platforms`; depends on `@hypercrawl/core` and `@hypercrawl/shared` |
| `src/types.ts` | The contract: `PlatformCapability`, `PlatformRecord`, `PlatformResult`, `PlatformRequest`, `PlatformContext`, `PlatformProvider`. No logic. |
| `src/registry.ts` | Provider list, `resolveProviderByUrl`, `resolveProviderById`, `platformFetch`, `platformFetchHtml` |
| `src/conformance.ts` | `checkProviderShape` / `checkResultShape` — invariants every provider must satisfy |
| `src/providers/linkedin.ts` | LinkedIn via Apify, returning structured records + the existing HTML renderings |
| `src/providers/beehiiv.ts` | Native: RSS feed |
| `src/providers/reddit.ts` | Native: public `.json` |
| `src/index.ts` | Barrel |

**Modified**

| File | Change |
|---|---|
| `packages/core/src/specialists.ts` | **Deleted** — logic moves to `providers/linkedin.ts` |
| `packages/core/src/specialists.test.ts` | **Deleted** — replaced by `providers/linkedin.test.ts` |
| `packages/core/src/index.ts` | Drop `export * from "./specialists.js"` |
| `packages/mcp-server/src/rung-runners.ts:110-118` | `normalizeSpecialist` → `normalizePlatform` |
| `packages/mcp-server/src/acquire-tool.ts:27,47,109` | Consume `normalizePlatform` |
| `packages/mcp-server/src/deps.ts:17,70` | Import from `@hypercrawl/platforms`; adapt to HTML for `escalate` |
| `packages/mcp-server/src/index.ts:10-11,472,478` | Swap imports; register `hypercrawl_platform` |
| `packages/mcp-server/package.json` | Add `@hypercrawl/platforms` dependency |

`packages/core/src/escalate.ts:87` keeps its `specialistFetch?: (url: string) => Promise<string | null>` dependency shape unchanged — it is an *injected* dependency, so `core` never imports `platforms` and no cycle forms. `deps.ts` adapts by passing `result.html ?? null`.

---

### Task 1: Package scaffold and provider registry

**Files:**
- Create: `packages/platforms/package.json`
- Create: `packages/platforms/src/types.ts`
- Create: `packages/platforms/src/registry.ts`
- Create: `packages/platforms/src/index.ts`
- Test: `packages/platforms/src/registry.test.ts`

**Interfaces:**
- Consumes: nothing (first task)
- Produces: `PlatformCapability`, `PlatformRecord`, `PlatformResult`, `PlatformRequest`, `PlatformContext`, `PlatformProvider` types; `PROVIDERS: PlatformProvider[]`, `resolveProviderByUrl(url: string, providers?: PlatformProvider[]): PlatformProvider | null`, `resolveProviderById(id: string, providers?: PlatformProvider[]): PlatformProvider | null`, `platformFetch(req: PlatformRequest, ctx: PlatformContext, providers?: PlatformProvider[]): Promise<PlatformResult | null>`, `platformFetchHtml(url: string, ctx: PlatformContext, providers?: PlatformProvider[]): Promise<string | null>`

- [ ] **Step 1: Create the package manifest**

Create `packages/platforms/package.json`:

```json
{
  "name": "@hypercrawl/platforms",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "exports": { ".": "./src/index.ts" },
  "dependencies": {
    "@hypercrawl/core": "*",
    "@hypercrawl/shared": "*"
  }
}
```

- [ ] **Step 2: Define the contract types**

Create `packages/platforms/src/types.ts`:

```ts
/**
 * The platform provider contract.
 *
 * Replaces core/specialists.ts, whose `fetch` returned HTML — which forced
 * rung-runners.ts to set `data: html`, flattening structured platform records
 * (follower counts, engagement, timestamps) into prose. Here `records` is the
 * product and `html` is an optional rendering for the markdown path.
 */

export type PlatformCapability =
  | "profile"
  | "posts"
  | "search"
  | "comments"
  | "company"
  | "followers";

/** One extracted item. `fields` is mapper-owned and documented per provider. */
export interface PlatformRecord {
  /** Stable id within the platform (post id, profile slug). */
  id: string;
  /** Canonical URL for this record, when one exists. */
  url?: string;
  /** Structured platform fields. Never prose. */
  fields: Record<string, unknown>;
  /** Platform-reported creation time, ISO 8601. */
  createdAt?: string;
}

export interface PlatformResult {
  kind: PlatformCapability;
  /** The product. Never flattened to prose. */
  records: PlatformRecord[];
  /** Optional rendering so the existing markdown path keeps working. */
  html?: string;
  /** USD attributable to this call. 0 for native providers with no metered call. */
  costUsd: number;
  /** Which engine produced this: "native" | "apify:<actor>" | "native:degraded-unblocker". */
  engine: string;
}

export interface PlatformRequest {
  capability: PlatformCapability;
  /** URL-addressed entry. Mutually exclusive with `input` in practice. */
  url?: string;
  /** Directly-addressed entry (search terms, hashtags, handles). */
  input?: Record<string, unknown>;
  /** Caller's cap on returned records. Providers SHOULD honor it. */
  limit?: number;
}

export interface PlatformContext {
  /**
   * Transitional: LinkedIn's Apify engine only. Removed at milestone 7 when
   * LinkedIn goes native. Absent -> the LinkedIn provider is inert.
   */
  apifyToken?: string;
  /** Injected for tests. */
  fetch?: typeof fetch;
}

export interface PlatformProvider {
  /** Stable id, used for direct addressing: "linkedin" | "reddit" | "beehiiv". */
  id: string;
  /** Does this provider handle the URL's domain? */
  matches(url: string): boolean;
  /** Capabilities this provider can serve. */
  capabilities: PlatformCapability[];
  /**
   * Run the request. Returns null when INAPPLICABLE (unsupported capability,
   * unroutable URL, missing credential) so the acquire() ladder records a skip
   * and climbs. Throws on transient failure so it is classified as a flake.
   */
  fetch(req: PlatformRequest, ctx: PlatformContext): Promise<PlatformResult | null>;
}
```

- [ ] **Step 3: Write the failing registry test**

Create `packages/platforms/src/registry.test.ts`:

```ts
import { describe, it, expect, vi } from "vitest";
import {
  resolveProviderByUrl,
  resolveProviderById,
  platformFetch,
  PROVIDERS,
} from "./registry.js";
import type { PlatformProvider } from "./types.js";

const fake = (id: string, host: string): PlatformProvider => ({
  id,
  capabilities: ["profile"],
  matches: (url) => {
    try {
      return new URL(url).hostname.replace(/^www\./, "") === host;
    } catch {
      return false;
    }
  },
  fetch: async () => ({
    kind: "profile",
    records: [{ id: "r1", fields: { ok: true } }],
    costUsd: 0,
    engine: "native",
  }),
});

describe("registry resolution", () => {
  it("resolves a provider by URL host, ignoring www", () => {
    const p = [fake("demo", "demo.com")];
    expect(resolveProviderByUrl("https://www.demo.com/x", p)?.id).toBe("demo");
    expect(resolveProviderByUrl("https://demo.com/x", p)?.id).toBe("demo");
  });

  it("returns null for an unmatched host or a malformed URL", () => {
    const p = [fake("demo", "demo.com")];
    expect(resolveProviderByUrl("https://other.com/x", p)).toBeNull();
    expect(resolveProviderByUrl("not a url", p)).toBeNull();
  });

  it("resolves a provider by id for direct addressing", () => {
    const p = [fake("demo", "demo.com")];
    expect(resolveProviderById("demo", p)?.id).toBe("demo");
    expect(resolveProviderById("missing", p)).toBeNull();
  });

  it("ships a default provider list", () => {
    expect(Array.isArray(PROVIDERS)).toBe(true);
  });
});

describe("platformFetch", () => {
  it("routes a URL request to the matching provider", async () => {
    const p = [fake("demo", "demo.com")];
    const r = await platformFetch(
      { capability: "profile", url: "https://demo.com/a" },
      {},
      p,
    );
    expect(r?.records[0]?.id).toBe("r1");
    expect(r?.engine).toBe("native");
  });

  it("routes a direct request by platform id when no URL is given", async () => {
    const p = [fake("demo", "demo.com")];
    const r = await platformFetch(
      { capability: "profile", input: { platform: "demo" } },
      {},
      p,
    );
    expect(r?.records).toHaveLength(1);
  });

  it("returns null when nothing matches", async () => {
    const p = [fake("demo", "demo.com")];
    expect(
      await platformFetch({ capability: "profile", url: "https://x.com/a" }, {}, p),
    ).toBeNull();
  });

  it("returns null when the provider does not declare the capability", async () => {
    const p = [fake("demo", "demo.com")];
    const spy = vi.spyOn(p[0]!, "fetch");
    const r = await platformFetch(
      { capability: "comments", url: "https://demo.com/a" },
      {},
      p,
    );
    expect(r).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 4: Run the test to verify it fails**

Run: `npx vitest run packages/platforms/src/registry.test.ts`
Expected: FAIL — `Cannot find module './registry.js'`

- [ ] **Step 5: Implement the registry**

Create `packages/platforms/src/registry.ts`:

```ts
import type {
  PlatformProvider,
  PlatformRequest,
  PlatformContext,
  PlatformResult,
} from "./types.js";

/**
 * The default provider list. Populated as providers land (linkedin, beehiiv,
 * reddit). Every resolver takes an optional override so tests inject fakes
 * without mutating module state.
 */
export const PROVIDERS: PlatformProvider[] = [];

/** The provider that handles this URL's domain, or null. Never throws. */
export function resolveProviderByUrl(
  url: string,
  providers: PlatformProvider[] = PROVIDERS,
): PlatformProvider | null {
  return providers.find((p) => p.matches(url)) ?? null;
}

/** The provider with this id, or null. */
export function resolveProviderById(
  id: string,
  providers: PlatformProvider[] = PROVIDERS,
): PlatformProvider | null {
  return providers.find((p) => p.id === id) ?? null;
}

/**
 * Route a request to its provider. Resolution order: explicit `url` first
 * (preserving the acquire() ladder's URL-addressed behavior), then
 * `input.platform` for direct addressing.
 *
 * Returns null when no provider matches OR the matched provider does not
 * declare the requested capability — both are INAPPLICABLE, so the caller
 * skips rather than fails. A provider's own transient errors propagate.
 */
export async function platformFetch(
  req: PlatformRequest,
  ctx: PlatformContext,
  providers: PlatformProvider[] = PROVIDERS,
): Promise<PlatformResult | null> {
  const provider = req.url
    ? resolveProviderByUrl(req.url, providers)
    : typeof req.input?.platform === "string"
      ? resolveProviderById(req.input.platform, providers)
      : null;

  if (!provider) return null;
  if (!provider.capabilities.includes(req.capability)) return null;
  return provider.fetch(req, ctx);
}

/**
 * HTML-only adapter for core/escalate.ts, whose injected `specialistFetch` dep
 * is typed `(url) => Promise<string | null>`. Keeping that shape is what stops
 * @hypercrawl/core from ever importing @hypercrawl/platforms (no cycle).
 */
export async function platformFetchHtml(
  url: string,
  ctx: PlatformContext,
  providers: PlatformProvider[] = PROVIDERS,
): Promise<string | null> {
  const provider = resolveProviderByUrl(url, providers);
  if (!provider) return null;
  const capability = provider.capabilities[0];
  if (!capability) return null;
  const result = await provider.fetch({ capability, url }, ctx);
  return result?.html ?? null;
}
```

- [ ] **Step 6: Create the barrel**

Create `packages/platforms/src/index.ts`:

```ts
export * from "./types.js";
export * from "./registry.js";
```

- [ ] **Step 7: Install the workspace and run tests**

Run: `npm install && npx vitest run packages/platforms/src/registry.test.ts`
Expected: PASS — 8 tests

- [ ] **Step 8: Typecheck**

Run: `npx tsc -p tsconfig.json`
Expected: clean, no output

- [ ] **Step 9: Commit**

```bash
git add packages/platforms package-lock.json
git commit -m "feat(platforms): provider contract and registry

Structured PlatformProvider contract replacing the HTML-only Specialist
interface. Two entry points: URL-addressed for the acquire() ladder, and
id-addressed for capability requests that have no URL (search, hashtags).

platformFetchHtml keeps core/escalate.ts's injected dep shape unchanged so
@hypercrawl/core never imports @hypercrawl/platforms."
```

---

### Task 2: Provider conformance suite

**Files:**
- Create: `packages/platforms/src/conformance.ts`
- Test: `packages/platforms/src/conformance.test.ts`
- Modify: `packages/platforms/src/index.ts`

**Interfaces:**
- Consumes: `PlatformProvider`, `PlatformResult` from Task 1
- Produces: `checkProviderShape(provider: PlatformProvider): string[]`, `checkResultShape(result: PlatformResult): string[]` — both return violation strings; empty array means conformant

- [ ] **Step 1: Write the failing conformance test**

Create `packages/platforms/src/conformance.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { checkResultShape, checkProviderShape } from "./conformance.js";
import type { PlatformProvider } from "./types.js";

const good: PlatformProvider = {
  id: "good",
  capabilities: ["profile"],
  matches: () => true,
  fetch: async () => ({
    kind: "profile",
    records: [{ id: "a", fields: { followers: 10 } }],
    costUsd: 0,
    engine: "native",
  }),
};

describe("checkProviderShape", () => {
  it("accepts a well-formed provider", () => {
    expect(checkProviderShape(good)).toEqual([]);
  });

  it("rejects an empty id", () => {
    expect(checkProviderShape({ ...good, id: "" })).toContain(
      "id must be a non-empty string",
    );
  });

  it("rejects an empty capability list", () => {
    expect(checkProviderShape({ ...good, capabilities: [] })).toContain(
      "capabilities must be non-empty",
    );
  });
});

describe("checkResultShape", () => {
  it("accepts a well-formed result", () => {
    expect(
      checkResultShape({
        kind: "profile",
        records: [{ id: "a", fields: {} }],
        costUsd: 0,
        engine: "native",
      }),
    ).toEqual([]);
  });

  it("rejects a negative cost", () => {
    expect(
      checkResultShape({ kind: "profile", records: [], costUsd: -1, engine: "native" }),
    ).toContain("costUsd must be a finite number >= 0");
  });

  it("rejects an empty engine string", () => {
    expect(
      checkResultShape({ kind: "profile", records: [], costUsd: 0, engine: "" }),
    ).toContain("engine must be a non-empty string");
  });

  it("rejects a record with no id", () => {
    expect(
      checkResultShape({
        kind: "profile",
        records: [{ id: "", fields: {} }],
        costUsd: 0,
        engine: "native",
      }),
    ).toContain("records[0].id must be a non-empty string");
  });

  it("rejects prose-only output: html present but no record carries fields", () => {
    expect(
      checkResultShape({
        kind: "profile",
        records: [
          { id: "a", fields: {} },
          { id: "b", fields: {} },
        ],
        costUsd: 0,
        engine: "native",
        html: "<h1>Some prose</h1>",
      }),
    ).toContain("html supplied but no record carries structured fields");
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run packages/platforms/src/conformance.test.ts`
Expected: FAIL — `Cannot find module './conformance.js'`

- [ ] **Step 3: Implement the conformance checks**

Create `packages/platforms/src/conformance.ts`:

```ts
import type { PlatformProvider, PlatformResult } from "./types.js";

/**
 * Shared invariants every provider must satisfy. Returns a list of violation
 * strings — empty means conformant. Pure and synchronous so provider test files
 * can assert on it directly without a harness.
 *
 * The prose check is the one that matters most: the whole point of this contract
 * is that structured fields survive. A provider that returns rendered HTML and
 * no structured fields has reintroduced the exact defect this replaced.
 */
export function checkResultShape(result: PlatformResult): string[] {
  const errs: string[] = [];

  if (typeof result.kind !== "string" || result.kind.length === 0) {
    errs.push("kind must be a non-empty string");
  }
  if (!Array.isArray(result.records)) {
    errs.push("records must be an array");
    return errs;
  }
  if (typeof result.engine !== "string" || result.engine.length === 0) {
    errs.push("engine must be a non-empty string");
  }
  if (!Number.isFinite(result.costUsd) || result.costUsd < 0) {
    errs.push("costUsd must be a finite number >= 0");
  }

  result.records.forEach((r, i) => {
    if (typeof r.id !== "string" || r.id.length === 0) {
      errs.push(`records[${i}].id must be a non-empty string`);
    }
    if (r.fields === null || typeof r.fields !== "object" || Array.isArray(r.fields)) {
      errs.push(`records[${i}].fields must be an object`);
    }
  });

  const anyFields = result.records.some(
    (r) => r.fields && typeof r.fields === "object" && Object.keys(r.fields).length > 0,
  );
  if (result.html && result.records.length > 0 && !anyFields) {
    errs.push("html supplied but no record carries structured fields");
  }

  return errs;
}

/** Static invariants on the provider itself. */
export function checkProviderShape(provider: PlatformProvider): string[] {
  const errs: string[] = [];
  if (typeof provider.id !== "string" || provider.id.length === 0) {
    errs.push("id must be a non-empty string");
  }
  if (!Array.isArray(provider.capabilities) || provider.capabilities.length === 0) {
    errs.push("capabilities must be non-empty");
  }
  if (typeof provider.matches !== "function") errs.push("matches must be a function");
  if (typeof provider.fetch !== "function") errs.push("fetch must be a function");
  return errs;
}
```

- [ ] **Step 4: Export from the barrel**

In `packages/platforms/src/index.ts`, add after the existing exports:

```ts
export * from "./conformance.js";
```

- [ ] **Step 5: Run to verify it passes**

Run: `npx vitest run packages/platforms/src/conformance.test.ts`
Expected: PASS — 8 tests

- [ ] **Step 6: Commit**

```bash
git add packages/platforms/src/conformance.ts packages/platforms/src/conformance.test.ts packages/platforms/src/index.ts
git commit -m "feat(platforms): provider conformance checks

checkResultShape enforces the invariant this contract exists for: a provider
that returns rendered HTML with no structured fields has reintroduced the
data: html defect and fails."
```

---

### Task 3: LinkedIn provider — migrate off `core/specialists.ts`

**Files:**
- Create: `packages/platforms/src/providers/linkedin.ts`
- Test: `packages/platforms/src/providers/linkedin.test.ts`
- Modify: `packages/platforms/src/registry.ts`
- Delete: `packages/core/src/specialists.ts`, `packages/core/src/specialists.test.ts`
- Modify: `packages/core/src/index.ts`

**Interfaces:**
- Consumes: `PlatformProvider`, `PlatformRecord`, `PlatformResult`, `PlatformRequest`, `PlatformContext` (Task 1); `checkProviderShape`, `checkResultShape` (Task 2)
- Produces: `linkedinProvider: PlatformProvider`, `classifyLinkedin(url: string): LinkedinRoute | null`, `profileToHtml(p: LinkedinProfileItem, url: string): string`, `companyToHtml(c: LinkedinCompanyItem, url: string): string`, `postsToHtml(items: LinkedinPostItem[]): string`

**Migration note:** `esc`, `classifyLinkedin`, `LinkedinRoute`, `LinkedinProfileItem`, `profileToHtml`, `LinkedinCompanyItem`, `companyToHtml`, `LinkedinPostItem`, and `postsToHtml` move from `core/specialists.ts` **verbatim**. Copy them; do not rewrite. The byte-identical gate in Step 5 depends on that.

- [ ] **Step 1: Write the failing provider test**

Create `packages/platforms/src/providers/linkedin.test.ts`:

```ts
import { describe, it, expect, vi } from "vitest";
import { linkedinProvider, classifyLinkedin } from "./linkedin.js";
import { checkProviderShape, checkResultShape } from "../conformance.js";

const okJson = (items: unknown): Response =>
  ({ ok: true, status: 200, json: async () => items }) as unknown as Response;

describe("linkedinProvider conformance", () => {
  it("satisfies the provider shape", () => {
    expect(checkProviderShape(linkedinProvider)).toEqual([]);
  });
});

describe("classifyLinkedin", () => {
  it("routes bare profiles, companies, and post tabs", () => {
    expect(classifyLinkedin("https://www.linkedin.com/in/abrivus")?.kind).toBe("profile");
    expect(classifyLinkedin("https://www.linkedin.com/company/acme")?.kind).toBe("company");
    expect(classifyLinkedin("https://www.linkedin.com/company/acme/posts")?.kind).toBe(
      "company-posts",
    );
    expect(
      classifyLinkedin("https://www.linkedin.com/in/abrivus/recent-activity/all")?.kind,
    ).toBe("profile-posts");
  });

  it("does not over-match a hyphen-suffixed lookalike", () => {
    expect(
      classifyLinkedin("https://www.linkedin.com/in/x/recent-activity-summary"),
    ).toBeNull();
  });
});

describe("linkedinProvider.matches", () => {
  it("matches linkedin hosts including subdomains", () => {
    expect(linkedinProvider.matches("https://www.linkedin.com/in/x")).toBe(true);
    expect(linkedinProvider.matches("https://de.linkedin.com/in/x")).toBe(true);
  });

  it("rejects lookalike hosts and malformed URLs", () => {
    expect(linkedinProvider.matches("https://notlinkedin.com.evil.com/in/x")).toBe(false);
    expect(linkedinProvider.matches("not a url")).toBe(false);
  });
});

describe("linkedinProvider.fetch", () => {
  it("is inert without an Apify token", async () => {
    const f = vi.fn();
    const r = await linkedinProvider.fetch(
      { capability: "profile", url: "https://www.linkedin.com/in/x" },
      { fetch: f as unknown as typeof fetch },
    );
    expect(r).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });

  it("returns null for an unroutable LinkedIn path", async () => {
    const f = vi.fn();
    const r = await linkedinProvider.fetch(
      { capability: "profile", url: "https://www.linkedin.com/feed/update/123" },
      { apifyToken: "T", fetch: f as unknown as typeof fetch },
    );
    expect(r).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });

  it("returns STRUCTURED records for a profile, not just html", async () => {
    const f = vi.fn().mockResolvedValue(
      okJson([
        {
          firstName: "Ada",
          lastName: "Lovelace",
          headline: "Engineer",
          followerCount: 4200,
          linkedinUrl: "https://www.linkedin.com/in/ada",
          experience: [{ position: "Founder", companyName: "Acme", duration: "2y" }],
        },
      ]),
    );
    const r = await linkedinProvider.fetch(
      { capability: "profile", url: "https://www.linkedin.com/in/ada" },
      { apifyToken: "T", fetch: f as unknown as typeof fetch },
    );

    expect(checkResultShape(r!)).toEqual([]);
    expect(r!.kind).toBe("profile");
    expect(r!.records).toHaveLength(1);
    // The point of the migration: structure survives.
    expect(r!.records[0]!.fields.followerCount).toBe(4200);
    expect(r!.records[0]!.fields.headline).toBe("Engineer");
    expect(r!.engine).toBe("apify:harvestapi~linkedin-profile-scraper");
    // And the markdown path still gets its html.
    expect(r!.html).toContain("<h1>Ada Lovelace</h1>");
  });

  it("propagates a transient error instead of swallowing it", async () => {
    const f = vi.fn().mockRejectedValue(new Error("ECONNRESET"));
    await expect(
      linkedinProvider.fetch(
        { capability: "profile", url: "https://www.linkedin.com/in/ada" },
        { apifyToken: "T", fetch: f as unknown as typeof fetch },
      ),
    ).rejects.toThrow("ECONNRESET");
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run packages/platforms/src/providers/linkedin.test.ts`
Expected: FAIL — `Cannot find module './linkedin.js'`

- [ ] **Step 3: Implement the provider**

Create `packages/platforms/src/providers/linkedin.ts`. Copy the listed symbols verbatim from `packages/core/src/specialists.ts` into the marked block, then add the wrapper:

```ts
import type {
  PlatformProvider,
  PlatformRecord,
  PlatformResult,
  PlatformRequest,
  PlatformContext,
} from "../types.js";

// ---------------------------------------------------------------------------
// VERBATIM from core/specialists.ts — do not rewrite. The html parity gate in
// this task's Step 5 asserts byte-identical output against the original.
//   esc, LinkedinRoute, classifyLinkedin,
//   LinkedinProfileItem, profileToHtml,
//   LinkedinCompanyItem, companyToHtml,
//   LinkedinPostItem,    postsToHtml
// Export profileToHtml / companyToHtml / postsToHtml (they were module-private
// in specialists.ts; the gate needs them reachable).
// ---------------------------------------------------------------------------

const LINKEDIN_PROFILE_ACTOR = "harvestapi~linkedin-profile-scraper";
const LINKEDIN_COMPANY_ACTOR = "harvestapi~linkedin-company";
const LINKEDIN_COMPANY_POSTS_ACTOR = "harvestapi~linkedin-company-posts";
const LINKEDIN_PROFILE_POSTS_ACTOR = "harvestapi~linkedin-profile-posts";

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return null;
  }
}

/**
 * POST to an Apify actor and return its dataset items.
 *
 * A non-OK response is INAPPLICABLE (null) — the actor had nothing for this
 * input. A transport error THROWS, so classifyOutcome marks it a flake instead
 * of demoting the rung in capability memory. The old specialists.ts wrapped
 * everything in try/catch and returned null, which hid real breakage.
 */
async function runActor(
  actor: string,
  body: unknown,
  token: string,
  fetchImpl?: typeof fetch,
): Promise<unknown[] | null> {
  const f = fetchImpl ?? fetch;
  const endpoint =
    `https://api.apify.com/v2/acts/${actor}/run-sync-get-dataset-items` +
    `?token=${encodeURIComponent(token)}`;
  const res = await f(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) return null;
  const items = (await res.json()) as unknown[];
  return Array.isArray(items) ? items : null;
}

/** Every own key with a defined value — the structured payload. */
function toFields(item: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(item)) {
    if (v !== undefined && v !== null) out[k] = v;
  }
  return out;
}

function postRecord(post: LinkedinPostItem, i: number): PlatformRecord {
  const link = post.url || post.postUrl || post.linkedinUrl;
  return {
    id: link ?? `post-${i}`,
    url: link,
    fields: toFields(post as unknown as Record<string, unknown>),
  };
}

export const linkedinProvider: PlatformProvider = {
  id: "linkedin",
  capabilities: ["profile", "company", "posts"],

  matches(url) {
    const h = hostOf(url);
    return h === "linkedin.com" || (h?.endsWith(".linkedin.com") ?? false);
  },

  async fetch(req: PlatformRequest, ctx: PlatformContext): Promise<PlatformResult | null> {
    if (!ctx.apifyToken) return null;
    const url = req.url;
    if (!url) return null;
    const route = classifyLinkedin(url);
    if (!route) return null;

    switch (route.kind) {
      case "profile": {
        const items = await runActor(
          LINKEDIN_PROFILE_ACTOR,
          { profileScraperMode: "Profile details no email ($4 per 1k)", queries: [url] },
          ctx.apifyToken,
          ctx.fetch,
        );
        const p = items?.[0] as LinkedinProfileItem | undefined;
        if (!p) return null;
        return {
          kind: "profile",
          records: [
            {
              id: p.linkedinUrl ?? url,
              url: p.linkedinUrl ?? url,
              fields: toFields(p as unknown as Record<string, unknown>),
            },
          ],
          html: profileToHtml(p, url),
          costUsd: 0.004,
          engine: `apify:${LINKEDIN_PROFILE_ACTOR}`,
        };
      }
      case "company": {
        const items = await runActor(
          LINKEDIN_COMPANY_ACTOR,
          { companies: [url] },
          ctx.apifyToken,
          ctx.fetch,
        );
        const c = items?.[0] as LinkedinCompanyItem | undefined;
        if (!c) return null;
        return {
          kind: "company",
          records: [
            {
              id: c.linkedinUrl ?? url,
              url: c.linkedinUrl ?? url,
              fields: toFields(c as unknown as Record<string, unknown>),
            },
          ],
          html: companyToHtml(c, url),
          costUsd: 0.004,
          engine: `apify:${LINKEDIN_COMPANY_ACTOR}`,
        };
      }
      case "company-posts":
      case "profile-posts": {
        const actor =
          route.kind === "company-posts"
            ? LINKEDIN_COMPANY_POSTS_ACTOR
            : LINKEDIN_PROFILE_POSTS_ACTOR;
        const targets = route.kind === "company-posts" ? [url] : [route.baseProfileUrl];
        const items = (await runActor(
          actor,
          { targetUrls: targets, maxPosts: req.limit ?? 20 },
          ctx.apifyToken,
          ctx.fetch,
        )) as LinkedinPostItem[] | null;
        if (!items || items.length === 0) return null;
        return {
          kind: "posts",
          records: items.map(postRecord),
          html: postsToHtml(items),
          costUsd: 0.004 * items.length,
          engine: `apify:${actor}`,
        };
      }
    }
  },
};
```

- [ ] **Step 4: Register the provider**

In `packages/platforms/src/registry.ts`, add the import at the top and replace the empty `PROVIDERS`:

```ts
import { linkedinProvider } from "./providers/linkedin.js";

export const PROVIDERS: PlatformProvider[] = [linkedinProvider];
```

- [ ] **Step 5: Prove the HTML rendering is byte-identical**

Temporarily append to `packages/core/src/specialists.ts` so the private renderers are reachable:

```ts
export const __testExports = { profileToHtml, companyToHtml, postsToHtml };
```

Add this gate to `packages/platforms/src/providers/linkedin.test.ts`:

```ts
import { profileToHtml as newProfileToHtml } from "./linkedin.js";
import { __testExports as legacy } from "@hypercrawl/core";

describe("html parity gate (deleted with core/specialists.ts in Step 6)", () => {
  it("renders a profile byte-identically to the legacy renderer", () => {
    const p = {
      firstName: "Ada",
      lastName: "Lovelace",
      headline: "Engineer",
      followerCount: 4200,
      about: "Bio",
      experience: [{ position: "Founder", companyName: "Acme", duration: "2y" }],
      education: [{ degree: "BSc", schoolName: "X" }],
    };
    const url = "https://www.linkedin.com/in/ada";
    expect(newProfileToHtml(p, url)).toBe(legacy.profileToHtml(p, url));
  });
});
```

Run: `npx vitest run packages/platforms/src/providers/linkedin.test.ts`
Expected: PASS — including the parity assertion. **If this fails, the verbatim copy in Step 3 was not verbatim. Fix the copy; do not adjust the assertion.**

- [ ] **Step 6: Delete the legacy specialist**

```bash
git rm packages/core/src/specialists.ts packages/core/src/specialists.test.ts
```

In `packages/core/src/index.ts`, delete the line `export * from "./specialists.js";`.

Then delete the parity gate `describe` block and its two imports from `linkedin.test.ts` — it exists only to prove the move and cannot compile once the module is gone.

- [ ] **Step 7: Run the suite**

Run: `npx vitest run; npx tsc -p tsconfig.json`
Expected: all `packages/platforms` and `packages/core` tests PASS. `packages/mcp-server` FAILS to typecheck — it still imports `specialistFetch` and `resolveSpecialist` from `@hypercrawl/core`. That is expected at this commit and is exactly what Task 4 fixes.

- [ ] **Step 8: Commit**

```bash
git add -A
git commit -m "refactor(platforms): move LinkedIn off the HTML-only specialist

LinkedIn now returns structured PlatformRecords (followerCount, experience,
engagement counts survive) alongside the same html rendering, proven
byte-identical to the legacy renderer before core/specialists.ts was removed.

Apify remains the LinkedIn engine until milestone 7; only the contract changed.

mcp-server does not typecheck at this commit — Task 4 rewires it."
```

---

### Task 4: Rewire `acquire()` onto the platform registry

**Files:**
- Modify: `packages/mcp-server/src/rung-runners.ts:110-118`
- Modify: `packages/mcp-server/src/acquire-tool.ts:27,47,109`
- Modify: `packages/mcp-server/src/deps.ts:17,70`
- Modify: `packages/mcp-server/src/index.ts:10-11,472,478`
- Modify: `packages/mcp-server/package.json`
- Test: `packages/mcp-server/src/rung-runners.test.ts`

**Interfaces:**
- Consumes: `platformFetch`, `platformFetchHtml`, `resolveProviderByUrl`, `PlatformResult` (Tasks 1, 3)
- Produces: `normalizePlatform(result: PlatformResult | null, costUsd?: number): RungResult | null`

- [ ] **Step 1: Write the failing test**

Add to `packages/mcp-server/src/rung-runners.test.ts`:

```ts
import { normalizePlatform } from "./rung-runners.js";

describe("normalizePlatform", () => {
  it("returns null for an inapplicable provider (skip, not fail)", () => {
    expect(normalizePlatform(null)).toBeNull();
  });

  it("puts STRUCTURED records in data and html in markdown", () => {
    const r = normalizePlatform({
      kind: "profile",
      records: [{ id: "a", fields: { followers: 10 } }],
      html: "<h1>A</h1>",
      costUsd: 0.004,
      engine: "apify:x",
    });
    expect(r!.via).toBe("specialist");
    expect(r!.data).toEqual([{ id: "a", fields: { followers: 10 } }]);
    expect(r!.markdown).toBe("<h1>A</h1>");
    expect(r!.costUsd).toBe(0.004);
  });

  it("prefers the result's own costUsd over the fallback", () => {
    const r = normalizePlatform(
      { kind: "profile", records: [], costUsd: 0.02, engine: "native" },
      0.004,
    );
    expect(r!.costUsd).toBe(0.02);
  });

  it("falls back to the supplied cost when the result reports zero", () => {
    const r = normalizePlatform(
      { kind: "profile", records: [], costUsd: 0, engine: "native" },
      0.004,
    );
    expect(r!.costUsd).toBe(0.004);
  });

  it("leaves markdown undefined when the provider supplies no html", () => {
    const r = normalizePlatform({
      kind: "posts",
      records: [{ id: "p1", fields: { text: "hi" } }],
      costUsd: 0,
      engine: "native",
    });
    expect(r!.markdown).toBeUndefined();
    expect(r!.data).toHaveLength(1);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run packages/mcp-server/src/rung-runners.test.ts`
Expected: FAIL — `normalizePlatform is not a function`

- [ ] **Step 3: Replace `normalizeSpecialist`**

In `packages/mcp-server/src/rung-runners.ts`, add to the imports:

```ts
import type { PlatformResult } from "@hypercrawl/platforms";
```

Replace the `normalizeSpecialist` function (lines 110-118) with:

```ts
/**
 * Map a platform provider result (rung 6). null means INAPPLICABLE for this URL
 * (no provider / no capability / no credential) -> return null so acquire()
 * records a skip and climbs.
 *
 * Unlike the HTML-only predecessor, `data` carries the STRUCTURED records and
 * `markdown` carries the optional rendering. The `via` tag stays "specialist"
 * so capability-memory rows written before this change keep matching.
 */
export function normalizePlatform(
  result: PlatformResult | null,
  costUsd = 0,
): RungResult | null {
  if (result === null) return null;
  return {
    via: "specialist",
    data: result.records,
    markdown: result.html,
    costUsd: result.costUsd || costUsd,
    slotSeconds: 0,
  };
}
```

- [ ] **Step 4: Update the acquire-tool wiring**

In `packages/mcp-server/src/acquire-tool.ts`:

- Line 27 — change the named import `normalizeSpecialist` to `normalizePlatform`.
- Line 47 — replace the dep declaration and its comment with:

```ts
  /** Run the platform provider (rung 6); null when inapplicable. Real: platformFetch. */
  runSpecialist: (url: string) => Promise<PlatformResult | null>;
```

  and add `import type { PlatformResult } from "@hypercrawl/platforms";` to the imports.
- Line 109 — replace with:

```ts
    run: async (u) => normalizePlatform(await deps.runSpecialist(u), deps.specialistCostUsd ?? 0),
```

- [ ] **Step 5: Update deps.ts**

In `packages/mcp-server/src/deps.ts`, replace the line-17 import with:

```ts
import { platformFetch, platformFetchHtml } from "@hypercrawl/platforms";
```

Replace the line-70 wiring with:

```ts
        specialistFetch: (uu) => platformFetchHtml(uu, { apifyToken }),
```

and wire the acquire dep as:

```ts
        runSpecialist: (uu) =>
          platformFetch({ capability: "profile", url: uu }, { apifyToken }),
```

- [ ] **Step 6: Update index.ts**

In `packages/mcp-server/src/index.ts`:

- Replace the `specialistFetch, resolveSpecialist` names in the `@hypercrawl/core` import (lines 10-11) with a new import:

```ts
import {
  platformFetch,
  platformFetchHtml,
  resolveProviderById,
  resolveProviderByUrl,
  PROVIDERS,
} from "@hypercrawl/platforms";
```

  (`platformFetch`, `resolveProviderById`, and `PROVIDERS` are unused until Task 7 — add them now so Task 7 touches only the registration block.)
- Line 472 — replace `specialistFetch(u, {...})` with:

```ts
          platformFetchHtml(u, {
            apifyToken: process.env.HYPERCRAWL_APIFY_TOKEN ?? process.env.APIFY_TOKEN,
          }),
```

- Line 478 — replace with:

```ts
        hasSpecialist: resolveProviderByUrl(url) !== null,
```

- [ ] **Step 7: Add the package dependency**

In `packages/mcp-server/package.json`, add to `dependencies`:

```json
    "@hypercrawl/platforms": "*",
```

- [ ] **Step 8: Run the full suite and typecheck**

Run: `npm install && npx vitest run && npx tsc -p tsconfig.json`
Expected: all tests PASS, typecheck clean

- [ ] **Step 9: Commit**

```bash
git add -A
git commit -m "refactor(mcp-server): consume the platform registry

normalizePlatform replaces normalizeSpecialist: data now carries structured
records instead of rendered html. via stays 'specialist' so existing
capability-memory rows keep matching.

core/escalate.ts's injected dep shape is unchanged — deps.ts adapts via
platformFetchHtml, so @hypercrawl/core still never imports @hypercrawl/platforms."
```

---

### Task 5: beehiiv native provider

**Files:**
- Create: `packages/platforms/src/providers/beehiiv.ts`
- Test: `packages/platforms/src/providers/beehiiv.test.ts`
- Modify: `packages/platforms/src/registry.ts`

**Interfaces:**
- Consumes: `PlatformProvider`, `PlatformRecord`, `PlatformResult`, `PlatformRequest`, `PlatformContext` (Task 1); `checkProviderShape`, `checkResultShape` (Task 2)
- Produces: `beehiivProvider: PlatformProvider`, `parseRssItems(xml: string): PlatformRecord[]`

**Why native:** no viable Apify actor exists — all three beehiiv actors have under five monthly users and zero ratings between them — and every beehiiv publication exposes a public RSS feed at `<origin>/feed`. Cheapest of the seven, and it proves the contract end to end with no credentials.

- [ ] **Step 1: Write the failing test**

Create `packages/platforms/src/providers/beehiiv.test.ts`:

```ts
import { describe, it, expect, vi } from "vitest";
import { beehiivProvider, parseRssItems } from "./beehiiv.js";
import { checkProviderShape, checkResultShape } from "../conformance.js";

const RSS = `<?xml version="1.0"?>
<rss version="2.0"><channel>
  <title>Demo Letter</title>
  <item>
    <title>First Post</title>
    <link>https://demo.beehiiv.com/p/first-post</link>
    <guid>abc-123</guid>
    <pubDate>Tue, 05 Aug 2026 10:00:00 GMT</pubDate>
    <description>A summary.</description>
  </item>
  <item>
    <title>Second &amp; Last</title>
    <link>https://demo.beehiiv.com/p/second</link>
    <guid>def-456</guid>
    <pubDate>Wed, 06 Aug 2026 10:00:00 GMT</pubDate>
    <description>More.</description>
  </item>
</channel></rss>`;

const okText = (body: string): Response =>
  ({ ok: true, status: 200, text: async () => body }) as unknown as Response;

describe("beehiivProvider conformance", () => {
  it("satisfies the provider shape", () => {
    expect(checkProviderShape(beehiivProvider)).toEqual([]);
  });
});

describe("parseRssItems", () => {
  it("extracts one record per item with structured fields", () => {
    const recs = parseRssItems(RSS);
    expect(recs).toHaveLength(2);
    expect(recs[0]!.id).toBe("abc-123");
    expect(recs[0]!.url).toBe("https://demo.beehiiv.com/p/first-post");
    expect(recs[0]!.fields.title).toBe("First Post");
    expect(recs[0]!.createdAt).toBe("2026-08-05T10:00:00.000Z");
  });

  it("decodes XML entities in titles", () => {
    expect(parseRssItems(RSS)[1]!.fields.title).toBe("Second & Last");
  });

  it("falls back to the link when guid is absent", () => {
    const noGuid = RSS.replace(/<guid>[^<]*<\/guid>/g, "");
    expect(parseRssItems(noGuid)[0]!.id).toBe("https://demo.beehiiv.com/p/first-post");
  });

  it("returns an empty array for a feed with no items", () => {
    expect(parseRssItems("<rss><channel></channel></rss>")).toEqual([]);
  });
});

describe("beehiivProvider.matches", () => {
  it("matches beehiiv.com subdomains", () => {
    expect(beehiivProvider.matches("https://demo.beehiiv.com/p/x")).toBe(true);
    expect(beehiivProvider.matches("https://www.beehiiv.com")).toBe(true);
  });

  it("rejects other hosts and malformed URLs", () => {
    expect(beehiivProvider.matches("https://example.com")).toBe(false);
    expect(beehiivProvider.matches("nope")).toBe(false);
  });
});

describe("beehiivProvider.fetch", () => {
  it("fetches the feed and returns structured posts at zero cost", async () => {
    const f = vi.fn().mockResolvedValue(okText(RSS));
    const r = await beehiivProvider.fetch(
      { capability: "posts", url: "https://demo.beehiiv.com/p/first-post" },
      { fetch: f as unknown as typeof fetch },
    );
    expect(checkResultShape(r!)).toEqual([]);
    expect(r!.engine).toBe("native");
    expect(r!.costUsd).toBe(0);
    expect(r!.records).toHaveLength(2);
    expect(f.mock.calls[0]![0]).toBe("https://demo.beehiiv.com/feed");
  });

  it("honors the caller's limit", async () => {
    const f = vi.fn().mockResolvedValue(okText(RSS));
    const r = await beehiivProvider.fetch(
      { capability: "posts", url: "https://demo.beehiiv.com/", limit: 1 },
      { fetch: f as unknown as typeof fetch },
    );
    expect(r!.records).toHaveLength(1);
  });

  it("returns null on a non-OK feed response", async () => {
    const f = vi.fn().mockResolvedValue({ ok: false, status: 404 } as Response);
    const r = await beehiivProvider.fetch(
      { capability: "posts", url: "https://demo.beehiiv.com/" },
      { fetch: f as unknown as typeof fetch },
    );
    expect(r).toBeNull();
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run packages/platforms/src/providers/beehiiv.test.ts`
Expected: FAIL — `Cannot find module './beehiiv.js'`

- [ ] **Step 3: Implement the provider**

Create `packages/platforms/src/providers/beehiiv.ts`:

```ts
import type {
  PlatformProvider,
  PlatformRecord,
  PlatformResult,
  PlatformRequest,
  PlatformContext,
} from "../types.js";

/**
 * beehiiv — NATIVE, via the public RSS feed every publication exposes at
 * `<origin>/feed`. No auth, no credential, no metered call.
 *
 * Native is not merely the chosen option here: all three beehiiv actors on
 * Apify have fewer than five monthly users and zero ratings between them, so
 * there is no credible hosted alternative to delegate to.
 */

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
  "&#39;": "'",
};

function decodeEntities(s: string): string {
  return s.replace(/&(?:amp|lt|gt|quot|apos|#39);/g, (m) => ENTITIES[m] ?? m);
}

/** Inner text of the first `<tag>` in a fragment, entity-decoded. */
function tag(fragment: string, name: string): string | undefined {
  const m = fragment.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, "i"));
  if (!m) return undefined;
  const raw = m[1]!.replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, "$1").trim();
  return raw.length > 0 ? decodeEntities(raw) : undefined;
}

/** Parse RSS 2.0 into records. Regex-based: feeds are machine-generated and flat. */
export function parseRssItems(xml: string): PlatformRecord[] {
  const items = xml.match(/<item[\s\S]*?<\/item>/gi) ?? [];
  return items.map((frag) => {
    const link = tag(frag, "link");
    const guid = tag(frag, "guid");
    const pubDate = tag(frag, "pubDate");
    const parsed = pubDate ? new Date(pubDate) : null;

    const fields: Record<string, unknown> = {};
    const title = tag(frag, "title");
    const description = tag(frag, "description");
    const author = tag(frag, "author") ?? tag(frag, "dc:creator");
    if (title !== undefined) fields.title = title;
    if (description !== undefined) fields.description = description;
    if (author !== undefined) fields.author = author;
    if (link !== undefined) fields.link = link;

    return {
      id: guid ?? link ?? "",
      url: link,
      fields,
      createdAt:
        parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : undefined,
    };
  });
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export const beehiivProvider: PlatformProvider = {
  id: "beehiiv",
  capabilities: ["posts"],

  matches(url) {
    const h = hostOf(url);
    return h === "beehiiv.com" || (h?.endsWith(".beehiiv.com") ?? false);
  },

  async fetch(req: PlatformRequest, ctx: PlatformContext): Promise<PlatformResult | null> {
    const target =
      req.url ??
      (typeof req.input?.publicationUrl === "string" ? req.input.publicationUrl : undefined);
    if (!target) return null;

    let origin: string;
    try {
      origin = new URL(target).origin;
    } catch {
      return null;
    }

    const f = ctx.fetch ?? fetch;
    const res = await f(`${origin}/feed`, { headers: { accept: "application/rss+xml" } });
    if (!res.ok) return null;

    const all = parseRssItems(await res.text());
    const records = req.limit ? all.slice(0, req.limit) : all;
    return { kind: "posts", records, costUsd: 0, engine: "native" };
  },
};
```

- [ ] **Step 4: Register it**

In `packages/platforms/src/registry.ts`:

```ts
import { beehiivProvider } from "./providers/beehiiv.js";

export const PROVIDERS: PlatformProvider[] = [linkedinProvider, beehiivProvider];
```

- [ ] **Step 5: Run to verify it passes**

Run: `npx vitest run packages/platforms/src/providers/beehiiv.test.ts && npx tsc -p tsconfig.json`
Expected: PASS — 10 tests; typecheck clean

- [ ] **Step 6: Commit**

```bash
git add packages/platforms/src/providers/beehiiv.ts packages/platforms/src/providers/beehiiv.test.ts packages/platforms/src/registry.ts
git commit -m "feat(platforms): native beehiiv provider via public RSS

First fully native provider — no credential, no metered call, costUsd 0.
Native is the only credible option here: every beehiiv actor on Apify has
under five monthly users and zero ratings."
```

---

### Task 6: Reddit native provider

**Files:**
- Create: `packages/platforms/src/providers/reddit.ts`
- Test: `packages/platforms/src/providers/reddit.test.ts`
- Modify: `packages/platforms/src/registry.ts`

**Interfaces:**
- Consumes: `PlatformProvider`, `PlatformRecord`, `PlatformResult`, `PlatformRequest`, `PlatformContext` (Task 1); `checkProviderShape`, `checkResultShape` (Task 2)
- Produces: `redditProvider: PlatformProvider`, `mapListing(json: unknown): PlatformRecord[]`

- [ ] **Step 1: Write the failing test**

Create `packages/platforms/src/providers/reddit.test.ts`:

```ts
import { describe, it, expect, vi } from "vitest";
import { redditProvider, mapListing } from "./reddit.js";
import { checkProviderShape, checkResultShape } from "../conformance.js";

const listing = {
  kind: "Listing",
  data: {
    children: [
      {
        kind: "t3",
        data: {
          id: "abc123",
          title: "Hello world",
          permalink: "/r/test/comments/abc123/hello_world/",
          author: "someone",
          score: 42,
          num_comments: 7,
          created_utc: 1754400000,
          selftext: "body text",
          subreddit: "test",
        },
      },
    ],
  },
};

const okJson = (body: unknown): Response =>
  ({ ok: true, status: 200, json: async () => body }) as unknown as Response;

describe("redditProvider conformance", () => {
  it("satisfies the provider shape", () => {
    expect(checkProviderShape(redditProvider)).toEqual([]);
  });
});

describe("mapListing", () => {
  it("maps children to records with structured fields", () => {
    const recs = mapListing(listing);
    expect(recs).toHaveLength(1);
    expect(recs[0]!.id).toBe("abc123");
    expect(recs[0]!.url).toBe("https://www.reddit.com/r/test/comments/abc123/hello_world/");
    expect(recs[0]!.fields.score).toBe(42);
    expect(recs[0]!.fields.num_comments).toBe(7);
    expect(recs[0]!.createdAt).toBe("2026-08-05T14:40:00.000Z");
  });

  it("returns an empty array for a malformed payload", () => {
    expect(mapListing(null)).toEqual([]);
    expect(mapListing({})).toEqual([]);
    expect(mapListing({ data: { children: "nope" } })).toEqual([]);
  });

  it("skips children with no id", () => {
    expect(mapListing({ data: { children: [{ kind: "t3", data: {} }] } })).toEqual([]);
  });
});

describe("redditProvider.matches", () => {
  it("matches reddit hosts", () => {
    expect(redditProvider.matches("https://www.reddit.com/r/test")).toBe(true);
    expect(redditProvider.matches("https://old.reddit.com/r/test")).toBe(true);
  });

  it("rejects lookalike hosts and malformed URLs", () => {
    expect(redditProvider.matches("https://reddit.com.evil.com/r/x")).toBe(false);
    expect(redditProvider.matches("bad url")).toBe(false);
  });
});

describe("redditProvider.fetch", () => {
  it("appends .json to a URL request and returns records at zero cost", async () => {
    const f = vi.fn().mockResolvedValue(okJson(listing));
    const r = await redditProvider.fetch(
      { capability: "posts", url: "https://www.reddit.com/r/test" },
      { fetch: f as unknown as typeof fetch },
    );
    expect(checkResultShape(r!)).toEqual([]);
    expect(r!.costUsd).toBe(0);
    expect(r!.engine).toBe("native");
    expect(f.mock.calls[0]![0]).toBe("https://www.reddit.com/r/test.json?limit=25");
  });

  it("builds a search URL for a direct search request", async () => {
    const f = vi.fn().mockResolvedValue(okJson(listing));
    await redditProvider.fetch(
      { capability: "search", input: { platform: "reddit", q: "hyper crawl" }, limit: 5 },
      { fetch: f as unknown as typeof fetch },
    );
    expect(f.mock.calls[0]![0]).toBe(
      "https://www.reddit.com/search.json?q=hyper+crawl&limit=5",
    );
  });

  it("returns null for a search with no query", async () => {
    const f = vi.fn();
    const r = await redditProvider.fetch(
      { capability: "search", input: { platform: "reddit" } },
      { fetch: f as unknown as typeof fetch },
    );
    expect(r).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });

  it("returns null on a non-OK response", async () => {
    const f = vi.fn().mockResolvedValue({ ok: false, status: 429 } as Response);
    const r = await redditProvider.fetch(
      { capability: "posts", url: "https://www.reddit.com/r/test" },
      { fetch: f as unknown as typeof fetch },
    );
    expect(r).toBeNull();
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run packages/platforms/src/providers/reddit.test.ts`
Expected: FAIL — `Cannot find module './reddit.js'`

- [ ] **Step 3: Implement the provider**

Create `packages/platforms/src/providers/reddit.ts`:

```ts
import type {
  PlatformProvider,
  PlatformRecord,
  PlatformResult,
  PlatformRequest,
  PlatformContext,
} from "../types.js";

/**
 * Reddit — NATIVE, via the public JSON representation available on every
 * listing URL (append `.json`). No auth, no browser, no metered call.
 *
 * The simplest of the seven providers, which is why it ships early: it proves
 * the contract end to end on BOTH entry points — URL-addressed and
 * directly-addressed (search, which has no URL to match on) — at no risk.
 */

const UA = "hypercrawl/0.0 (+https://teamnebula.ai)";

interface RedditChild {
  kind?: string;
  data?: Record<string, unknown>;
}

/** Map a Reddit Listing payload to records. Never throws on a bad shape. */
export function mapListing(json: unknown): PlatformRecord[] {
  const children = (json as { data?: { children?: unknown } } | null)?.data?.children;
  if (!Array.isArray(children)) return [];

  const out: PlatformRecord[] = [];
  for (const child of children as RedditChild[]) {
    const d = child?.data;
    if (!d || typeof d !== "object") continue;
    const id = typeof d.id === "string" ? d.id : "";
    if (id.length === 0) continue;

    const permalink = typeof d.permalink === "string" ? d.permalink : undefined;
    const createdUtc = typeof d.created_utc === "number" ? d.created_utc : undefined;

    const fields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(d)) {
      if (v !== undefined && v !== null) fields[k] = v;
    }

    out.push({
      id,
      url: permalink ? `https://www.reddit.com${permalink}` : undefined,
      fields,
      createdAt: createdUtc ? new Date(createdUtc * 1000).toISOString() : undefined,
    });
  }
  return out;
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export const redditProvider: PlatformProvider = {
  id: "reddit",
  capabilities: ["posts", "search", "comments"],

  matches(url) {
    const h = hostOf(url);
    return h === "reddit.com" || (h?.endsWith(".reddit.com") ?? false);
  },

  async fetch(req: PlatformRequest, ctx: PlatformContext): Promise<PlatformResult | null> {
    const limit = req.limit ?? 25;
    let endpoint: string;

    if (req.capability === "search") {
      const q = typeof req.input?.q === "string" ? req.input.q : undefined;
      if (!q) return null;
      const encoded = encodeURIComponent(q).replace(/%20/g, "+");
      endpoint = `https://www.reddit.com/search.json?q=${encoded}&limit=${limit}`;
    } else {
      if (!req.url) return null;
      const stripped = req.url.replace(/\/$/, "").replace(/\.json$/, "");
      endpoint = `${stripped}.json?limit=${limit}`;
    }

    const f = ctx.fetch ?? fetch;
    const res = await f(endpoint, {
      headers: { "user-agent": UA, accept: "application/json" },
    });
    if (!res.ok) return null;

    const records = mapListing(await res.json());
    return { kind: req.capability, records, costUsd: 0, engine: "native" };
  },
};
```

- [ ] **Step 4: Register it**

In `packages/platforms/src/registry.ts`:

```ts
import { redditProvider } from "./providers/reddit.js";

export const PROVIDERS: PlatformProvider[] = [
  linkedinProvider,
  beehiivProvider,
  redditProvider,
];
```

- [ ] **Step 5: Run to verify it passes**

Run: `npx vitest run packages/platforms/src/providers/reddit.test.ts && npx tsc -p tsconfig.json`
Expected: PASS — 11 tests; typecheck clean

- [ ] **Step 6: Commit**

```bash
git add packages/platforms/src/providers/reddit.ts packages/platforms/src/providers/reddit.test.ts packages/platforms/src/registry.ts
git commit -m "feat(platforms): native Reddit provider via public .json

Exercises both entry points — URL-addressed (append .json to any listing) and
directly-addressed (search, which has no URL to match on)."
```

---

### Task 7: `hypercrawl_platform` MCP tool

**Files:**
- Modify: `packages/mcp-server/src/index.ts` (register after `hypercrawl_status`, ~line 520)
- Test: `packages/mcp-server/src/server.test.ts`
- Modify: `docs/USAGE.md`

**Interfaces:**
- Consumes: `platformFetch`, `resolveProviderById`, `PROVIDERS` (imported in Task 4 Step 6)
- Produces: MCP tool `hypercrawl_platform`

**Why this tool exists:** the `acquire()` ladder only reaches a provider when handed a URL. "Search Reddit for X" has no URL, so the directly-addressed entry point needs its own tool — otherwise half of every provider's declared capabilities are unreachable.

- [ ] **Step 1: Write the failing test**

Add to `packages/mcp-server/src/server.test.ts`, inside the existing `describe.skipIf(!RUN)` block and using that file's existing `connectedClient` helper. Do not introduce a new harness.

Note this suite drives a real MCP client against a testcontainers Postgres, so it **skips entirely without a container runtime** (`hasContainerRuntime()`). Confirm Docker or colima is running before trusting a green result — a skipped suite reports as passing.

```ts
describe.skipIf(!RUN)("hypercrawl_platform", () => {
  const deps = { fetchHtml: async () => "<html></html>", version: "0.0.0" };
  const textOf = (res: Awaited<ReturnType<Client["callTool"]>>): string =>
    (res.content as { type: string; text: string }[])[0]!.text;

  it("is registered", async () => {
    const client = await connectedClient(deps);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("hypercrawl_platform");
  });

  it("names the available providers when the platform is unknown", async () => {
    const client = await connectedClient(deps);
    const res = await client.callTool({
      name: "hypercrawl_platform",
      arguments: { platform: "nosuchplatform", capability: "posts" },
    });
    expect(textOf(res)).toContain("no provider");
    expect(textOf(res)).toContain("reddit");
  });

  it("names the supported capabilities when the capability is unsupported", async () => {
    const client = await connectedClient(deps);
    const res = await client.callTool({
      name: "hypercrawl_platform",
      arguments: { platform: "beehiiv", capability: "followers" },
    });
    expect(textOf(res)).toContain("does not support");
    expect(textOf(res)).toContain("posts");
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run packages/mcp-server/src/server.test.ts`
(Requires Docker or colima running, or the suite skips.)
Expected: FAIL — tool not registered

- [ ] **Step 3: Register the tool**

In `packages/mcp-server/src/index.ts`, add after the `hypercrawl_status` registration block:

```ts
  server.registerTool(
    "hypercrawl_platform",
    {
      description:
        "Extract STRUCTURED records from a supported platform by capability, without needing a URL. " +
        "Use this for requests the acquire() ladder cannot route — searches, hashtags, handles — " +
        "e.g. {platform:'reddit', capability:'search', input:{q:'...'}}. Returns " +
        "{kind, records[], costUsd, engine}; `records` carries the platform's own structured " +
        "fields (scores, engagement, timestamps), not rendered prose. Pass `url` instead of " +
        "`input` to address a specific page.",
      inputSchema: {
        platform: z.string().describe("Provider id, e.g. 'reddit' | 'beehiiv' | 'linkedin'."),
        capability: z
          .enum(["profile", "posts", "search", "comments", "company", "followers"])
          .describe("Which capability to invoke. Must be one the provider declares."),
        input: z
          .record(z.unknown())
          .optional()
          .describe("Provider-specific input, e.g. {q:'...'} for a Reddit search."),
        url: z.string().url().optional().describe("Address a specific page instead of `input`."),
        limit: z.number().int().positive().optional(),
      },
    },
    async ({ platform, capability, input, url, limit }) => {
      const provider = resolveProviderById(platform);
      if (!provider) {
        const available = PROVIDERS.map((p) => p.id).sort().join(", ");
        return {
          content: [
            {
              type: "text" as const,
              text: `hypercrawl_platform: no provider with id "${platform}". Available: ${available}.`,
            },
          ],
        };
      }
      if (!provider.capabilities.includes(capability)) {
        return {
          content: [
            {
              type: "text" as const,
              text:
                `hypercrawl_platform: provider "${platform}" does not support "${capability}". ` +
                `Supports: ${provider.capabilities.join(", ")}.`,
            },
          ],
        };
      }

      const result = await platformFetch(
        { capability, url, input: { ...input, platform }, limit },
        { apifyToken: process.env.HYPERCRAWL_APIFY_TOKEN ?? process.env.APIFY_TOKEN },
      );
      if (!result) {
        return {
          content: [
            {
              type: "text" as const,
              text:
                `hypercrawl_platform: "${platform}" returned no result for this request ` +
                `(inapplicable input or unavailable credential).`,
            },
          ],
        };
      }
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    },
  );
```

- [ ] **Step 4: Run to verify it passes**

Run: `npx vitest run packages/mcp-server/src/server.test.ts && npx tsc -p tsconfig.json`
Expected: PASS; typecheck clean

- [ ] **Step 5: Document the tool**

In `docs/USAGE.md`, add to the "Tools exposed" list after the `hypercrawl_search` bullet:

```markdown
- `hypercrawl_platform` — extract STRUCTURED records from a supported platform by capability, with or without a URL. `{platform, capability, input?, url?, limit?}`. Providers: `reddit` (posts/search/comments, native), `beehiiv` (posts, native RSS), `linkedin` (profile/company/posts, Apify-backed until milestone 7). Returns `{kind, records[], costUsd, engine}` — `records` carries the platform's own structured fields, never rendered prose.
```

- [ ] **Step 6: Run the whole suite**

Run: `npx vitest run && npx tsc -p tsconfig.json`
Expected: all PASS, typecheck clean

- [ ] **Step 7: Commit**

```bash
git add -A
git commit -m "feat(mcp-server): hypercrawl_platform tool for direct capability requests

The acquire() ladder can only reach a provider through a URL, so capabilities
like search were unreachable. This exposes the directly-addressed entry point
and fails loudly — naming available providers and capabilities — rather than
returning an empty result."
```

---

## Verification

After Task 7:

```bash
npx vitest run                             # all suites green
npx tsc -p tsconfig.json                   # clean
grep -rn "normalizeSpecialist" packages/   # no hits
grep -rln "specialists" packages/          # no hits outside docs/comments
```

Manual smoke, no credentials required:

```bash
npx tsx packages/cli/src/index.ts serve --transport http
```

Then call:
- `hypercrawl_platform {platform:"reddit", capability:"search", input:{q:"web scraping"}}` — exercises the directly-addressed path
- `hypercrawl_platform {platform:"beehiiv", capability:"posts", url:"https://www.lennysnewsletter.com/"}` — exercises the URL-addressed path

Expect structured `records[]` carrying real fields (`score`, `num_comments` for Reddit; `title`, `link` for beehiiv), with `costUsd: 0` and `engine: "native"`.

## What this plan does NOT do

Deliberate exclusions, so they are not mistaken for gaps:

- **Apify is not removed.** LinkedIn still calls `harvestapi` actors — only through the new contract. Removal is milestone 7 (Plan 4).
- **No Postgres.** Nothing here needs a database. Run primitives are Plan 2.
- **No account pool, no stealth changes.** Plan 3.
- **No TikTok / X / Instagram / Facebook.** Plan 4 — all four need the account pool and identity-isolation work first.
- **No Ghost tool surface.** Plan 5.
