import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "./index.js";
import { buildRestFacadeDeps } from "./rest-wiring.js";
import { classifyCrawlBody, fetchCrawlHtml } from "./site-tools.js";
import type { ServerDeps } from "./index.js";

// Synthetic pages, hand-written.
const BUNDLES = Array.from({ length: 4 }, (_, i) => `<script src="/static/js/chunk-${i}.9f3a1c.js" defer></script>`).join("");
const loadingShell = `<!doctype html><html><head><title>Studio</title></head><body>
<div id="__next"><div class="spinner">Loading...</div></div>${BUNDLES}</body></html>`;
const loginWall = `<!doctype html><html><head><title>Sign in to Acme</title></head><body><main><h1>Sign in to your account</h1>
<form action="/session" method="post"><input type="email" name="email"><input type="password" name="password"><button>Sign in</button></form></main></body></html>`;
const rendered = `<html><body><main><h1>Studio</h1>${Array.from({ length: 6 }, () => "<p>Rendered paragraph with enough words to count as real prose for a reader.</p>").join("")}</main></body></html>`;

function fakeDeps(html: string): ServerDeps {
  return {
    fetchHtml: async () => html,
    registry: { recordRequest: async () => undefined } as unknown as ServerDeps["registry"],
    tenantId: "local",
    version: "test",
  } as ServerDeps;
}

describe("classifyCrawlBody reports the page class", () => {
  it("an app shell that has markdown (Loading...) is APP_SHELL, not ok content", () => {
    const e = classifyCrawlBody(loadingShell);
    expect(e).toMatchObject({ code: "APP_SHELL", retryable: false, pageClass: "app-shell" });
  });

  it("a login wall is AUTH_WALL and not retryable", () => {
    const e = classifyCrawlBody(loginWall, { url: "https://acme.example/reports/q3" });
    expect(e).toMatchObject({ code: "AUTH_WALL", retryable: false, pageClass: "auth-wall" });
    expect(e?.error).toMatch(/sign|account|login/i);
  });

  it("the login page requested at a login URL is not a wall", () => {
    expect(classifyCrawlBody(loginWall, { url: "https://acme.example/login" })).toBeUndefined();
  });

  it("bot blocks keep their codes and gain pageClass bot-block", () => {
    const e = classifyCrawlBody("<html><head><title>Just a moment...</title></head><body><div id='cf-chl-widget'></div>checking your browser</body></html>");
    expect(e).toMatchObject({ code: "CHALLENGE", pageClass: "bot-block" });
  });

  it("an empty mount root keeps EMPTY (non-breaking) and reports pageClass app-shell", () => {
    const e = classifyCrawlBody(`<html><body><div id='__next'></div>${BUNDLES}</body></html>`);
    expect(e).toMatchObject({ code: "EMPTY", pageClass: "app-shell" });
  });

  it("ordinary content is still undefined", () => {
    expect(classifyCrawlBody(rendered)).toBeUndefined();
    expect(classifyCrawlBody("<h1>Coffee</h1>")).toBeUndefined();
  });
});

describe("fetchCrawlHtml sends an app shell to the render path", () => {
  it("retries with load when the first body is a shell that still has some markdown", async () => {
    const waits: Array<string | undefined> = [];
    const html = await fetchCrawlHtml(async (_u, o) => {
      waits.push(o?.waitUntil);
      return o?.waitUntil === "load" ? rendered : loadingShell;
    }, "https://spa.test/", { deadlineAt: 60_000, now: () => 0 });
    expect(waits).toEqual([undefined, "load"]);
    expect(html).toBe(rendered);
  });

  it("does not retry an auth wall (no point rendering a login page again)", async () => {
    const waits: Array<string | undefined> = [];
    await fetchCrawlHtml(async (_u, o) => { waits.push(o?.waitUntil); return loginWall; }, "https://acme.example/r", { deadlineAt: 60_000, now: () => 0 });
    expect(waits).toEqual([undefined]);
  });
});

describe("REST crawl result", () => {
  it("reports pageClass content on success (additive)", async () => {
    const rest = buildRestFacadeDeps(fakeDeps(rendered), {});
    const out = (await rest.crawl("https://x.test/", {})) as { markdown?: string; pageClass?: string };
    expect(out.markdown).toContain("Studio");
    expect(out.pageClass).toBe("content");
  });

  it("returns AUTH_WALL for a sign-in wall instead of ok markdown", async () => {
    const rest = buildRestFacadeDeps(fakeDeps(loginWall), {});
    const out = (await rest.crawl("https://acme.example/reports/q3", {})) as { blocked?: boolean; code?: string; pageClass?: string; markdown?: string };
    expect(out).toMatchObject({ blocked: true, code: "AUTH_WALL", pageClass: "auth-wall" });
    expect(out.markdown).toBeUndefined();
  });

  it("returns APP_SHELL for a shell that never rendered", async () => {
    const rest = buildRestFacadeDeps(fakeDeps(loadingShell), {});
    const out = (await rest.crawl("https://x.test/app", {})) as { blocked?: boolean; code?: string; pageClass?: string };
    expect(out).toMatchObject({ blocked: true, code: "APP_SHELL", pageClass: "app-shell" });
  });

  it("a shell is reported as app-shell for format=html as well", async () => {
    const rest = buildRestFacadeDeps(fakeDeps(loadingShell), {});
    const out = (await rest.crawl("https://x.test/app", { format: "html" })) as { code?: string; pageClass?: string };
    expect(out.pageClass).toBe("app-shell");
  });
});

describe("hypercrawl_crawl MCP tool", () => {
  it("returns an AUTH_WALL envelope as an error with the class", async () => {
    const server = createServer({ version: "test", tenantId: "t", registry: { recordRequest: async () => undefined } as never, fetchHtml: async () => loginWall });
    const client = new Client({ name: "test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const res = await client.callTool({ name: "hypercrawl_crawl", arguments: { url: "https://acme.example/reports/q3" } });
    expect(res.isError).toBe(true);
    const body = JSON.parse((res.content as { text: string }[])[0]!.text) as { code: string; pageClass: string; blocked: boolean };
    expect(body).toMatchObject({ code: "AUTH_WALL", pageClass: "auth-wall", blocked: true });
    await Promise.all([client.close(), server.close()]);
  });
});
