# HyperCrawl — GCP Cloud Deployment Design

Date: 2026-05-29
Status: Approved (design)
Owner: Shawn Reddy (NEB)
Repo: `teamnebula-ai/hypercrawl` (private)
Supersedes deploy target in: `docs/superpowers/specs/2026-05-27-hypercrawl-design.md` §8 phase 4 (neb-server)

## 1. Summary

Deploy the full HyperCrawl engine — **including authed cookie-pull scraping** — to Google
Cloud instead of neb-server. The engine requires a persistent, resident headful Chrome with a
seeded logged-in profile that stays alive 24/7, which cannot run on serverless (Cloud
Run/Functions/Firebase Hosting). It therefore runs on a **single GCE VM** in a **new dedicated
GCP+Firebase project** (`hypercrawl-neb`), with the HTTP MCP endpoint gated by **Firebase Auth
ID tokens**. Logged-in sessions are authored locally on the Mac and pushed to **GCP Secret
Manager**, which the VM reads at boot and on re-auth.

## 2. Decisions (locked)

- **Compute:** one GCE VM (Debian, e2-medium), persistent disk. Not serverless — the resident
  headful browser is stateful and long-lived. (Inventory 2026-05-29: NEB has *no* existing GCE
  VMs and Compute Engine API is not enabled on any project; all existing infra is serverless
  Cloud Run / Functions / Firebase App Hosting. Nothing existing can host the engine.)
- **Project:** new dedicated `hypercrawl-neb` GCP+Firebase project. Chosen over reusing
  `teamnebula-os` for clean blast-radius on a credential-handling scraping engine.
- **Registry:** SQLite stays on the VM's persistent disk (unchanged). No Firestore.
- **Endpoint gate:** Firebase Auth ID tokens, verified server-side via the Firebase Admin SDK.
- **Session seeding:** local `hypercrawl auth save <domain>` captures the session →
  `hypercrawl auth push <domain>` uploads to Secret Manager → VM reads `session/<domain>` at
  boot and on `auth_required`.

## 3. Reuse vs. new

**Reused unchanged:** the entire engine codebase (`core`, `registry`, `toolgen`, `bridge`,
`mcp-server`, `cli`, `extension`), the Phase-4 HTTP MCP transport (`cli` serve `--transport
http`), and the `deploy/` systemd unit + install style (adapted to a GCE startup script).

**New code (the engineering work):**

1. **`hypercrawl auth save <domain>`** — capture the live logged-in session from the Mac's
   Collector via the existing WS bridge (`cookies.pull`), shape it into a Playwright
   `storageState` object (`{ cookies, origins: [] }`), and write it to
   `<dataDir>/sessions/<domain>.json`. `hypercrawl auth list` enumerates saved sessions
   (domain, cookie count, mtime).
2. **`hypercrawl auth push <domain>`** — read the local session file and upload it to Secret
   Manager as secret `session/<domain>` (create-if-missing, add a new version) in the project
   named by `HYPERCRAWL_GCP_PROJECT`. Secret Manager client is injectable for tests.
3. **VM-side session loader** — `loadSession(domain)` reads the latest `session/<domain>`
   version from Secret Manager and returns the `storageState`. The serve runtime uses it to
   create authed browser contexts. Missing/unreadable secret → typed `secret_unavailable`;
   expired session surfaces as the existing typed `auth_required` (never silent-empty).
4. **Firebase Auth middleware** — wraps the HTTP MCP `node:http` handler. Verifies
   `Authorization: Bearer <Firebase ID token>` via the Firebase Admin SDK before any MCP
   request is processed; missing/invalid/expired → HTTP `401` with a JSON-RPC error body, no
   tool execution. Token verifier is injectable for tests. Gate can be disabled for loopback
   stdio/local dev via an explicit env flag (`HYPERCRAWL_AUTH_DISABLED=1`), never by default.
5. **`core` storageState support** — `fetchRenderedHtml(url, opts)` and `withBrowser` accept an
   optional `storageState`; when present, create a browser **context** seeded with it instead
   of a bare page. Backward compatible (no storageState → current behavior).

## 4. Architecture / topology

