/**
 * Confirmed ref-step commits over MCP keep receipts in the action-script receipts store
 * (HYPERCRAWL_SNAPSHOT, Phase 8 C6): hypercrawl_act action=step with confirm:true claims a
 * receipt (tenant, idempotencyKey; script id "ref-step") before it presses. A repeat with the
 * same key, in this server or a restarted one over the same store, is refused as
 * duplicate_commit and posts nothing. In memory always; against Postgres when
 * HYPERCRAWL_TEST_RECEIPTS_DATABASE_URL points at a migrated scratch database with tenant "A".
 */
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { chromium, type Browser } from "playwright";
import { createPlaywrightDriverPage } from "@hypercrawl/browser";
import { InMemoryIdempotencyStore, type IdempotencyStore } from "@hypercrawl/scripts";
import { createServer, type ServerDeps } from "./index.js";
import { BrowserSessionStore } from "./browser-sessions.js";
import { sessionDriver } from "./session-driver.js";
import { pgTenantRunner, tenantReceiptStore } from "./script-receipts.js";

vi.setConfig({ testTimeout: 60_000 });

const PAGE = `<!doctype html><html><head><title>Compose</title></head><body><main><h1>Compose</h1>
<form action="/sent" method="post"><label>Message <input name="m"></label><button type="submit">Send</button></form>
</main></body></html>`;

let sent: string[] = [];
let http: Server;
let base = "";
let browser: Browser | null = null;
try {
  browser = await chromium.launch({ headless: true });
} catch {
  browser = null;
}
const real = browser ? it : it.skip;

beforeAll(async () => {
  http = createHttpServer((req, res) => {
    if (req.method === "POST" && req.url === "/sent") {
      let body = "";
      req.on("data", (c) => (body += String(c)));
      req.on("end", () => {
        sent.push(new URLSearchParams(body).get("m") ?? "");
        res.writeHead(303, { location: "/done" });
        res.end();
      });
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(req.url === "/done" ? "<html><head><title>Sent</title></head><body><h1>Sent</h1></body></html>" : PAGE);
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await browser?.close();
  await new Promise<void>((r) => http.close(() => r()));
});

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
  delete process.env.HYPERCRAWL_SNAPSHOT;
});

const textOf = (r: unknown) => ((r as { content: Array<{ text?: string }> }).content[0]?.text ?? "");

/** One MCP server with one open real-Chromium session on the loopback form. */
async function serverWith(store: IdempotencyStore, tenantId: string) {
  process.env.HYPERCRAWL_SNAPSHOT = "1";
  const ctx = await browser!.newContext();
  closers.push(() => ctx.close());
  let page: import("playwright").Page | undefined;
  const sessions = new BrowserSessionStore({
    maxSessions: 1,
    open: async () => {
      page = await ctx.newPage();
      await page.goto(`${base}/`);
      const p = page;
      return { drivable: { page: p as never, close: () => p.close() }, driver: sessionDriver(createPlaywrightDriverPage(p)) };
    },
  });
  closers.push(() => sessions.dispose());
  const sessionId = await sessions.open({}, tenantId);
  const deps = {
    version: "test", tenantId, fetchHtml: async () => "<html></html>",
    registry: { listAll: async () => [], findByDomain: async () => [] } as never,
    browserSessions: sessions, scriptIdempotencyStore: store,
    authList: async () => [], authDelete: async () => 1, accountList: async () => [], accountRemove: async () => 1,
    doctor: async () => [],
  } as unknown as ServerDeps;
  const server = createServer({ ...deps, toolsets: "" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "receipts-test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  closers.push(() => Promise.all([client.close(), server.close()]));
  const act = (args: Record<string, unknown>) => client.callTool({ name: "hypercrawl_act", arguments: { sessionId, ...args } });
  /** Navigate to the form, fill it, click Send with confirm:true. */
  const send = async (text: string, extra: Record<string, unknown> = {}) => {
    // Back on the form, as a retrying agent would be.
    await page!.goto(`${base}/`);
    const obs = textOf(await act({ action: "observe" }));
    const id = /^snapshotId: (s\w+)/.exec(obs)![1]!;
    const ref = (role: string, name: string) => new RegExp(`${role} "${name}"[^@\\n]*(@e\\d+)`).exec(obs)![1];
    const filled = JSON.parse(textOf(await act({ action: "step", snapshotId: id, op: "fill", ref: ref("textbox", "Message"), text }))) as { snapshotId: string };
    const r = await act({ action: "step", snapshotId: filled.snapshotId, op: "click", ref: ref("button", "Send"), confirm: true, ...extra });
    return { isError: r.isError === true, body: JSON.parse(textOf(r)) as Record<string, unknown> };
  };
  return { act, send };
}

async function repeatedStepPostsOnce(store: IdempotencyStore, tenantId: string) {
  sent = [];
  const key = `ref-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const one = await serverWith(store, tenantId);
  const first = await one.send("hello", { idempotencyKey: key });
  expect(first.isError).toBe(false);
  expect(first.body).toMatchObject({ ok: true, committed: true, url: `${base}/done`, receipt: { key, status: "succeeded" } });
  expect(sent).toEqual(["hello"]);

  const again = await one.send("hello", { idempotencyKey: key });
  expect(again.isError).toBe(true);
  expect(again.body).toMatchObject({ ok: false, code: "duplicate_commit", receipt: { key, status: "succeeded" } });
  expect(sent).toEqual(["hello"]);

  // A restarted server (a new process, another replica) over the same store.
  const two = await serverWith(store, tenantId);
  const replay = await two.send("hello", { idempotencyKey: key });
  expect(replay.body).toMatchObject({ ok: false, code: "duplicate_commit" });
  expect(sent).toEqual(["hello"]);

  // Without a key the step derives one from the page, the control and the field values.
  const d1 = await two.send("derived words");
  expect(d1.body).toMatchObject({ ok: true, committed: true });
  const d2 = await two.send("derived words");
  expect(d2.body).toMatchObject({ ok: false, code: "duplicate_commit" });
  expect(sent).toEqual(["hello", "derived words"]);
}

describe("receipts for confirmed ref steps over MCP", () => {
  real("a repeated confirmed step does not post twice (in-memory receipts)", async () => {
    await repeatedStepPostsOnce(new InMemoryIdempotencyStore(), "t");
  });
});

const PG = process.env.HYPERCRAWL_TEST_RECEIPTS_DATABASE_URL;
describe.skipIf(!PG || !browser)("receipts for confirmed ref steps over MCP, Postgres (opt-in)", () => {
  it("a repeated confirmed step does not post twice (script_action_receipts)", async () => {
    process.env.DATABASE_URL = PG;
    try {
      await repeatedStepPostsOnce(tenantReceiptStore(pgTenantRunner), "A");
    } finally {
      const { closeAppDb } = await import("@hypercrawl/db");
      await closeAppDb();
    }
  });
});
