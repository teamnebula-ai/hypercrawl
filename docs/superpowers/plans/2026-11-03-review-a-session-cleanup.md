# REVIEW-A Session Cleanup Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Land the safe REVIEW.md follow-ups: shared bridge cookie pull, auth usage string, per-row corrupt session listing, and `session__` human naming.

**Architecture:** Reuse the existing `pullCookiesViaBridge` / `pullViaBridge` path from `session.ts` inside `cookiesSyncCmd`, harden `SessionStore.getSessions` so one bad ciphertext cannot poison a list, and align operator-facing strings with the real Secret Manager id prefix `session__`.

**Tech Stack:** TypeScript monorepo, Vitest, `@hypercrawl/cli`, `@hypercrawl/registry`, existing bridge WS server.

**Spec:** `docs/superpowers/specs/2026-11-03-hypercrawl-multi-fix-design.md` Track 1.

## Global Constraints

- No deploy/`vm-startup` changes (REVIEW-D is later).
- No domain-normalize / `secretIdFor` injectivity changes (REVIEW-B).
- No StorageState type move (REVIEW-C).
- Preserve LinkedIn refusal on cookie pull/sync.
- Preserve `cookiesSyncCmd` injectable `pullCookies` for tests.
- `pullViaBridge` must pass both `cfg.wsPort` and `cfg.wsHost` (today sync uses host; save path must not regress hosted bind).

---

### Task 1: Wire `cookiesSyncCmd` through `pullCookiesViaBridge`

**Files:**
- Modify: `packages/cli/src/session.ts` (`pullViaBridge` / `pullCookiesViaBridge`)
- Modify: `packages/cli/src/commands.ts` (`cookiesSyncCmd`)
- Test: `packages/cli/src/commands.test.ts`
- Test: `packages/cli/src/linkedin-session-policy.test.ts` (must stay green)

**Interfaces:**
- Consumes: `pullCookiesViaBridge(env, domain): Promise<Cookie[]>`
- Produces: `cookiesSyncCmd` production path calls that helper; no duplicated poll loop

- [ ] **Step 1: Write failing test that production sync uses the shared helper semantics**

In `packages/cli/src/commands.test.ts`, add a test that injects `pullCookies` (existing) remains, and add a unit-level expectation document in `session` tests if needed. Prefer extending `commands.test.ts`:

```ts
it("returns cookies as JSON via injected pullCookies", async () => {
  // existing — keep
});

it("LinkedIn domains are refused before any pull", async () => {
  await expect(
    cookiesSyncCmd({}, "www.linkedin.com", {
      pullCookies: async () => [{ name: "x", value: "y", domain: ".linkedin.com", path: "/" }],
    }),
  ).rejects.toThrow(/Chrome|Collector|LinkedIn/i);
});
```

Also ensure `pullViaBridge` accepts `wsHost` by adding a focused test in a new or existing session unit file that mocks `startBridgeServer` — if mocking is heavy, verify by code review that `startBridgeServer({ port: cfg.wsPort, host: cfg.wsHost, handlers: {} })` is used.

- [ ] **Step 2: Update `pullViaBridge` to pass `host: cfg.wsHost`**

```ts
async function pullViaBridge(env: Env, domain: string): Promise<Cookie[]> {
  const cfg = loadConfig(env);
  const bridge = await startBridgeServer({ port: cfg.wsPort, host: cfg.wsHost, handlers: {} });
  // ... existing retry loop and hosted error message unchanged ...
}
```

- [ ] **Step 3: Replace duplicated loop in `cookiesSyncCmd`**

```ts
import { pullCookiesViaBridge } from "./session.js";

export async function cookiesSyncCmd(env: Env, domain: string, opts: CookiesOpts = {}): Promise<string> {
  if (isLinkedInDomain(domain)) throw new Error(LINKEDIN_PROFILE_REQUIRED);
  const pull = opts.pullCookies ?? ((d: string) => pullCookiesViaBridge(env, d));
  const cookies = await pull(domain);
  assertNoLinkedInStorageState({ cookies });
  return JSON.stringify({ domain, count: cookies.length, cookies }, null, 2);
}
```

Remove unused `startBridgeServer` / `loadConfig` imports from `commands.ts` if they become unused (keep if other commands still need them).

- [ ] **Step 4: Run tests**

```bash
npx vitest run packages/cli/src/commands.test.ts packages/cli/src/linkedin-session-policy.test.ts packages/cli/src/session.test.ts
```

Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/cli/src/session.ts packages/cli/src/commands.ts packages/cli/src/commands.test.ts
git commit -m "refactor(cli): route cookies sync through pullCookiesViaBridge"
```

---

### Task 2: Fix auth catch-all usage string

**Files:**
- Modify: `packages/cli/src/index.ts` (~line 198)
- Test: add/adjust a small CLI parse test if one exists; otherwise a focused assertion via exporting or documenting the thrown string in an existing args test

- [ ] **Step 1: Write failing expectation**

Search for tests that assert the usage string. If none, add to a lightweight test file or extend an existing CLI entry test:

```ts
expect(() => { throw new Error("usage: hypercrawl auth <save|list|push> <domain> | token"); })
  // replace after fix — the production throw must become:
  // "usage: hypercrawl auth save <domain> | auth list | auth push <domain> | auth token"
