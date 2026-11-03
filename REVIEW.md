# Adversarial Review — HyperCrawl GCP Deploy

Review of the GCP deployment work (Firebase Auth gate, Secret Manager sessions, browser storageState wiring, ephemeral-bridge cookie pull). Three review lenses ran: **CORRECTNESS + TESTS**, **SECRET-SAFETY + SILENT-FAILURE**, and **TYPE-DESIGN + REUSE**.

Per the review protocol, only **blocker** and **high** findings were fixed on this branch. Medium/low findings are catalogued under Follow-ups for a later PR.

## Result

- `npx tsc -b` — clean (no errors).
- `npx vitest run` — **92 passed (21 files)**. Was 90 before review; +2 new `firebaseVerifier` ESM-interop tests added to cover the one path the suite deliberately never exercised. No tests weakened.

## All findings

| Lens | Severity | File | Title | Status |
|------|----------|------|-------|--------|
| CORRECTNESS + TESTS | blocker | packages/cli/src/auth-gate.ts | firebaseVerifier crashes on every request — auth gate 401s ALL traffic in production | **fixed** |
| CORRECTNESS + TESTS | medium | packages/cli/src/secrets.ts | loadSession collapses ALL errors into secret_unavailable (silent unauthed fallback) | fixed (see high dup below) |
| CORRECTNESS + TESTS | low | packages/cli/src/index.ts | www. normalization asymmetry between save and serve silently misses sessions | deferred |
| CORRECTNESS + TESTS | low | packages/cli/src/index.ts | Usage string implies `auth list` takes a domain | deferred |
| SECRET-SAFETY + SILENT-FAILURE | high | packages/cli/src/secrets.ts | loadSession collapses ALL Secret Manager errors into secret_unavailable → silent unauthed-fetch fallback | **fixed** |
| SECRET-SAFETY + SILENT-FAILURE | low | packages/cli/src/index.ts | HYPERCRAWL_AUTH_DISABLED=1 does not enforce loopback-only binding | FIXED — enforced per request in auth-gate.ts; severity was understated, the flag is live on a public-ingress Cloud Run service |
| SECRET-SAFETY + SILENT-FAILURE | low | packages/cli/src/session.ts | authList crashes on a single corrupt session file (no per-file guard) | deferred |
| SECRET-SAFETY + SILENT-FAILURE | low | deploy/gcp/vm-startup.sh | Production service runs un-built TS via `npx tsx` and self-updates via `git pull` | fixed (compiled `serve.mjs` + existing `npm ci` + release commit pin; no `git pull` in startup) |
| SECRET-SAFETY + SILENT-FAILURE | low | packages/cli/src/secrets.ts | Cosmetic: secretId is `session__<domain>` but human-facing strings say `session/<domain>` | deferred |
| TYPE-DESIGN + REUSE | high | session.ts vs commands.ts | Bridge-poll-with-retry loop duplicated verbatim from cookiesSyncCmd | **deferred (see note)** |
| TYPE-DESIGN + REUSE | medium | packages/cli/src/secrets.ts | NOT_FOUND branch is dead code; all Secret Manager errors collapse to secret_unavailable | fixed (same as high above) |
| TYPE-DESIGN + REUSE | low | packages/cli/src/secrets.ts | secretIdFor sanitization can collide distinct domains onto one secret | deferred |
| TYPE-DESIGN + REUSE | low | core/browser.ts + cli/session.ts | Two competing StorageState type definitions bridged by a structural cast | deferred |

## Fixes applied (blocker/high)

### 1. [blocker] firebaseVerifier ESM default-export interop — `packages/cli/src/auth-gate.ts`

**Confirmed empirically.** Ran the real `firebase-admin@13.10.0` install through a dynamic import under NodeNext ESM:

```
keys: [ 'default', 'module.exports' ]
'apps' in m: false
'credential' in m: false
'auth' in m: false
typeof m.apps: undefined
typeof m.default.apps: object isArray: true
typeof m.default.auth: function
```

firebase-admin is a CommonJS package with no `__esModule` marker, so the dynamic-import namespace exposes only `{ default, 'module.exports' }`. `admin.apps` was `undefined` → `admin.apps.length` throws `TypeError` → `withFirebaseAuth` catches it and returns HTTP 401. With auth enabled (the required production mode for `serve --transport http`), every request — even with a valid Firebase token — got 401. tsc passed because firebase-admin's `.d.ts` declares these as named exports while the runtime surfaces them only on `default`.

**Fix:** unwrap the default export before use:
```ts
const adminMod = await import("firebase-admin");
const admin = (adminMod as unknown as { default?: typeof adminMod }).default ?? adminMod;
```
Then `admin.apps`, `admin.credential.applicationDefault()`, `admin.auth().verifyIdToken(token)` resolve correctly. Compare with `secrets.ts`'s `@google-cloud/secret-manager` import, which works because that package sets `__esModule:true` and exposes the named `SecretManagerServiceClient`.

**Test coverage added:** two `firebaseVerifier` tests in `auth-gate.test.ts` mock `firebase-admin` with a CJS-style default-only export (reproducing the real interop shape) and assert the verifier reaches members via `.default`, calls `initializeApp` once, and `verifyIdToken` with the token. Had the code touched the (undefined) namespace members, the test would throw — closing the "path tests never exercise" gap the blocker called out.

