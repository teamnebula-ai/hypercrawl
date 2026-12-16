/**
 * The Collector extension, end to end: the real unpacked extension and its real
 * popup in Chromium, against the server's own origin check, save API and metrics.
 * Sites are fixture pages, logins are made up, and nothing leaves this machine.
 *
 * Left out: Chrome's permission prompt (scripting is pre-granted) and the live
 * sign-in check, which needs the real site. So times here are the extension's
 * and server's own share of a save; production times are in hypercrawl_metrics.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type BrowserContext, type Page } from "playwright";
import { loadHostGuardConfig, originAllowed } from "../../packages/cli/src/http-guard.js";
import { createRestFacade, trackExtensionRequest, type RestFacadeDeps } from "../../packages/mcp-server/src/index.js";
import { extensionRing } from "../../packages/mcp-server/src/extension-metrics.js";

export const EXTENSION_DIR = fileURLToPath(new URL("../../packages/extension", import.meta.url));
const KEY = "hc_bench";
const SHOP = "https://shop.example.test/orders";
const LINKEDIN = "https://www.linkedin.com/feed/";
const PAGE = `<title>Orders</title><script>localStorage.setItem("cart","1")</script>
  <table><thead><tr><th>Order</th><th>City</th></tr></thead><tbody><tr><td>One</td><td>Austin</td></tr><tr><td>Two</td><td>Boston</td></tr></tbody></table>`;

/** What the server does with the next saves. */
interface Mode { delayMs?: number; signedIn?: boolean; proxyErrors?: number; onlyExtension?: string }