```
 LOCAL (Mac)                              GCP project: hypercrawl-neb
 ┌────────────────────────────┐          ┌─ GCE VM (e2-medium, Debian, persistent disk) ─┐
 │ hypercrawl auth save <dom>  │  push    │  Secret Manager: session/<domain>,            │
 │   (Chrome + Collector,      │ ───────► │    ANTHROPIC_API_KEY, firebase SA creds       │
 │    storageState via bridge) │          │  reads session at boot / on auth_required     │
 │ hypercrawl auth push <dom>  │          │  Xvfb + headful Chromium + Collector +        │
 │ generate / toolgen (local)  │          │    named persistent profile                   │
 └────────────────────────────┘          │  SQLite registry on disk                      │
 openclaw / agents                         │  Caddy :443 ─verify Firebase token─► :9967    │
   └─ HTTPS + Firebase ID token ─────────► │    /mcp  (StreamableHTTP MCP)                 │
                                          └────────────────────────────────────────────────┘
```

## 5. Data flow (authed crawl)

1. **Author (Mac):** log in to the target in Chrome (Collector loaded) → `auth save
   linkedin.com` (writes local session) → `auth push linkedin.com` (→ Secret Manager).
2. **Call:** openclaw hits `https://<vm>/mcp` with a Firebase ID token → middleware verifies →
   routes into `core`/`registry`/`toolgen`.
3. **Authed request:** the serve runtime loads `session/<domain>` (cached, TTL per existing
   `cookieSyncTtlMs`) and creates a storageState-seeded context. Expired cookies → typed
   `auth_required` naming the domain → operator re-runs the local seed. Secret missing →
   `secret_unavailable`.

## 6. Error handling

Reuses existing typed errors (`stale_selectors`, `auth_required`, `bridge_unavailable`,
circuit breaker). Adds:
- `secret_unavailable` — Secret Manager unreachable or `session/<domain>` absent. Fails fast.
- `unauthorized` — absent/invalid/expired Firebase token → HTTP 401, no tool runs.

No silent-empty results anywhere. Secrets and session JSON are never logged.

## 7. Components & boundaries (file ownership)

To keep units independently testable and edits non-overlapping:
- `packages/cli/src/session.ts` — local storageState capture (bridge cookies → storageState),
  save/list to `<dataDir>/sessions/`. Pure + injectable bridge.
- `packages/cli/src/secrets.ts` — Secret Manager push/pull; injectable client.
- `packages/cli/src/auth-gate.ts` — Firebase token verification + `node:http` handler wrapper;
  injectable verifier.
- `packages/core/src/browser.ts` — optional `storageState` context support (extended).
- `packages/cli/src/index.ts` — **integration only**: wires `auth save|list|push` dispatch,
  wraps the HTTP handler with the auth gate, and seeds authed contexts in `serve`.
- `deploy/gcp/` — `bootstrap.sh` (create project, enable compute/secretmanager/identitytoolkit
  APIs, Firebase Auth, static IP, firewall, service account + IAM), `vm-startup.sh` (install
  Node/Chromium/Xvfb, clone, systemd unit, Caddy auto-TLS), `README.md`.

## 8. Testing

- **Unit (CI, no cloud — all clients injected/mocked):** storageState capture against a mocked
  bridge; Secret Manager push/pull behind a fake client; Firebase middleware with a fake
  verifier (valid → 200 path, expired/absent/invalid → 401, no handler call); `core`
  storageState context wiring.
- **Gated integration (manual, real `hypercrawl-neb`):** Secret Manager round-trip; real
  Firebase token verify; authed LinkedIn crawl against the seeded VM session.
- All 68 existing tests stay green; `tsc -b` clean.

## 9. Provisioning (scripted, idempotent — run with Shawn, not auto-executed)

`deploy/gcp/bootstrap.sh` and `vm-startup.sh` create the live resources. Creating a
billing-linked project + VM + public endpoint is outward-facing and costs money, and Firebase
Auth setup + billing linkage need interactive console steps — so the scripts are produced and
reviewed here, then executed in a separate gated step with Shawn. The code/feature work lands
first behind tests.

## 10. Non-goals

Firestore registry, Firebase Hosting admin UI, Cloud Run port, multi-tenant, auto-provisioning
of live billing resources from this branch.
