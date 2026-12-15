/**
 * Real-Chromium checks for the content wait (HYPERCRAWL_CONTENT_WAIT): a rendered capture whose
 * DOM is still an empty body or an application shell waits for main-content text to appear and
 * stop changing, bounded, before it is captured. Pages that already have content, and sign-in
 * walls, are captured without waiting.
 *
 * Fixtures are minimal synthetic pages served from 127.0.0.1 under the private-network escape
 * hatch. Skipped when no Chromium launches (EGRESS_TEST_CHROMIUM points at a binary when
 * Playwright's own build is absent).
 */
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fetchRenderedDocument } from "./browser.js";
import { classifyPage } from "./page-class.js";
import { htmlToMarkdown } from "./markdown.js";

let server: Server;
let port = 0;
let browser: Browser | null = null;
const executablePath = process.env.EGRESS_TEST_CHROMIUM || undefined;
const saved: Record<string, string | undefined> = {};
const ENV = {
  HYPERCRAWL_ALLOW_PRIVATE_NETWORK: "1",
  HYPERCRAWL_CONTENT_WAIT: "1",
  HYPERCRAWL_CONTENT_WAIT_MS: "3000",
};

const ARTICLE_TEXT = "Late article body text that a reader came for. ".repeat(30);

/**
 * Real app shells ship tens of KB of head markup (styles, preloads, config) with a normal title,
 * so the block check's tiny-stub rule does not see them as shells. The padding gives the
 * fixtures that shape.
 */
const HEAD_BULK = `<style>${".c{color:#123}".repeat(1200)}</style>`;

const page = (res: ServerResponse, body: string, title = "Example App"): void => {
  res.writeHead(200, { "content-type": "text/html" });
  res.end(`<!doctype html><html><head><title>${title}</title>${HEAD_BULK}</head><body>${body}</body></html>`);
};

beforeAll(async () => {
  for (const [k, v] of Object.entries(ENV)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    switch (path) {
      // An app shell whose script injects the article 1.5 s after load.
      case "/late-article":
        return page(res, `<div id="root">Loading…</div><script src="/late.js"></script>`);
      case "/late.js":
        res.writeHead(200, { "content-type": "text/javascript" });
        return res.end(`setTimeout(function(){document.getElementById('root').innerHTML='<main><h1>LATE-ARTICLE-MARKER</h1><p>${ARTICLE_TEXT}</p><p>${ARTICLE_TEXT}</p><p>${ARTICLE_TEXT}</p></main>'}, 1500);`);
      // An app shell that never fills in.
      case "/never-fills":
        return page(res, `<div id="app" data-reactroot></div><noscript>You need to enable JavaScript to run this app.</noscript><script src="/noop.js"></script>`);
      case "/noop.js":
        res.writeHead(200, { "content-type": "text/javascript" });
        return res.end(`window.__booted = true;`);
      // A true sign-in wall, served as HTML.
      case "/account":
        return page(
          res,
          `<main><h1>Sign in to continue</h1><form><label>Email <input type="email" name="email"></label><label>Password <input type="password" name="password"></label><button type="submit">Sign in</button></form><p>Forgot your password?</p></main>`,
          "Sign in",
        );
      // A shell that becomes a sign-in wall after 1 s: the wall is what is captured.
      case "/late-signin":
        return page(res, `<div id="root"></div><script>setTimeout(function(){document.getElementById('root').innerHTML='<main><h1>Welcome back!</h1><form><label>Email <input type="email"></label><label>Password <input type="password"></label><button>Log In</button></form></main>'}, 1000);</script>`, "App");
      // A server-rendered article.
      case "/static":
        return page(res, `<main><h1>Static article</h1>${`<p>${ARTICLE_TEXT}</p>`.repeat(4)}</main><script>window.x = 1</script>`);
      // The initial state sits in a hidden textarea as JSON; the app renders 0.8 s later.
      case "/json-state":
        return page(
          res,
          `<textarea id="init-data" style="display:none">{"__state":{"user":null,"items":[1,2,3],"config":{"api":"https://api.example.com","flags":{"a":true,"b":false}}},"__token":"abc123"}</textarea><div id="root"></div><script>setTimeout(function(){document.getElementById('root').innerHTML='<main><h1>RENDERED-AFTER-STATE</h1><p>${ARTICLE_TEXT}</p><p>${ARTICLE_TEXT}</p></main>'}, 800);</script>`,
        );
      default:
        res.writeHead(404);
        return res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  browser = await chromium.launch({ executablePath }).catch(() => null);
});

afterAll(async () => {
  await browser?.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const url = (p: string): string => `http://127.0.0.1:${port}${p}`;

async function timed(p: string): Promise<{ html: string; ms: number }> {
  const t0 = performance.now();
  const doc = await fetchRenderedDocument(url(p), { browser: browser!, stealth: false });
  return { html: doc.html, ms: performance.now() - t0 };
}

describe("content wait before EMPTY / APP_SHELL (real Chromium)", () => {
  it("captures an article injected 1.5 s after load", async (ctx) => {
    if (!browser) ctx.skip();
    const { html } = await timed("/late-article");
    expect(html).toContain("LATE-ARTICLE-MARKER");
    expect(classifyPage(html, 200, { rendered: true }).class).toBe("content");
  }, 30_000);

  it("gives up on a shell that never fills, within the bound", async (ctx) => {
    if (!browser) ctx.skip();
    const { html, ms } = await timed("/never-fills");
    expect(classifyPage(html, 200, { rendered: true }).class).not.toBe("content");
    // HYPERCRAWL_CONTENT_WAIT_MS=3000 plus browser context and navigation.
    expect(ms).toBeLessThan(6_000);
  }, 30_000);

  it("does not wait on a true sign-in wall, and the wall stays a wall", async (ctx) => {
    if (!browser) ctx.skip();
    const { html, ms } = await timed("/account");
    expect(classifyPage(html, 200, { rendered: true, url: url("/account") }).class).toBe("auth-wall");
    expect(ms).toBeLessThan(1_500);
  }, 30_000);

  it("captures the sign-in wall a shell turns into", async (ctx) => {
    if (!browser) ctx.skip();
    const { html } = await timed("/late-signin");
    expect(html).toContain("Welcome back!");
    expect(classifyPage(html, 200, { rendered: true, url: url("/late-signin") }).class).toBe("auth-wall");
  }, 30_000);

  it("adds no wait to a server-rendered article", async (ctx) => {
    if (!browser) ctx.skip();
    const { html, ms } = await timed("/static");
    expect(html).toContain("Static article");
    expect(ms).toBeLessThan(1_500);
  }, 30_000);

  it("waits past a hidden JSON state blob for the rendered page", async (ctx) => {
    if (!browser) ctx.skip();
    const { html } = await timed("/json-state");
    expect(html).toContain("RENDERED-AFTER-STATE");
    expect(htmlToMarkdown(html)).not.toContain('"__state"');
  }, 30_000);
});
