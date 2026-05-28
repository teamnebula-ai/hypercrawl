# HyperCrawl Phase 4 (Server Runtime + Proxy + Apify Adapter + Deploy) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Make HyperCrawl deployable as a long-running service on neb-server. Adds (1) an HTTP MCP transport so server-side openclaw agents can call HyperCrawl over the network, (2) a `ProxyPool` with rotation + circuit-breaker, (3) an Apify fallback adapter for workloads HyperCrawl chooses not to self-run, and (4) a `systemd --user` unit + install script + deploy README.

**Architecture:** No new packages. `@hypercrawl/core` gains `ProxyPool` (pure) and `apifyFetchMarkdown` (DI fetch). `@hypercrawl/cli` gains a `--transport http --port N` option on `serve` that uses the MCP SDK's `StreamableHTTPServerTransport` instead of stdio. `deploy/` directory holds the systemd unit, install script, and the canonical env-file template. The headful stealth Chrome on neb-server itself is operator-driven (load the Phase 3 Collector once and the extension persists); we ship the systemd unit + docs that make that workflow repeatable.

**Tech Stack:** existing + (optional) HTTP server hosting the MCP transport. Use Node's built-in `node:http` for the listener to avoid adding a framework dep; the SDK's `StreamableHTTPServerTransport` accepts the raw req/res pair.

**Conventions:** branch `feat/be-hypercrawl-phase4` (NOT main; no `--no-verify`); commit per task ending with `Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>`; `npm run typecheck` + `npx vitest run` stay green; `.js` import specifiers; `XxxSchema`+`Xxx`.

---

### Task 1: `core` — ProxyPool (rotation + circuit breaker)

**Files:** Create `packages/core/src/proxy.ts`; modify `packages/core/src/index.ts`; Test `packages/core/src/proxy.test.ts`.

A small, pure-in-memory `ProxyPool` class:
- `new ProxyPool(urls, { failureThreshold = 3, resetMs = 60_000 })`.
- `next(): string | undefined` — round-robin over not-tripped URLs; returns undefined when all are tripped.
- `markFailure(url)` — bumps a counter; trips when `>= failureThreshold`; auto-resets after `resetMs`.
- `markSuccess(url)` — clears the counter.
- Deterministic ordering, no clock dependency in tests (accept an injectable `now: () => number`).

- [ ] **Step 1 — failing test** `packages/core/src/proxy.test.ts`:
```ts
import { describe, it, expect } from "vitest";
import { ProxyPool } from "./proxy.js";

describe("ProxyPool", () => {
  it("round-robins through URLs", () => {
    const p = new ProxyPool(["a", "b", "c"]);
    expect([p.next(), p.next(), p.next(), p.next()]).toEqual(["a", "b", "c", "a"]);
  });

  it("trips a URL after failureThreshold failures and skips it", () => {
    const p = new ProxyPool(["a", "b"], { failureThreshold: 2, resetMs: 60_000 });
    p.next(); p.next();         // a, b
    p.markFailure("a");
    p.markFailure("a");          // a is now tripped
    expect(p.next()).toBe("b");
    expect(p.next()).toBe("b");
  });

  it("returns undefined when all URLs are tripped", () => {
    const p = new ProxyPool(["a"], { failureThreshold: 1 });
    p.markFailure("a");
    expect(p.next()).toBeUndefined();
  });

  it("auto-resets a tripped URL after resetMs", () => {
    let t = 1_000;
    const p = new ProxyPool(["a"], { failureThreshold: 1, resetMs: 5_000, now: () => t });
    p.markFailure("a");
    expect(p.next()).toBeUndefined();
    t = 7_000;
    expect(p.next()).toBe("a");
  });

  it("markSuccess clears a partial failure count", () => {
    const p = new ProxyPool(["a"], { failureThreshold: 2 });
    p.markFailure("a");
    p.markSuccess("a");
    p.markFailure("a");
    expect(p.next()).toBe("a"); // would have tripped without the markSuccess
  });
});
```

- [ ] **Step 2** run, expect FAIL.

