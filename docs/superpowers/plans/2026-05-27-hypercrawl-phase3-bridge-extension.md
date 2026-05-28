# HyperCrawl Phase 3 (Bridge + Extension + On-Demand Cookies) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Add the local↔extension WebSocket bridge, ship the Chrome MV3 "Collector" extension, and expose on-demand cookie sync through the MCP server and CLI. The headline new capability: a server-side `hypercrawl_cookie_sync` tool pulls fresh cookies for a domain from a real logged-in browser through the bridge, just-in-time.

**Architecture:** New `@hypercrawl/bridge` package owns the wire protocol (zod-validated request/response envelopes) plus a `BridgeServer` (ws server) and `BridgeClient` (ws client). The MCP server gains a DI `getCookies?(domain)` slot. The CLI's `serve` command starts the bridge server alongside the stdio MCP, wiring a `getCookies` that asks the bridge. The CLI gains `cookies sync <domain>` which connects as a one-shot bridge client. The new `packages/extension/` is a plain-JS Chrome MV3 extension that connects to the bridge and answers `cookies.pull` from `chrome.cookies.getAll`. All bridge tests use real WS on a random localhost port (deterministic, no network).

**Tech Stack:** existing + `ws` (already a transitive Phase 1 dep via @ghost-webmcp; declared explicitly here). Extension uses plain MV3 service-worker JS (no build).

**Conventions:** branch `feat/be-hypercrawl-phase3` (NOT main; no `--no-verify`); commit per task ending with `Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>`; `npm run typecheck` + `npx vitest run` stay green; `.js` import specifiers; `XxxSchema`+`Xxx`.

---

### Task 1: `@hypercrawl/bridge` — protocol + server + client

**Files:** Create `packages/bridge/package.json`, `tsconfig.json`, `src/index.ts`, `src/protocol.ts`, `src/server.ts`, `src/client.ts`; Tests `src/protocol.test.ts`, `src/roundtrip.test.ts`.

`Protocol` — zod schemas for a tiny RPC over WS:
```
Request  = { id: string, type: "ping" }
         | { id: string, type: "cookies.pull", domain: string }
Response = { id: string, ok: true, result: unknown }
         | { id: string, ok: false, error: string }
Cookie   = { name, value, domain, path, expires?: number, httpOnly?: boolean, secure?: boolean, sameSite?: "Lax"|"Strict"|"None"|"unspecified" }
```

`BridgeServer` — `start({port, handlers}) → { port, stop() }`. `handlers` is `{ ping?, cookiesPull?(domain): Promise<Cookie[]> }`. Server accepts a single connection at a time (latest wins), validates each incoming request, dispatches to handler, replies. On no handler / handler throw, replies `ok: false, error`.

`BridgeClient` — `connect(url): Promise<BridgeClient>`; `client.request<T>(req): Promise<T>` (correlates by id; rejects on response error or 10s timeout); `client.close()`.

- [ ] **Step 1 — failing test** `packages/bridge/src/protocol.test.ts`:
```ts
import { describe, it, expect } from "vitest";
import { RequestSchema, ResponseSchema, CookieSchema } from "./protocol.js";

describe("RequestSchema", () => {
  it("accepts ping and cookies.pull", () => {
    expect(RequestSchema.parse({ id: "1", type: "ping" }).type).toBe("ping");
    expect(RequestSchema.parse({ id: "2", type: "cookies.pull", domain: "x.com" }).type).toBe("cookies.pull");
  });
  it("rejects unknown types", () => {
    expect(() => RequestSchema.parse({ id: "1", type: "nope" })).toThrow();
  });
});

describe("ResponseSchema", () => {
  it("accepts ok and error shapes", () => {
    expect(ResponseSchema.parse({ id: "1", ok: true, result: {} }).ok).toBe(true);
    expect(ResponseSchema.parse({ id: "1", ok: false, error: "boom" }).ok).toBe(false);
  });
});

describe("CookieSchema", () => {
  it("accepts a minimal cookie", () => {
    expect(CookieSchema.parse({ name: "s", value: "v", domain: "x.com", path: "/" }).name).toBe("s");
  });
});
```

