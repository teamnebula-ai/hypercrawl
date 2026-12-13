import { afterEach, describe, it, expect, vi } from "vitest";
import { createServer } from "node:http";
import { withDrivablePage } from "@hypercrawl/core";
import { createPlaywrightDriver } from "@hypercrawl/agent";
import { createHttpRequestServerFactory } from "@hypercrawl/mcp-server";
import { BrowserSessionStore } from "../../mcp-server/src/browser-sessions.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createStatelessHttpMcpHandler } from "./http-mcp-handler.js";
import { withFirebaseAuth } from "./auth-gate.js";
import { serveConnectPage } from "./connect-page.js";

describe("phone login flow through a real HyperCrawl browser", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("opens, types, saves domain cookies through MCP, and closes without an extension", async () => {
    // The viewer opens the connect page on 127.0.0.1, a local destination the
    // egress guard refuses by design; the guarded login page itself is routed below.
    vi.stubEnv("HYPERCRAWL_ALLOW_PRIVATE_NETWORK", "1");
    let saved: { domain: string; cookies: unknown[] } | undefined;
    const store = new BrowserSessionStore({ open: async (opts) => {
      const drivable = await withDrivablePage(opts);
      await drivable.page.route("https://login.example.com/**", route => route.fulfill({
        contentType: "text/html", body: new URL(route.request().url()).pathname === "/feed"
          ? '<h1>Signed in as Test Viewer</h1>'
          : '<form action="/feed" method="post"><label>Username<input name="username"></label><label>Password<input type="password" name="password"></label><button>Sign in</button></form><script>document.cookie="fixture=sample; Secure; Path=/"</script>',
      }));
      return { drivable, driver: createPlaywrightDriver(drivable.page) };
    } });
    const factory = createHttpRequestServerFactory({
      version: "test", tenantId: "local", registry: {} as never, fetchHtml: async () => "",
      authImport: async (domain, cookies) => { saved = { domain, cookies }; return { domain, cookieCount: cookies.length, droppedOversized: [] }; },
    }, store);
    const mcp = withFirebaseAuth({ sharedToken: "fixture-key", verify: async () => { throw Error("invalid"); } },
      createStatelessHttpMcpHandler(factory, () => new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })));
    const http = createServer((req, res) => { if (serveConnectPage(req, res)) return; void mcp(req, res, undefined); });
    await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
    const address = http.address() as { port: number };
    const viewer = await withDrivablePage({ headless: true });
    const page = viewer.page;
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`http://127.0.0.1:${address.port}/connect`);
      await page.locator("#key").fill("fixture-key");
      await page.locator("#url").fill("https://login.example.com/");
      await page.locator("#start").click();
      await page.locator("#field option").first().waitFor({ state: "attached" });
      await page.locator("#field").selectOption({ label: "Username" });
      await page.locator("#entry").fill("test-viewer");
      await page.locator("#type").click();
      await expect.poll(async () => await store.get(store.list()[0]!.id)!.drivable.page.locator('[name="username"]').inputValue()).toBe("test-viewer");
      await page.locator("#field").selectOption({ label: "Password" });
      await page.locator("#entry").fill("fixture-password");
      await page.locator("#type").click();
      await expect.poll(async () => await store.get(store.list()[0]!.id)!.drivable.page.locator('[name="password"]').inputValue()).toBe("fixture-password");
      await page.locator("#enter").click();
      await expect.poll(async () => store.list()[0]?.url).toContain("/feed");
      await expect.poll(async () => page.locator("#status").innerText()).toContain("/feed");
      await page.locator("#save").click();
      await expect.poll(async () => page.locator("#status").innerText()).toContain("Saved 1 cookies");
      expect(saved?.domain).toBe("login.example.com"); expect(saved?.cookies).toHaveLength(1);
      expect(store.list()).toEqual([]); expect(await page.locator("#key").inputValue()).toBe("");
    } finally {
      await viewer.close(); await store.closeAll();
      await new Promise<void>(resolve => http.close(() => resolve()));
    }
  }, 60_000);
});