- [ ] **Step 3 — implement** `packages/core/src/proxy.ts`:
```ts
export interface ProxyPoolOptions {
  failureThreshold?: number;
  resetMs?: number;
  now?: () => number;
}

interface State { failures: number; trippedAt: number | null; }

export class ProxyPool {
  private state = new Map<string, State>();
  private idx = 0;
  private readonly threshold: number;
  private readonly resetMs: number;
  private readonly now: () => number;

  constructor(private urls: string[], opts: ProxyPoolOptions = {}) {
    this.threshold = opts.failureThreshold ?? 3;
    this.resetMs = opts.resetMs ?? 60_000;
    this.now = opts.now ?? Date.now;
    for (const u of urls) this.state.set(u, { failures: 0, trippedAt: null });
  }

  next(): string | undefined {
    const n = this.urls.length;
    if (n === 0) return undefined;
    for (let i = 0; i < n; i++) {
      const url = this.urls[(this.idx + i) % n]!;
      const s = this.state.get(url)!;
      if (s.trippedAt !== null && this.now() - s.trippedAt < this.resetMs) continue;
      if (s.trippedAt !== null) { s.trippedAt = null; s.failures = 0; }
      this.idx = (this.idx + i + 1) % n;
      return url;
    }
    return undefined;
  }

  markFailure(url: string): void {
    const s = this.state.get(url);
    if (!s) return;
    s.failures += 1;
    if (s.failures >= this.threshold && s.trippedAt === null) s.trippedAt = this.now();
  }

  markSuccess(url: string): void {
    const s = this.state.get(url);
    if (!s) return;
    s.failures = 0;
    s.trippedAt = null;
  }
}
```
Append to `packages/core/src/index.ts`: `export * from "./proxy.js";`

- [ ] **Step 4** run test (PASS 5), typecheck green, full suite green.

- [ ] **Step 5 — commit** `feat(core): ProxyPool — rotation + circuit breaker for upstream proxies`.

---

### Task 2: `core` — Apify fallback adapter

**Files:** Create `packages/core/src/apify.ts`; modify `packages/core/src/index.ts`; Test `packages/core/src/apify.test.ts`.

Adapter that calls Apify's `apify/rag-web-browser` actor synchronously and returns LLM-ready markdown. Used as an explicit fallback when HyperCrawl chooses not to self-run a fetch (e.g., a domain that requires Apify's residential proxy farm). Fully DI: takes a `fetch` function so CI can inject a fake.

API:
- `apifyFetchMarkdown({ url, token, actor?, fetch? }) → Promise<string>` — POSTs to `https://api.apify.com/v2/acts/<actor>/run-sync-get-dataset-items?token=...`, picks the first item's `markdown`/`text`/`content` field; throws `apify_failed` with the response status text on non-2xx.

- [ ] **Step 1 — failing test** `packages/core/src/apify.test.ts`:
```ts
import { describe, it, expect } from "vitest";
import { apifyFetchMarkdown } from "./apify.js";

function fakeFetch(status: number, body: unknown) {
  return async (_url: string, _init?: unknown) => ({
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Bad",
    async json() { return body; },
    async text() { return JSON.stringify(body); },
  });
}

describe("apifyFetchMarkdown", () => {
  it("returns the first dataset item's markdown", async () => {
    const md = await apifyFetchMarkdown({
      url: "https://example.com",
      token: "tok",
      fetch: fakeFetch(200, [{ markdown: "# Hi" }, { markdown: "ignored" }]) as unknown as typeof fetch,
    });
    expect(md).toBe("# Hi");
  });

  it("falls back to text when markdown is absent", async () => {
    const md = await apifyFetchMarkdown({
      url: "https://example.com",
      token: "tok",
      fetch: fakeFetch(200, [{ text: "plain body" }]) as unknown as typeof fetch,
    });
    expect(md).toBe("plain body");
  });

  it("throws apify_failed on non-2xx", async () => {
    await expect(
      apifyFetchMarkdown({
        url: "https://example.com",
        token: "tok",
        fetch: fakeFetch(503, { error: "boom" }) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/apify_failed/);
  });

  it("throws apify_empty when the dataset is empty", async () => {
    await expect(
      apifyFetchMarkdown({
        url: "https://example.com",
        token: "tok",
        fetch: fakeFetch(200, []) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/apify_empty/);
  });
});
```

- [ ] **Step 2** run, expect FAIL.