`packages/bridge/src/roundtrip.test.ts`:
```ts
import { describe, it, expect, afterEach } from "vitest";
import { startBridgeServer } from "./server.js";
import { connectBridgeClient } from "./client.js";

const stops: Array<() => Promise<void>> = [];
afterEach(async () => { while (stops.length) { const s = stops.pop()!; await s(); } });

describe("bridge", () => {
  it("ping round-trips", async () => {
    const srv = await startBridgeServer({ port: 0, handlers: {} });
    stops.push(srv.stop);
    const c = await connectBridgeClient(`ws://127.0.0.1:${srv.port}`);
    stops.push(() => c.close());
    const res = await c.request({ type: "ping" });
    expect(res).toEqual({ pong: true });
  });

  it("cookies.pull delegates to the handler", async () => {
    const srv = await startBridgeServer({
      port: 0,
      handlers: {
        cookiesPull: async (domain) => [{ name: "s", value: "v", domain, path: "/" }],
      },
    });
    stops.push(srv.stop);
    const c = await connectBridgeClient(`ws://127.0.0.1:${srv.port}`);
    stops.push(() => c.close());
    const res = await c.request({ type: "cookies.pull", domain: "x.com" });
    expect(res).toEqual([{ name: "s", value: "v", domain: "x.com", path: "/" }]);
  });

  it("propagates handler errors as bridge errors", async () => {
    const srv = await startBridgeServer({
      port: 0,
      handlers: { cookiesPull: async () => { throw new Error("denied"); } },
    });
    stops.push(srv.stop);
    const c = await connectBridgeClient(`ws://127.0.0.1:${srv.port}`);
    stops.push(() => c.close());
    await expect(c.request({ type: "cookies.pull", domain: "x.com" })).rejects.toThrow(/denied/);
  });
});
```

- [ ] **Step 2** run, expect FAIL.
- [ ] **Step 3 — implement.**

`packages/bridge/package.json`:
```json
{
  "name": "@hypercrawl/bridge",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "exports": { ".": "./src/index.ts" },
  "dependencies": { "ws": "^8.18.0", "zod": "^3.24.0", "nanoid": "^5.0.0" },
  "devDependencies": { "@types/ws": "^8.5.12" }
}
```
`packages/bridge/tsconfig.json`: same shape (extends ../../tsconfig.base.json, rootDir src, outDir dist, include [src]).

`packages/bridge/src/protocol.ts`:
```ts
import { z } from "zod";

export const CookieSchema = z.object({
  name: z.string(),
  value: z.string(),
  domain: z.string(),
  path: z.string(),
  expires: z.number().optional(),
  httpOnly: z.boolean().optional(),
  secure: z.boolean().optional(),
  sameSite: z.enum(["Lax", "Strict", "None", "unspecified"]).optional(),
});
export type Cookie = z.infer<typeof CookieSchema>;

export const RequestSchema = z.discriminatedUnion("type", [
  z.object({ id: z.string().min(1), type: z.literal("ping") }),
  z.object({ id: z.string().min(1), type: z.literal("cookies.pull"), domain: z.string().min(1) }),
]);
export type Request = z.infer<typeof RequestSchema>;

export const ResponseSchema = z.discriminatedUnion("ok", [
  z.object({ id: z.string(), ok: z.literal(true), result: z.unknown() }),
  z.object({ id: z.string(), ok: z.literal(false), error: z.string() }),
]);
export type Response = z.infer<typeof ResponseSchema>;
```

`packages/bridge/src/server.ts`:
```ts
import { WebSocketServer, type WebSocket } from "ws";
import { RequestSchema, type Cookie, type Response } from "./protocol.js";

export interface BridgeHandlers {
  ping?: () => Promise<unknown> | unknown;
  cookiesPull?: (domain: string) => Promise<Cookie[]> | Cookie[];
}

export interface StartedBridgeServer {
  port: number;
  stop: () => Promise<void>;
}

export async function startBridgeServer(opts: { port: number; handlers: BridgeHandlers }): Promise<StartedBridgeServer> {
  const wss = new WebSocketServer({ port: opts.port });
  let current: WebSocket | null = null;

  wss.on("connection", (ws) => {
    if (current && current.readyState === current.OPEN) current.close();
    current = ws;
    ws.on("message", async (raw) => {
      let req;
      try {
        req = RequestSchema.parse(JSON.parse(String(raw)));
      } catch (err) {
        const out: Response = { id: "?", ok: false, error: `bad request: ${(err as Error).message}` };
        ws.send(JSON.stringify(out));
        return;
      }
      try {
        let result: unknown;
        if (req.type === "ping") result = (await opts.handlers.ping?.()) ?? { pong: true };
        else if (req.type === "cookies.pull") {
          if (!opts.handlers.cookiesPull) throw new Error("no cookiesPull handler");
          result = await opts.handlers.cookiesPull(req.domain);
        }
        const out: Response = { id: req.id, ok: true, result };
        ws.send(JSON.stringify(out));
      } catch (err) {
        const out: Response = { id: req.id, ok: false, error: (err as Error).message };
        ws.send(JSON.stringify(out));
      }
    });
  });

  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
  const addr = wss.address();
  const port = typeof addr === "object" && addr ? addr.port : opts.port;

  return {
    port,
    stop: () =>
      new Promise<void>((resolve) => {
        wss.close(() => resolve());
        for (const c of wss.clients) c.terminate();
      }),
  };
}
```

`packages/bridge/src/client.ts`:
```ts
import WebSocket from "ws";
import { nanoid } from "nanoid";
import { ResponseSchema, type Request } from "./protocol.js";

