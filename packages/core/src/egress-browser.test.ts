/**
 * Real-Chromium check of the Playwright redirect gap: a navigation whose redirect
 * chain ends at a refused address must never send that hop. Skipped when no
 * Playwright Chromium is installed.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { installEgressRouteGuard } from "./egress.js";

let server: Server;
let port = 0;
let browser: Browser | null = null;
const hits: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = req.url ?? "/";
    hits.push(path);
    if (path === "/a") {
      res.writeHead(302, { location: "/b" });
      res.end();
    } else if (path === "/b") {
      // Loopback by name: refused by the policy even though 127.0.0.1 is trusted.
      res.writeHead(302, { location: `http://localhost:${port}/secret` });
      res.end();
    } else if (path === "/hop") {
      res.writeHead(301, { location: "/ok" });
      res.end();
    } else {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<title>${path}</title>${path}`);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  browser = await chromium.launch({ executablePath: process.env.EGRESS_TEST_CHROMIUM || undefined }).catch(() => null);
});

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("installEgressRouteGuard in Chromium", () => {
  it("checks every navigation redirect hop before the browser sends it", async (ctx) => {
    if (!browser) ctx.skip();
    const context = await browser!.newContext();
    const blocked: string[] = [];
    await installEgressRouteGuard(context, {
      allowPrivate: false,
      trustedAddresses: ["127.0.0.1"],
      onBlocked: (url) => blocked.push(url),
    });
    const page = await context.newPage();
    try {
      hits.length = 0;
      await page.goto(`http://127.0.0.1:${port}/hop`);
      expect(await page.title()).toBe("/ok");
      // The guard walks /hop -> /ok, then the browser follows the vetted chain itself.
      expect(hits).toEqual(["/hop", "/ok", "/ok"]);
      expect(page.url()).toBe(`http://127.0.0.1:${port}/ok`);

      hits.length = 0;
      await expect(page.goto(`http://127.0.0.1:${port}/a`)).rejects.toThrow(/ERR_BLOCKED_BY_CLIENT|ERR_ABORTED/);
      // The guard walked /a -> /b, saw /b redirect to a loopback name, and aborted
      // before /secret was requested.
      expect(hits).toEqual(["/a", "/b"]);
      expect(blocked).toEqual([`http://localhost:${port}/secret`]);
    } finally {
      await context.close();
    }
  }, 30_000);
});