- [ ] **Step 3 — implement** `packages/core/src/apify.ts`:
```ts
export interface ApifyOptions {
  url: string;
  token: string;
  actor?: string;
  fetch?: typeof fetch;
}

interface DatasetItem {
  markdown?: string;
  text?: string;
  content?: string;
}

export async function apifyFetchMarkdown(opts: ApifyOptions): Promise<string> {
  const actor = opts.actor ?? "apify~rag-web-browser";
  const endpoint = `https://api.apify.com/v2/acts/${actor}/run-sync-get-dataset-items?token=${encodeURIComponent(opts.token)}`;
  const f = opts.fetch ?? fetch;
  const res = await f(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: opts.url, maxResults: 1 }),
  });
  if (!res.ok) {
    throw new Error(`apify_failed: ${res.status} ${res.statusText}`);
  }
  const items = (await res.json()) as DatasetItem[];
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("apify_empty: dataset returned no items");
  }
  const first = items[0]!;
  const md = first.markdown ?? first.text ?? first.content;
  if (typeof md !== "string" || md.length === 0) {
    throw new Error("apify_empty: dataset item has no markdown/text/content");
  }
  return md;
}
```
Append to `packages/core/src/index.ts`: `export * from "./apify.js";`

- [ ] **Step 4** run test (PASS 4), typecheck green, full suite green.

- [ ] **Step 5 — commit** `feat(core): Apify fallback adapter — apifyFetchMarkdown via DI fetch`.

---

### Task 3: `cli` — HTTP MCP transport on `serve`

**Files:** modify `packages/cli/src/index.ts`, `packages/cli/src/commands.ts`, `packages/cli/src/commands.test.ts`.

Add `--transport http|stdio` (default `stdio`) and `--http-port <n>` (default `cfg.wsPort + 100` = 9967 default) options to `serve`. When `http`:
- Start a Node `http.createServer((req, res) => transport.handleRequest(req, res, body))`.
- Use the MCP SDK's `StreamableHTTPServerTransport` (with `sessionIdGenerator: undefined` for stateless — simpler operationally; agents can call without managing sessions).
- Server listens on `127.0.0.1:<port>` by default (loopback). Operator can `--http-host 0.0.0.0` to expose it on the Tailscale interface for openclaw agents.

To keep the test deterministic: extract the wiring into `commands.ts` as `buildServeOptions(env, overrides?)` returning `{ transport: "stdio" | "http"; httpPort: number; httpHost: string }`, and unit-test option resolution. Live HTTP roundtrip is a manual smoke (we do not spin a real server in CI to avoid port collisions).

- [ ] **Step 1 — failing test** — append to `packages/cli/src/commands.test.ts`:
```ts
import { buildServeOptions } from "./commands.js";

describe("buildServeOptions", () => {
  it("defaults to stdio transport", () => {
    expect(buildServeOptions({})).toEqual({ transport: "stdio", httpHost: "127.0.0.1", httpPort: 9967 });
  });
  it("honors --transport http and overrides", () => {
    expect(buildServeOptions({}, { transport: "http", httpPort: 8123, httpHost: "0.0.0.0" }))
      .toEqual({ transport: "http", httpHost: "0.0.0.0", httpPort: 8123 });
  });
  it("derives httpPort from HYPERCRAWL_HTTP_PORT env when set", () => {
    expect(buildServeOptions({ HYPERCRAWL_HTTP_PORT: "9000" }).httpPort).toBe(9000);
  });
});
```

- [ ] **Step 2** run, expect FAIL.

- [ ] **Step 3 — implement.**

Append to `packages/cli/src/commands.ts`:
```ts
export interface ServeOptions {
  transport: "stdio" | "http";
  httpHost: string;
  httpPort: number;
}

export interface ServeOverrides {
  transport?: "stdio" | "http";
  httpHost?: string;
  httpPort?: number;
}

