/**
 * End-to-end over a REAL Chromium, through the keyless PageDriver from
 * @hypercrawl/browser, against a hand-written fixture board served on loopback.
 * Nothing leaves 127.0.0.1. The browser comes from launchTestChromium (env var,
 * Playwright's pinned build, then any cached Playwright Chromium); the suite skips
 * loudly only when none launches, and fails instead under CI / SCRIPTS_REQUIRE_BROWSER=1.
 *
 * The local POST handler's log is the ground truth: dry run -> nothing received,
 * confirm -> exactly one, repeat confirm -> still one (idempotency).
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { launchTestChromium } from "./chromium-test-helpers.js";
import { createPlaywrightDriver } from "@hypercrawl/browser";
import { ScriptSchema, type Script } from "./schema.js";
import { runScript } from "./runtime.js";
import { verifyPostconditions } from "./verify.js";
import { fromPageDriver, authorPageFingerprint, type ScriptDriver } from "./driver.js";
import { InMemoryIdempotencyStore } from "./idempotency.js";
import { composeHtml, postHtml, type ComposeVariant } from "./__fixtures__/fake-site.js";
import { COMPOSE_DEPS, postScript } from "./__fixtures__/post-script.js";


let server: Server;
let base = "";
let variant: ComposeVariant = "v1";
const posts: Array<{ id: number; text: string }> = [];
const received: string[] = [];

let browser: Browser | null = null;
let page: Page;
let driver: ScriptDriver;
let script: Script;

beforeAll(async () => {
  server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && u.pathname === "/compose") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(composeHtml(variant, posts));
      return;
    }
    if (req.method === "POST" && u.pathname === "/post") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const text = new URLSearchParams(body).get("message") ?? "";
        received.push(text);
        const id = received.length;
        posts.push({ id, text });
        res.writeHead(303, { location: `/post/${id}` });
        res.end();
      });
      return;
    }
    const m = /^\/post\/(\d+)$/.exec(u.pathname);
    if (req.method === "GET" && m) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(postHtml(posts.find((p) => p.id === Number(m[1]))));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  browser = (await launchTestChromium()).browser;
  if (!browser) return;
  page = await browser.newPage();
  driver = fromPageDriver(createPlaywrightDriver(page));

  // Author the compose page's fingerprint from the live page, as an author would.
  await driver.goto(`${base}/compose`, { timeoutMs: 10000 });
  const fingerprint = await authorPageFingerprint(driver, COMPOSE_DEPS);
  const input = postScript({ host: "127.0.0.1", base });
  input.pages![0]!.fingerprint = fingerprint;
  script = ScriptSchema.parse(input);
}, 60000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("verifier over real Chromium", () => {
  it("text typed into the composer but never submitted does not verify", async (ctx) => {
    if (!browser) ctx.skip();
    await driver.goto(`${base}/compose`, { timeoutMs: 10000 });
    await page.fill("#message", "never posted");
    for (const target of [
      [{ by: "text" as const, text: "{{inputs.text}}" }],
      [{ by: "css" as const, selector: "#message" }],
      [{ by: "css" as const, selector: "form" }],
    ]) {
      const s = ScriptSchema.parse({ ...postScript({ host: "127.0.0.1", base }), result: undefined, postconditions: [{ kind: "element_present", target }] });
      const withText = ScriptSchema.parse({
        ...postScript({ host: "127.0.0.1", base }),
        result: undefined,
        postconditions: [{ kind: "element_present", target, containsText: "{{inputs.text}}" }],
      });
      const ctxv = { inputs: { text: "never posted" }, captured: {}, timeoutMs: 300 };
      if (target[0]!.by === "text") expect((await verifyPostconditions(s, driver, ctxv)).ok).toBe(false);
      expect((await verifyPostconditions(withText, driver, ctxv)).ok).toBe(false);
    }
    expect(received).toEqual([]);
    await page.fill("#message", "");
  });
});

describe("script runtime over real Chromium (loopback fixture)", () => {
  const store = new InMemoryIdempotencyStore();

  it("dry run fills the form but the server receives nothing", async (ctx) => {
    if (!browser) ctx.skip();
    const r = await runScript(script, { text: "first post" }, { driver });
    expect(r.status).toBe("dry_run");
    if (r.status === "dry_run") expect(r.stoppedBefore).toBe("submit");
    expect(await page.inputValue("#message")).toBe("first post");
    expect(received).toEqual([]);
  });

  it("confirm posts exactly once and returns the verified post URL", async (ctx) => {
    if (!browser) ctx.skip();
    const r = await runScript(script, { text: "first post" }, { driver, mode: "confirm", store });
    expect(r.status).toBe("succeeded");
    if (r.status === "succeeded") {
      expect(r.resultUrl).toBe(`${base}/post/1`);
      expect(r.structure[0]).toMatchObject({ pageId: "compose", decision: "reuse" });
      expect(r.steps.find((s) => s.stepId === "body")).toMatchObject({ status: "done", locatorIndex: 0 });
    }
    expect(received).toEqual(["first post"]);
  });

  it("the same inputs again are a duplicate and nothing is posted", async (ctx) => {
    if (!browser) ctx.skip();
    const r = await runScript(script, { text: "first post" }, { driver, mode: "confirm", store });
    expect(r.status).toBe("duplicate");
    expect(received).toEqual(["first post"]);
  });

  it("the on-page duplicate check catches a repost even with an empty store", async (ctx) => {
    if (!browser) ctx.skip();
    const r = await runScript(script, { text: "first post" }, { driver, mode: "confirm", store: new InMemoryIdempotencyStore() });
    expect(r.status).toBe("duplicate");
    expect(received).toEqual(["first post"]);
  });

  it("heals over a moderate redesign with the fallback locator and re-verifies", async (ctx) => {
    if (!browser) ctx.skip();
    variant = "healable";
    const r = await runScript(script, { text: "second post" }, { driver, mode: "confirm", store });
    expect(r.status).toBe("succeeded");
    if (r.status === "succeeded") {
      expect(r.healed).toBe(true);
      expect(r.structure[0]?.decision).toBe("heal");
      expect(r.steps.find((s) => s.stepId === "submit")).toMatchObject({ locatorIndex: 1 });
      expect(r.resultUrl).toBe(`${base}/post/2`);
    }
    expect(received).toEqual(["first post", "second post"]);
  });

  it("stops with needs_reauthoring on a full redesign", async (ctx) => {
    if (!browser) ctx.skip();
    variant = "redesign";
    const r = await runScript(script, { text: "third post" }, { driver, mode: "confirm", store });
    expect(r.status).toBe("needs_reauthoring");
    expect(received).toEqual(["first post", "second post"]);
  });
});