```

- [ ] **Step 2: Change the throw in `index.ts`**

```ts
throw new Error("usage: hypercrawl auth save <domain> | auth list | auth push <domain> | auth token");
```

Keep the `auth push` missing-domain message as `usage: hypercrawl auth push <domain>`.

- [ ] **Step 3: Run any CLI tests touching auth usage; commit**

```bash
npx vitest run packages/cli/src --testPathPattern 'auth|args|index' 2>/dev/null || npx vitest run packages/cli/src/args.test.ts packages/cli/src/session.test.ts
git add packages/cli/src/index.ts
git commit -m "fix(cli): clarify auth list takes no domain in usage string"
```

---

### Task 3: Per-row corrupt session decrypt guard

**Files:**
- Modify: `packages/registry/src/sessions.ts` (`getSessions`)
- Test: `packages/registry/src/sessions.test.ts`

**Interfaces:**
- Consumes: `decryptJson<StorageState>(blob)`
- Produces: `getSessions` skips rows that throw on decrypt; returns remaining valid `SavedSession[]`

- [ ] **Step 1: Write failing test**

In `sessions.test.ts`, insert a raw ciphertext row (or corrupt an existing encrypted blob in DB) and assert:

```ts
it("skips a corrupt ciphertext row instead of failing the whole domain list", async () => {
  process.env.SESSION_ENC_KEY = KEY_A;
  await store.putSession("local", "mix.example.com", state("good"), undefined, "ok");
  // Insert a second row with garbage ciphertext for the same tenant/domain
  // via direct drizzle insert into sessions table with invalid blob bytes.
  const rows = await store.getSessions("local", "mix.example.com");
  expect(rows.map((r) => r.account)).toEqual(["ok"]);
  expect(tokenOf(rows[0]!.state)).toBe("good");
});
```

Use the same insert helpers other registry tests use for direct DB writes.

- [ ] **Step 2: Run test — expect FAIL** (throws from `decryptJson`)

```bash
npx vitest run packages/registry/src/sessions.test.ts -t "corrupt"
```

- [ ] **Step 3: Implement skip-on-decrypt-failure**

```ts
const out: SavedSession[] = [];
for (const { blob, ...meta } of rows) {
  try {
    out.push({ ...meta, state: decryptJson<StorageState>(blob) });
  } catch {
    // One bad row must not blank sibling accounts for this domain.
  }
}
if (out.length > 0) return out;
// continue candidate loop if all rows for this candidate failed
```

- [ ] **Step 4: Run tests — expect PASS; commit**

```bash
npx vitest run packages/registry/src/sessions.test.ts
git add packages/registry/src/sessions.ts packages/registry/src/sessions.test.ts
git commit -m "fix(registry): skip corrupt session rows in getSessions"
```

---

### Task 4: Align human strings with `session__`

**Files:**
- Modify: `packages/cli/src/secrets.ts` (`SessionUnavailableError`)
- Modify: `packages/cli/src/index.ts` (push log line)
- Modify: `packages/cli/src/secrets.test.ts` (expectations)

- [ ] **Step 1: Update error constructor**

```ts
export class SessionUnavailableError extends Error {
  constructor(domain: string, detail?: string) {
    super("secret_unavailable: session__" + domain.replace(/[^a-zA-Z0-9_-]/g, "_") + (detail ? ` — ${detail}` : ""));
    this.name = "SessionUnavailableError";
  }
}
```

Note: keep message aligned with `secretIdFor(domain)` sanitization so grepping Secret Manager matches the error.

- [ ] **Step 2: Update tests**

```ts
).rejects.toThrow("secret_unavailable: session__example_com");
// and www case → session__www_example_com
```

Check exact `secretIdFor` output for `example.com` → `session__example_com` (dots become underscores).

- [ ] **Step 3: Update push success log**

```ts
console.log(`Pushed session__${result.secretId.replace(/^session__/, "")} -> secret ${result.secretId} version ${result.version}`);
```

Or simpler / clearer:

```ts
console.log(`Pushed ${result.secretId} version ${result.version}`);
```

Prefer the simpler form that prints the real secret id only.

- [ ] **Step 4: Run secrets tests; commit**

```bash
npx vitest run packages/cli/src/secrets.test.ts packages/cli/src/session-resolve.test.ts
git add packages/cli/src/secrets.ts packages/cli/src/secrets.test.ts packages/cli/src/index.ts
git commit -m "fix(cli): align session secret messages with session__ ids"
```

---

### Task 5: Final verification

- [ ] **Step 1: Typecheck and focused suites**

```bash
npx tsc -b
npx vitest run packages/cli/src/commands.test.ts packages/cli/src/secrets.test.ts packages/cli/src/linkedin-session-policy.test.ts packages/registry/src/sessions.test.ts
```

Expected: clean tsc; all listed tests PASS

- [ ] **Step 2: Push branch and open/update PR against `main`**

Title: `fix(cli): REVIEW-A session cleanup (bridge helper, auth usage, corrupt rows, session__ naming)`

Body: link design spec Track 1; list the four items; note REVIEW-B/C/D deferred.

---

## Self-review vs spec Track 1

| Spec item | Task |
|---|---|
| Shared `pullCookiesViaBridge` for sync | Task 1 |
| Usage string `auth list` no domain | Task 2 |
| Per-row corrupt session guard | Task 3 |
| `session__` naming | Task 4 |

Later tracks (video, #230, REVIEW-B/C/D, ENG-1540) are **out of this plan** — separate plans/PRs per the program design.
`}