export function buildServeOptions(env: Env, overrides: ServeOverrides = {}): ServeOptions {
  return {
    transport: overrides.transport ?? "stdio",
    httpHost: overrides.httpHost ?? env.HYPERCRAWL_HTTP_HOST ?? "127.0.0.1",
    httpPort: Number(overrides.httpPort ?? env.HYPERCRAWL_HTTP_PORT ?? 9967),
  };
}
```

Update `packages/cli/src/index.ts`:

1. Add to `parseArgs` options:
```ts
"transport": { type: "string" },
"http-port": { type: "string" },
"http-host": { type: "string" },
```

2. Replace the `serve` case body with this final form:
```ts
case "serve": {
  const cfg = loadConfig();
  const registry = new Registry(openDb(cfg.dbPath));
  const llm: LlmClient | undefined = cfg.hasAnthropicKey && process.env.ANTHROPIC_API_KEY
    ? createAnthropicClient(process.env.ANTHROPIC_API_KEY)
    : undefined;
  const bridge = await startBridgeServer({ port: cfg.wsPort, handlers: {} });
  const server = createServer({
    fetchHtml: (u) => fetchRenderedHtml(u),
    registry,
    version: VERSION,
    ...(llm ? { generate: (input) => generateTemplate(input, llm) } : {}),
    getCookies: async (domain: string): Promise<Cookie[]> => {
      const raw = await bridge.callExtension({ type: "cookies.pull", domain });
      return CookieSchema.array().parse(raw);
    },
  });
  const serveOpts = buildServeOptions(process.env, {
    transport: values.transport === "http" ? "http" : undefined,
    httpHost: values["http-host"],
    httpPort: values["http-port"] ? Number(values["http-port"]) : undefined,
  });
  if (serveOpts.transport === "http") {
    const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await server.connect(transport);
    const http = await import("node:http");
    const httpServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        let parsed: unknown;
        try { parsed = body ? JSON.parse(body) : undefined; } catch { parsed = undefined; }
        void transport.handleRequest(req, res, parsed);
      });
    });
    httpServer.listen(serveOpts.httpPort, serveOpts.httpHost, () => {
      console.error(`hypercrawl HTTP MCP listening on http://${serveOpts.httpHost}:${serveOpts.httpPort}/mcp`);
    });
    return;
  }
  await server.connect(new StdioServerTransport());
  return;
}
```

- [ ] **Step 4** run `npx vitest run packages/cli/src/commands.test.ts` (expect PASS), `npm run typecheck` (green), full `npx vitest run` (green). Manual smoke (optional, outside CI): `HYPERCRAWL_HTTP_PORT=9967 npx tsx packages/cli/src/index.ts serve --transport http &` then `curl -sS -X POST http://127.0.0.1:9967/mcp -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'` returns the 6 tools.

- [ ] **Step 5 — commit** `feat(cli): HTTP MCP transport on serve (--transport http)`.

> SDK note: if the installed `@modelcontextprotocol/sdk` exposes `StreamableHTTPServerTransport` at a different path or with a different constructor shape, adapt the import + construction to match. Do NOT change the option names (`--transport`, `--http-port`, `--http-host`) or the default port (9967). The transport must support `handleRequest(req, res, body?)`.

---

### Task 4: `deploy/` — systemd unit + install script + deploy README

**Files:** Create `deploy/hypercrawl.service`, `deploy/install.sh`, `deploy/.env.example`, `deploy/README.md`. No tests.

`deploy/hypercrawl.service` — user systemd unit, env-file loaded, runs `tsx packages/cli/src/index.ts serve --transport http`:
```ini
[Unit]
Description=HyperCrawl — self-hosted web-automation MCP + WS bridge
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=%h/hypercrawl
EnvironmentFile=%h/.config/hypercrawl/env
ExecStart=/usr/bin/env npx tsx packages/cli/src/index.ts serve --transport http
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

`deploy/.env.example`:
```bash
# HyperCrawl on neb-server
HYPERCRAWL_DATA_DIR=/home/ubuntu/.hypercrawl
HYPERCRAWL_WS_PORT=9867
HYPERCRAWL_HTTP_PORT=9967
HYPERCRAWL_HTTP_HOST=0.0.0.0
HYPERCRAWL_COOKIE_SYNC_TTL=300000
HYPERCRAWL_LOG_LEVEL=info
ANTHROPIC_API_KEY=
```

`deploy/install.sh` — idempotent installer for neb-server (or any Ubuntu host):
```bash
#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="${REPO_DIR:-$HOME/hypercrawl}"
ENV_DIR="$HOME/.config/hypercrawl"
ENV_FILE="$ENV_DIR/env"
SYSTEMD_DIR="$HOME/.config/systemd/user"

[ -d "$REPO_DIR" ] || { echo "expected repo at $REPO_DIR — clone teamnebula-ai/hypercrawl first" >&2; exit 1; }