async function startServer(tenant: string) {
  const state: { mode: Mode } = { mode: {} };
  const deps: Partial<RestFacadeDeps> = {
    resolveTenant: async (key) => (key === KEY ? { tenantId: tenant } : null),
    sessions: {
      save: async (domain, cookies) => ({ domain, cookieCount: cookies.length, droppedOversized: [] }),
      list: async () => [], remove: async () => 0,
    },
    verifySession: async () => {
      await new Promise((resolve) => setTimeout(resolve, state.mode.delayMs ?? 0));
      return state.mode.signedIn === false ? { ok: false, reason: "the site showed a sign-in page" } : { ok: true };
    },
    linkedInSession: { seed: async (cookies) => ({ domain: "linkedin.com", cookieCount: cookies.length, droppedOversized: [], storedIn: "server-linkedin-profile" }) },
    pageDatasets: {
      create: async ({ rows }) => ({ datasetId: "ds-bench", itemCount: rows.length, expiresAt: new Date(Date.now() + 72 * 3_600_000).toISOString() }),
      get: async () => null, items: async () => null,
    },
    recordExtensionAttempts: (samples) => { for (const s of samples) extensionRing(tenant).attempt(s); },
  };
  const facade = createRestFacade(deps as RestFacadeDeps);
  const server: Server = createServer((req, res) => {
    // The same order as `hypercrawl serve`: count, check the origin, then the API.
    trackExtensionRequest(req, res, async (r) => (r.headers.authorization === `Bearer ${KEY}` ? tenant : undefined));
    const guard = loadHostGuardConfig(state.mode.onlyExtension ? { HYPERCRAWL_EXTENSION_IDS: state.mode.onlyExtension } : {}, "127.0.0.1");
    if (!originAllowed(req, guard)) {
      res.writeHead(403, { "content-type": "application/json" }).end('{"error":"origin not allowed"}');
      return;
    }
    if (state.mode.proxyErrors && req.url !== "/v1/extension/events") {
      state.mode.proxyErrors--;
      res.writeHead(502, { "content-type": "text/html" }).end("<h1>Bad gateway</h1>");
      return;
    }
    void facade(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { state, url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => { server.closeAllConnections(); server.close(); } };
}

/** A copy that needs no permission prompt and leaves this machine's real local bridge alone. */
function prepareExtension(from: string, to: string): void {
  cpSync(from, to, { recursive: true, filter: (path) => !path.endsWith(".test.ts") && !path.endsWith("hosted.json") });
  const manifestPath = join(to, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { permissions: string[]; optional_permissions?: string[] };
  manifest.permissions.push(...(manifest.optional_permissions ?? []));
  delete manifest.optional_permissions;
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const worker = join(to, "background.js");
  writeFileSync(worker, readFileSync(worker, "utf8").replace("ws://127.0.0.1:9867", "ws://127.0.0.1:9"));
}

/** The real popup. Playwright does not list extension popups, so this speaks to it over DevTools. */
async function openPopup(context: BrowserContext, debugPort: string) {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  await worker.evaluate(() => (globalThis as unknown as { chrome: { action: { openPopup(): Promise<void> } } }).chrome.action.openPopup());
  const target = await until("the popup", async () => {
    const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json() as Array<{ url: string; webSocketDebuggerUrl: string }>;
    return targets.find((t) => t.url.endsWith("/popup.html"));
  });
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(new Error("the popup closed early")); });
  let id = 0;
  const run = <T>(expression: string) => new Promise<T>((resolve, reject) => {
    const mine = ++id;
    const onMessage = (event: MessageEvent) => {
      const reply = JSON.parse(String(event.data)) as { id?: number; result?: { result: { value: T }; exceptionDetails?: { text: string } } };
      if (reply.id !== mine) return;
      socket.removeEventListener("message", onMessage);
      if (reply.result?.exceptionDetails) reject(new Error(reply.result.exceptionDetails.text));
      else resolve(reply.result?.result.value as T);
    };
    socket.addEventListener("message", onMessage);
    socket.send(JSON.stringify({ id: mine, method: "Runtime.evaluate", params: { expression, userGesture: true, returnByValue: true } }));
  });
  return {
    press: async (button: "primary" | "scrape") => {
      await until(`the ${button} button`, () => run<boolean>(`!document.getElementById("${button}").disabled`));
      await run(`document.getElementById("${button}").click()`);
    },
    result: (timeoutMs?: number) => until("a result", () => run<{ ok: boolean; text: string } | null>(
      `(() => { const r = document.getElementById("result"); return r.className ? { ok: r.className === "ok", text: r.textContent } : null; })()`), timeoutMs),
    close: async () => {
      void run("window.close()").catch(() => undefined);
      await new Promise((resolve) => { if (socket.readyState === WebSocket.CLOSED) resolve(undefined); else socket.onclose = resolve; });
    },
  };
}

async function until<T>(what: string, read: () => Promise<T | null | undefined | false>, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export interface FlowResult {
  runs: number;
  failed: number;
  errorRate: number;
  /** Times of the runs that worked; null when none did. */
  p50Ms: number | null;
  p95Ms: number | null;
  errors: string[];
}
export interface BenchReport {
  extension: string;
  flows: Record<string, FlowResult>;
  /** Failures a person can hit, each with the message the popup showed. */
  messages: Record<string, string>;
  metrics: ReturnType<ReturnType<typeof extensionRing>["summary"]>;
}

export async function runExtensionFlows({ iterations = 5, extensionDir = EXTENSION_DIR } = {}): Promise<BenchReport> {
  const dir = mkdtempSync(join(tmpdir(), "hc-extension-bench-"));
  const tenant = `bench-${crypto.randomUUID()}`;
  const server = await startServer(tenant);
  let context: BrowserContext | undefined;
  try {
    const unpacked = join(dir, "extension");
    prepareExtension(extensionDir, unpacked);
    const profile = join(dir, "profile");
    context = await chromium.launchPersistentContext(profile, {
      channel: "chromium", headless: true,
      args: [`--disable-extensions-except=${unpacked}`, `--load-extension=${unpacked}`, "--remote-debugging-port=0"],
    });
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const debugPort = readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]!;
    const settings = (apiKey: string) => worker.evaluate((s) =>
      (globalThis as unknown as { chrome: { storage: { local: { set(v: object): Promise<void> } } } }).chrome.storage.local.set(s), { serverUrl: server.url, apiKey });
    await settings(KEY);
    await context.route(/^https:\/\//, (route) => route.fulfill({ contentType: "text/html", body: PAGE }));
    const login = { path: "/", expires: Math.floor(Date.now() / 1000) + 86_400, secure: true, value: "made-up" };
    await context.addCookies([{ ...login, name: "sid", domain: ".shop.example.test" }, { ...login, name: "li_at", domain: ".linkedin.com" }]);
    const tab: Page = context.pages()[0] ?? await context.newPage();

    const go = async (url: string, mode: Mode = {}) => {
      server.state.mode = mode;
      if (tab.url() !== url) await tab.goto(url);
      await tab.bringToFront();
      return openPopup(context!, debugPort);
    };
    /** Clear the remembered result, so each run waits for its own. */
    const forget = () => worker.evaluate(() =>
      (globalThis as unknown as { chrome: { storage: { session: { clear(): Promise<void> } } } }).chrome.storage.session.clear());

    const flows: Record<string, FlowResult> = {};
    async function measure(name: string, once: () => Promise<{ ok: boolean; text: string; ms: number }>, runs = iterations) {
      const times: number[] = [];
      const errors: string[] = [];
      for (let i = 0; i < runs; i++) {
        await forget();
        try {
          const r = await once();
          if (r.ok) times.push(r.ms); else errors.push(r.text);
        } catch (err) {
          errors.push(err instanceof Error ? err.message : String(err));
        }
      }
      times.sort((a, b) => a - b);
      const rank = (p: number) => times[Math.max(0, Math.ceil((p / 100) * times.length) - 1)] ?? null;
      flows[name] = { runs, failed: errors.length, errorRate: errors.length / runs, p50Ms: rank(50), p95Ms: rank(95), errors: [...new Set(errors)] };
    }
    const press = async (url: string, button: "primary" | "scrape", mode?: Mode) => {
      const popup = await go(url, mode);
      try {
        const t0 = performance.now();
        await popup.press(button);
        const result = await popup.result();
        return { ...result, ms: Math.round(performance.now() - t0) };
      } finally {
        await popup.close();
      }
    };

    await measure("save_login", () => press(SHOP, "primary"));
    await measure("save_linkedin", () => press(LINKEDIN, "primary"));
    await measure("scrape_page", () => press(SHOP, "scrape"));
    await measure("save_login, popup closed before the answer", async () => {
      const popup = await go(SHOP, { delayMs: 500 });
      const t0 = performance.now();
      await popup.press("primary");
      await new Promise((resolve) => setTimeout(resolve, 150));
      await popup.close();
      const reopened = await go(SHOP, { delayMs: 500 });
      try {
        return { ...await reopened.result(5_000), ms: Math.round(performance.now() - t0) };
      } finally {
        await reopened.close();
      }
    }, 1);
    await measure("save_login, server restarting", () => press(SHOP, "primary", { proxyErrors: 1 }), 1);

    const messages: Record<string, string> = {};
    const refused = async (name: string, mode: Mode) => {
      await forget();
      const r = await press(SHOP, "primary", mode);
      messages[name] = r.ok ? `unexpected success: ${r.text}` : r.text;
    };
    await refused("login refused by the site", { signedIn: false });
    await refused("extension not allowed", { onlyExtension: "a".repeat(32) });
    await settings("hc_wrong");
    await refused("wrong API key", {});
    // With the key fixed, one more save also delivers the reports the server refused above.
    await settings(KEY);
    await measure("save_login, after the failures", () => press(SHOP, "primary"), 1);
    const expected = Object.values(flows).reduce((n, f) => n + f.runs, 0) + Object.keys(messages).length;
    await until("the extension's reports", async () => extensionRing(tenant).summary().attempts.total >= expected, 5_000).catch(() => undefined);
    const manifest = JSON.parse(readFileSync(join(extensionDir, "manifest.json"), "utf8")) as { version: string };
    return { extension: manifest.version, flows, messages, metrics: extensionRing(tenant).summary() };
  } finally {
    await context?.close().catch(() => undefined);
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