export interface BridgeClient {
  request<T = unknown>(req: Omit<Request, "id">, timeoutMs?: number): Promise<T>;
  close(): Promise<void>;
}

export async function connectBridgeClient(url: string): Promise<BridgeClient> {
  const ws = new WebSocket(url);
  const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  ws.on("message", (raw) => {
    try {
      const res = ResponseSchema.parse(JSON.parse(String(raw)));
      const p = pending.get(res.id);
      if (!p) return;
      pending.delete(res.id);
      if (res.ok) p.resolve(res.result);
      else p.reject(new Error(res.error));
    } catch {
      // ignore unparseable frames
    }
  });

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", (e) => reject(e));
  });

  return {
    request<T>(req: Omit<Request, "id">, timeoutMs = 10_000): Promise<T> {
      const id = nanoid();
      const full = { id, ...req } as Request;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`bridge request timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (v) => { clearTimeout(timer); resolve(v as T); },
          reject: (e) => { clearTimeout(timer); reject(e); },
        });
        ws.send(JSON.stringify(full));
      });
    },
    close: () => new Promise<void>((resolve) => { ws.once("close", () => resolve()); ws.close(); }),
  };
}
```

`packages/bridge/src/index.ts`:
```ts
export * from "./protocol.js";
export * from "./server.js";
export * from "./client.js";
```

- [ ] **Step 4** `npm install`, run both tests (PASS), `npm run typecheck` green, full suite green.
- [ ] **Step 5 — commit** `feat(bridge): WS protocol + server + client for extension link`.

---

### Task 2: `mcp-server` — hypercrawl_cookie_sync tool

**Files:** modify `packages/mcp-server/src/index.ts`; modify `packages/mcp-server/src/server.test.ts`; modify `packages/mcp-server/package.json` (add `@hypercrawl/bridge` for the `Cookie` type).

Extend `ServerDeps` with optional `getCookies?: (domain: string) => Promise<Cookie[]>` (Cookie imported from `@hypercrawl/bridge`). Register `hypercrawl_cookie_sync` (input `{ domain }`): if `!deps.getCookies` → isError "cookie bridge not configured (run \`hypercrawl serve\` and load the Collector extension)"; else `cookies = await deps.getCookies(domain)`, return `Synced N cookies for <domain>: name1, name2 (...)`.

- [ ] **Step 1 — extend test** `server.test.ts`: add a 5th test injecting a fake `getCookies` returning two cookies; assert the response text mentions the count and domain. Add a 6th test asserting `hypercrawl_cookie_sync` returns `isError: true` when `getCookies` is omitted. Harden `listTools` to assert `hypercrawl_cookie_sync` is present (6 tools total now).
- [ ] **Step 2** run, expect FAIL.
- [ ] **Step 3 — implement.**
- [ ] **Step 4** run tests (PASS), typecheck green, full suite green.
- [ ] **Step 5 — commit** `feat(mcp-server): hypercrawl_cookie_sync tool (DI cookie bridge)`.

---

### Task 3: `cli` — serve wires bridge; `cookies sync` command

**Files:** modify `packages/cli/src/commands.ts`, `packages/cli/src/index.ts`, `packages/cli/package.json` (add `@hypercrawl/bridge`); modify `packages/cli/src/commands.test.ts`.

- `cookiesSyncCmd(env, domain, client?)`: if no `client` injected, `connectBridgeClient(\`ws://127.0.0.1:${cfg.wsPort}\`)`; `cookies = await client.request({ type: "cookies.pull", domain })`; return JSON of cookies. Always closes the client it created.
- `serve` command: in addition to starting the stdio MCP, start the bridge server on `cfg.wsPort` with handlers `{ cookiesPull }` that connect out as a client when needed — wait, simpler: keep a single in-process state. The pattern that fits: **the bridge server runs in the same process as MCP**; cookies pulled by `getCookies` come from the *connected extension* (the bridge server forwards a `cookies.pull` request to the extension via the active socket). To make `ServerDeps.getCookies` work, we need a way to call FROM the bridge server side TO the extension. That's reverse direction.

To keep this tractable in Phase 1 of the bridge: implement **server-to-extension RPC** in `BridgeServer` too — expose `srv.callExtension({type, ...})` which sends a request to the currently-connected extension client and awaits the response (same id/correlation pattern). The extension's `background.js` must therefore also accept requests over the same socket. This makes the protocol symmetric: either side can send a Request and the other side answers with a Response.

ADJUSTMENT to Task 1 deliverable: `BridgeServer.callExtension(req): Promise<unknown>` — sends to the current ws connection (errors if none); correlates by id; 10s timeout. Add a roundtrip test for it (fake extension = a BridgeClient instance whose `request` handler answers `cookies.pull` from a stub map). Task 1 commit should already include this.

> **Plan addendum:** Task 1 step 3 must additionally expose `StartedBridgeServer.callExtension(req): Promise<unknown>` and add an `extensionHandlers` flow to `BridgeClient` so the client receives server-initiated requests. To keep complexity bounded, model it as: server's `callExtension` sends a Request; the client's `ws.on("message")` handler also recognizes Requests (not just Responses), runs the matching local handler, and sends back a Response. Add `connectBridgeClient(url, handlers?)` overload where `handlers` matches `BridgeHandlers`. Add a roundtrip test exercising `srv.callExtension({type:"cookies.pull", domain:"x.com"})` against a client whose handlers return cookies.

- `serve` then becomes:
```ts
const bridge = await startBridgeServer({ port: cfg.wsPort, handlers: {} });
const server = createServer({
  fetchHtml, registry, version: VERSION,
  ...(llm ? { generate: (input) => generateTemplate(input, llm) } : {}),
  getCookies: async (domain) => CookieSchema.array().parse(await bridge.callExtension({ type: "cookies.pull", domain })),
});
```
- Test for `cookiesSyncCmd` (in `commands.test.ts`): start a `BridgeServer` whose `handlers.cookiesPull` returns canned cookies on port 0; inject a `BridgeClient` connected to it; assert the command output contains the cookie names.

- [ ] **Step 1 — failing test** — add `cookiesSyncCmd` to `commands.test.ts`: starts a bridge server with a canned cookiesPull handler on port 0, connects a client to it, calls `cookiesSyncCmd(env, "x.com", client)`, asserts output JSON contains `s` cookie.
- [ ] **Step 2** run, expect FAIL.
- [ ] **Step 3 — implement** `cookiesSyncCmd` + `index.ts` wiring (`cookies` subcommand with positional `sync` and domain arg; e.g. `hypercrawl cookies sync <domain>`).
- [ ] **Step 4** PASS, typecheck green, full suite green.
- [ ] **Step 5 — commit** `feat(cli): cookies sync via bridge; serve runs the bridge alongside MCP`.

---

### Task 4: Chrome MV3 extension (`packages/extension/`)

**Files:** Create `packages/extension/manifest.json`, `packages/extension/background.js`, `packages/extension/popup.html`, `packages/extension/popup.js`, `packages/extension/README.md`. No vitest (browser API surface).

`manifest.json`:
```json
{
  "manifest_version": 3,
  "name": "HyperCrawl Collector",
  "version": "0.3.0",
  "description": "Pulls cookies from your logged-in browser on demand for HyperCrawl.",
  "permissions": ["cookies", "storage"],
  "host_permissions": ["<all_urls>"],
  "background": { "service_worker": "background.js", "type": "module" },
  "action": { "default_popup": "popup.html" }
}
```

`background.js` — connect to `ws://localhost:9867`, handle inbound requests, answer `cookies.pull` from `chrome.cookies.getAll({domain})`, retry-on-disconnect. Plain JS service worker.

`popup.html` / `popup.js` — minimal: a connection status indicator + a per-domain allowlist textarea persisted to `chrome.storage.local`.

`README.md` — load-unpacked instructions.

- [ ] **Step 1** Write `manifest.json` exactly as above.
- [ ] **Step 2** Write `background.js`:
```js
const URL_ = "ws://localhost:9867";
let ws = null;
let reconnectMs = 1000;

function connect() {
  ws = new WebSocket(URL_);
  ws.onopen = () => { reconnectMs = 1000; };
  ws.onclose = () => { setTimeout(connect, reconnectMs); reconnectMs = Math.min(reconnectMs * 2, 15000); };
  ws.onerror = () => { /* close handler reconnects */ };
  ws.onmessage = async (ev) => {
    let req;
    try { req = JSON.parse(ev.data); } catch { return; }
    if (!req || !req.id || !req.type) return;
    try {
      let result;
      if (req.type === "ping") result = { pong: true };
      else if (req.type === "cookies.pull") {
        const allow = (await chrome.storage.local.get("allow")).allow || [];
        if (allow.length && !allow.includes(req.domain)) throw new Error(`domain ${req.domain} not on allowlist`);
        const raw = await chrome.cookies.getAll({ domain: req.domain });
        result = raw.map(c => ({
          name: c.name, value: c.value, domain: c.domain, path: c.path,
          expires: c.expirationDate, httpOnly: c.httpOnly, secure: c.secure,
          sameSite: c.sameSite === "lax" ? "Lax" : c.sameSite === "strict" ? "Strict" : c.sameSite === "no_restriction" ? "None" : "unspecified",
        }));
      } else throw new Error(`unknown type ${req.type}`);
      ws.send(JSON.stringify({ id: req.id, ok: true, result }));
    } catch (err) {
      ws.send(JSON.stringify({ id: req.id, ok: false, error: String(err && err.message ? err.message : err) }));
    }
  };
}
connect();
```

- [ ] **Step 3** Write `popup.html` + `popup.js` — a textarea (one domain per line) saved to `chrome.storage.local` under `allow`; a "Connected/Disconnected" badge (poll `chrome.runtime.getBackgroundPage` is not available in MV3 — just show last-known via storage).

`popup.html`:
```html
<!doctype html><meta charset="utf-8">
<style>body{font:13px system-ui;padding:10px;width:280px}textarea{width:100%;height:120px}button{margin-top:8px}</style>
<h3>HyperCrawl Collector</h3>
<div>Allowlist (one domain per line, empty = allow all):</div>
<textarea id="allow"></textarea>
<button id="save">Save</button>
<script src="popup.js"></script>
```
`popup.js`:
```js
const ta = document.getElementById("allow");
chrome.storage.local.get("allow").then((s) => { ta.value = (s.allow || []).join("\n"); });
document.getElementById("save").onclick = async () => {
  const lines = ta.value.split("\n").map(s => s.trim()).filter(Boolean);
  await chrome.storage.local.set({ allow: lines });
  document.getElementById("save").textContent = "Saved";
  setTimeout(() => document.getElementById("save").textContent = "Save", 1200);
};
```

- [ ] **Step 4** Write `README.md` with load-unpacked instructions:
```markdown
# HyperCrawl Collector (Chrome MV3)

## Load it
1. Run `hypercrawl serve` (starts the bridge on ws://localhost:9867).
2. In Chrome → chrome://extensions → enable Developer mode → "Load unpacked" → select this folder.
3. Click the extension icon and (optionally) set an allowlist of domains.

## Verify
With `hypercrawl serve` running:
    npx tsx packages/cli/src/index.ts cookies sync github.com
should print JSON cookies for github.com pulled from your live Chrome session.
```

- [ ] **Step 5 — commit** `feat(extension): MV3 Collector — cookies.pull + allowlist popup`.

---

### Task 5: Sweep + docs

- [ ] **Step 1** `npx vitest run` (all green) + `npm run typecheck` (green). If not green, BLOCKED.
- [ ] **Step 2** Update `docs/USAGE.md` — add `cookies sync <domain>` and a "Loading the Collector extension" section.
- [ ] **Step 3** `README.md` status → "Phase 3 complete — WS bridge + Collector extension + on-demand cookie sync".
- [ ] **Step 4 — commit** `docs: Phase 3 usage + status`.

---

## Self-Review
- Spec §4.1 `bridge` package (WS protocol, cookie pull) → Task 1.
- Spec §4.1 `extension` (Collector, on-demand cookies, allowlist) → Task 4.
- Spec §4.1 `mcp-server` HTTP/stdio + cookies — `hypercrawl_cookie_sync` via DI → Task 2.
- Spec §6 typed `bridge_unavailable` error → cookiesPull throws clearly; MCP cookie_sync returns isError when `getCookies` absent.
- No secrets logged: cookie names are surfaced in summary, full values returned only via the cookies sync command output (intentional — that's the point).
- Cross-package types: `Cookie` from `@hypercrawl/bridge` is the single source of truth used by mcp-server and (in Phase 4) by `core` cookie injection.