mkdir -p "$ENV_DIR" "$SYSTEMD_DIR"
[ -f "$ENV_FILE" ] || cp "$REPO_DIR/deploy/.env.example" "$ENV_FILE"
chmod 600 "$ENV_FILE"

cp "$REPO_DIR/deploy/hypercrawl.service" "$SYSTEMD_DIR/hypercrawl.service"

( cd "$REPO_DIR" && npm install && npx playwright install chromium )

systemctl --user daemon-reload
systemctl --user enable --now hypercrawl.service
systemctl --user status --no-pager hypercrawl.service | head -10
```

`deploy/README.md` — full operator-facing instructions:
```markdown
# HyperCrawl — neb-server deploy

## Prerequisites
- Ubuntu 22.04+ (neb-server is fine), user `ubuntu` with `systemctl --user` available
- Node 20+, git, build tools for `better-sqlite3` (`build-essential` + `python3`)
- The user must allow lingering services so the `--user` unit runs without an active SSH session:
      sudo loginctl enable-linger $USER

## Install
1. Clone:
       git clone https://github.com/teamnebula-ai/hypercrawl.git ~/hypercrawl
2. Edit `~/.config/hypercrawl/env` (auto-seeded on first install) — set `ANTHROPIC_API_KEY` and any host overrides.
3. Run the installer:
       bash ~/hypercrawl/deploy/install.sh
4. Verify:
       systemctl --user status hypercrawl.service
       curl -sS -X POST http://127.0.0.1:9967/mcp -H 'content-type: application/json' \
         -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | head -c 500

## Wiring openclaw / agents
Expose HyperCrawl to openclaw by pointing an MCP client at `http://<tailscale-ip>:9967/mcp`. The 6 tools (`hypercrawl_status / crawl / tools / extract / generate / cookie_sync`) become callable.

## Cookies on neb-server
For server-side authenticated scraping, install Chrome + the Collector extension on the server, log in to target accounts (LinkedIn first), and keep that browser running. Same load-unpacked steps as the local dev flow (see `packages/extension/README.md`). The bridge port `9867` is loopback by default; openclaw cookie-pull calls go through `hypercrawl_cookie_sync` over HTTP MCP, which forwards to the local bridge.

## Update
       cd ~/hypercrawl && git pull && systemctl --user restart hypercrawl.service

## Logs
       journalctl --user -u hypercrawl.service -f
```

- [ ] **Step 1** Create the four files with EXACT contents above (use `chmod 600` semantics in the script).
- [ ] **Step 2** Make `deploy/install.sh` executable: `chmod +x deploy/install.sh`.
- [ ] **Step 3** Run `npm run typecheck` (green) and `npx vitest run` (no regressions).
- [ ] **Step 4 — commit** `feat(deploy): systemd --user unit + install script + neb-server deploy docs`.

---

### Task 5: Sweep + docs

**Files:** modify `docs/USAGE.md`, `README.md`.

- [ ] **Step 1** Verify `npx vitest run` (all green) + `npm run typecheck` (green). If not green, BLOCKED.
- [ ] **Step 2** Append a "Deploy (neb-server)" section to `docs/USAGE.md` pointing at `deploy/README.md`. Update the CLI block to show `serve --transport http`.
- [ ] **Step 3** `README.md` status → "Phase 4 complete — HTTP MCP transport, proxy rotation, Apify fallback, neb-server systemd deploy. Phases 1-4 shipped."
- [ ] **Step 4 — commit** `docs: Phase 4 usage + final status`.

---

## Self-Review
- Spec §4.1 `server` package = systemd + HTTP MCP — delivered without a new package (the deploy unit + cli `--transport http` together cover the slot). ✓
- Spec §4 proxy rotation + circuit breaker → Task 1. ✓
- Spec §3 "work alongside Apify" + §4 Apify fallback adapter → Task 2. ✓
- Spec §6 no silent empty: apify adapter throws typed errors; HTTP transport returns standard MCP errors. ✓
- §9 security: `chmod 600` on env file; install.sh checks repo presence; loopback default for HTTP. ✓
- Types consistent: ProxyPool API and apifyFetchMarkdown signatures match their tests; ServeOptions is the single source of truth for `serve` transport configuration.