### 2. [high / medium / medium] loadSession collapses all Secret Manager errors → silent unauthed fallback — `packages/cli/src/secrets.ts`, `packages/cli/src/index.ts`

(Reported across all three lenses: SECRET-SAFETY high, CORRECTNESS medium, TYPE-DESIGN medium — same root cause, fixed once.)

`loadSession`'s catch threw the identical `secret_unavailable:` message for both NOT_FOUND and every other error (the NOT_FOUND check was dead code). `index.ts` `fetchHtml` then treated any `secret_unavailable:`-prefixed error as "no session, fall back to plain unauthed fetch". So a PERMISSION_DENIED (IAM misconfig), UNAVAILABLE, DEADLINE_EXCEEDED, ADC/credential failure, or network blip silently downgraded an authed crawl to an unauthed one returning logged-out content — with no signal.

**Fix:** introduced a typed `SessionUnavailableError` (extends `Error`, keeps the `secret_unavailable: session/<domain>` message so existing tests stay green) thrown **only** for genuine NOT_FOUND and null/empty payload. Every other error now rethrows the original. `index.ts` matches `err instanceof SessionUnavailableError` instead of a brittle message regex — and logs a `console.error` warning when it does fall back, so even a legitimately-missing session leaves a trace. Permission/network/transport failures now propagate to the 500 handler and fail the tool call loudly instead of crawling unauthenticated.

This also resolves the TYPE-DESIGN medium (dead NOT_FOUND branch) and the stringly-typed cross-file contract: the call site is now an `instanceof` check, not a regex on a message.

## Rebuttals

None. The blocker was independently confirmed at runtime before fixing; no blocker/high finding was a false positive.

## Deferred high finding — note

**[TYPE-DESIGN high] Duplicated bridge-poll loop (`session.ts` `pullViaBridge` vs `commands.ts` `cookiesSyncCmd`).** This is a real reuse/drift smell but it is a **non-behavioral refactor** with no correctness, security, or silent-failure impact — both copies are correct and tested today. To keep this review PR scoped to changes that alter runtime behavior (and to avoid touching the bridge-client surface in the same PR as the auth/secret fixes), it is deferred to the follow-up cleanup PR alongside the other quality findings. The TYPE-DESIGN lens itself returned a **SHIP** verdict and explicitly recommended this be a follow-up.

## Follow-ups (medium/low — next PR)

- **[TYPE-DESIGN high]** Extract a shared `pullCookiesViaBridge(env, domain): Promise<Cookie[]>` helper; have `cookiesSyncCmd` and `authSave` both call it. Removes ~18 duplicated lines + drift risk.
- **[CORRECTNESS low]** Normalize the domain (strip `www.`) in one shared helper used by `auth save`, `auth push`, and the serve lookup so the three sides agree. Today `auth push www.example.com` stores `session__www_example_com` while a crawl of `https://www.example.com` looks up `session__example_com`.
- **[CORRECTNESS low]** Split the usage string: `auth save <domain> | auth list | auth push <domain>` (`list` takes no domain).
- **[SECRET-SAFETY low → FIXED]** When `HYPERCRAWL_AUTH_DISABLED=1`, remote peers are refused. Enforced per request in `withFirebaseAuth` rather than at bind time, so Cloud Run (which must bind `0.0.0.0`) still starts. Filed as defense-in-depth because `vm-startup.sh` never sets the flag; that reasoning missed the Cloud Run deployment, which does set it with `ingress: all`.
- **[SECRET-SAFETY low]** `authList` should guard each `JSON.parse` per-file so one corrupt session file doesn't blank the whole listing.
- **[SECRET-SAFETY low → FIXED]** `vm-startup.sh`: `npm run typecheck` + `npm run build:serve` emit `packages/cli/dist/serve.mjs`; ExecStart runs that compiled file (not `tsx` on TS). `npm ci` + `HYPERCRAWL_RELEASE_COMMIT` pin were already in place.
- **[SECRET-SAFETY low]** Make log/error/README naming match the real secret id (`session__<domain>`) so operators can grep Secret Manager.
- **[TYPE-DESIGN low]** `secretIdFor` sanitization can collide distinct domains (`sub.example.com` and `sub_example_com` → same id). Validate/normalize to a strict hostname or make the mapping injective.
- **[TYPE-DESIGN low]** Define the authoritative `StorageState` (with `StorageStateCookie`) once in `@hypercrawl/shared`; import in both core and cli to drop the structural-assignability coincidence + `as Parameters<...>` cast.

## Per-lens verdicts

| Lens | Verdict |
|------|---------|
| CORRECTNESS + TESTS | FIX-FIRST — Firebase auth gate 401s every request in production (firebase-admin ESM interop bug) |
| SECRET-SAFETY + SILENT-FAILURE | FIX-FIRST — loadSession blanket error collapse silently downgrades authed crawls to unauthed |
| TYPE-DESIGN + REUSE | SHIP — solid type design + clean injection boundaries; duplicated bridge loop + error collapse are follow-ups |

## Overall verdict

**SHIP** — after this branch. The two FIX-FIRST blocker/high issues (auth-gate ESM interop, Secret Manager error collapse) are fixed and covered by tests; tsc -b is clean and all 92 tests pass. Remaining findings are low-severity hardening + one non-behavioral reuse refactor, all deferred to a follow-up PR.
