/**
 * One script id authored on two hosts, run through hypercrawl_act action=script
 * (Phase 8 W3 fix).
 *
 *  - From a page on neither host (about:blank) the run is refused with a typed error
 *    (SCRIPT_HOST_AMBIGUOUS) that names the hosts and asks for url; it never picks the
 *    highest version on some other site.
 *  - On each host the run uses that host's own version line.
 *  - The same inputs on the two hosts are two submissions (distinct derived keys), each
 *    submitted once; a repeat on a host is a duplicate.
 *
 * Real Chromium against two loopback fixture microblogs (127.0.0.1 and localhost);
 * nothing leaves the machine. In memory always; Postgres (catalog and receipts) opt-in
 * with HYPERCRAWL_TEST_SCRIPTS_DATABASE_URL.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Browser } from "playwright";
import { createPlaywrightDriver } from "@hypercrawl/browser";
import { InMemoryScriptCatalog } from "@hypercrawl/scripts";
import { launchTestChromium } from "../../scripts/src/chromium-test-helpers.js";
import { startSite, type RunningSite } from "../../scripts/src/__fixtures__/sites/server.js";
import { XSite } from "../../scripts/src/__fixtures__/sites/x-site.js";
import { createServer, type ServerDeps } from "./index.js";
import { BrowserSessionStore } from "./browser-sessions.js";

let browser: Browser | null = null;
let siteA: RunningSite<XSite>;
let siteB: RunningSite<XSite>;
let baseB = "";
let store: BrowserSessionStore;
const saved: Record<string, string | undefined> = {};
const ENV = ["HYPERCRAWL_ALLOW_PRIVATE_NETWORK", "HYPERCRAWL_SCRIPT_MIN_GAP_S", "DATABASE_URL", "APP_DATABASE_URL"];

beforeAll(async () => {
  for (const k of ENV) saved[k] = process.env[k];
  process.env.HYPERCRAWL_ALLOW_PRIVATE_NETWORK = "1";
  process.env.HYPERCRAWL_SCRIPT_MIN_GAP_S = "0";
  delete process.env.DATABASE_URL;
  delete process.env.APP_DATABASE_URL;
  browser = (await launchTestChromium()).browser;
  store = new BrowserSessionStore({
    open: async () => {
      const page = await browser!.newPage();
      return { drivable: { close: () => page.close() } as never, driver: createPlaywrightDriver(page) };
    },
  });
}, 60000);

afterAll(async () => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await browser?.close();
});

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
});

async function connect(extra: Partial<ServerDeps>) {
  const deps = {
    version: "test", tenantId: "t", fetchHtml: async () => "<html></html>",
    registry: { listAll: async () => [], findByDomain: async () => [] } as never,
    browserSessions: store, toolsets: "", ...extra,
  } as ServerDeps;
  const server = createServer(deps);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "script-hosts-test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  closers.push(() => Promise.all([client.close(), server.close()]));
  return client;
}

const textOf = (r: unknown) => ((r as { content: Array<{ text?: string }> }).content[0]?.text ?? "");
const payload = (r: unknown) => JSON.parse(textOf(r)) as Record<string, unknown>;

/** The two-host scenario, against whatever catalog and receipts the server was given. */
async function twoHosts(client: Client, tenant: string) {
  siteA = await startSite(new XSite());
  siteB = await startSite(new XSite());
  closers.push(() => Promise.all([siteA.close(), siteB.close()]));
  baseB = siteB.base.replace("127.0.0.1", "localhost");
  const sid = await store.open({} as never, tenant);
  closers.push(() => store.close(sid, tenant));
  const act = (args: Record<string, unknown>, session = sid) => client.callTool({ name: "hypercrawl_act", arguments: { action: "script", sessionId: session, ...args } });
  const navigate = (url: string) => client.callTool({ name: "hypercrawl_act", arguments: { action: "navigate", sessionId: sid, url } });

  // Host A: version 1. Host B: versions 1 and 2 (re-authored after a change), so B's line is the highest.
  const a = await act({ scriptId: "x.post", author: true, url: siteA.base });
  expect(a.isError, textOf(a)).toBeFalsy();
  expect(payload(a)).toMatchObject({ version: 1, host: "127.0.0.1" });
  siteB.site.variant = "minor";
  expect((await act({ scriptId: "x.post", author: true, url: baseB })).isError).toBeFalsy();
  siteB.site.variant = "v1";
  const b2 = await act({ scriptId: "x.post", author: true, url: baseB });
  expect(b2.isError, textOf(b2)).toBeFalsy();
  expect(payload(b2)).toMatchObject({ version: 2, host: "localhost" });

  // From about:blank (a fresh session; authoring navigated the first one): a typed refusal, nothing submitted anywhere.
  const blank = await store.open({} as never, tenant);
  closers.push(() => store.close(blank, tenant));
  const text = `same inputs ${tenant}`;
  const refused = await act({ scriptId: "x.post", inputs: { text }, confirm: true, idempotencyKey: `blank-${tenant}` }, blank);
  expect(refused.isError).toBe(true);
  expect(textOf(refused)).toMatch(/SCRIPT_HOST_AMBIGUOUS/);
  expect(textOf(refused)).toMatch(/127\.0\.0\.1/);
  expect(textOf(refused)).toMatch(/localhost/);
  expect(textOf(refused)).toMatch(/\burl\b/);
  expect(siteA.site.receipts).toHaveLength(0);
  expect(siteB.site.receipts).toHaveLength(0);

  // From about:blank with url: that host's line (a dry run; nothing submitted).
  const dry = await act({ scriptId: "x.post", inputs: { text }, url: siteA.base }, blank);
  expect(dry.isError, textOf(dry)).toBeFalsy();
  expect(payload(dry)).toMatchObject({ status: "dry_run", version: 1 });

  // On host A: A's version, submitted on A only.
  expect((await navigate(siteA.base)).isError).toBeFalsy();
  const onA = await act({ scriptId: "x.post", inputs: { text }, confirm: true, idempotencyKey: `a-${tenant}` });
  expect(onA.isError, textOf(onA)).toBeFalsy();
  expect(payload(onA)).toMatchObject({ status: "succeeded", version: 1 });

  // On host B, the same inputs: B's version, and a real submission on B (not A's receipt).
  expect((await navigate(baseB)).isError).toBeFalsy();
  const onB = await act({ scriptId: "x.post", inputs: { text }, confirm: true, idempotencyKey: `b-${tenant}` });
  expect(onB.isError, textOf(onB)).toBeFalsy();
  expect(payload(onB)).toMatchObject({ status: "succeeded", version: 2 });
  expect(payload(onB).idempotencyKey).not.toBe(payload(onA).idempotencyKey);
  expect(siteA.site.receipts.filter((r) => r.text === text)).toHaveLength(1);
  expect(siteB.site.receipts.filter((r) => r.text === text)).toHaveLength(1);

  // A repeat on B under a new verb key: the runtime's receipt blocks it.
  const again = await act({ scriptId: "x.post", inputs: { text }, confirm: true, idempotencyKey: `b2-${tenant}` });
  expect(payload(again)).toMatchObject({ status: "duplicate" });
  expect(siteB.site.receipts.filter((r) => r.text === text)).toHaveLength(1);
  return { onA: payload(onA), onB: payload(onB) };
}

describe("one script id on two hosts (in memory)", () => {
  it("about:blank is a typed refusal; each host runs its own version and submits once", async (ctx) => {
    if (!browser) ctx.skip();
    const client = await connect({ scriptCatalog: new InMemoryScriptCatalog(), tenantId: "t" });
    await twoHosts(client, "t");
  }, 90000);
});

const PG = process.env.HYPERCRAWL_TEST_SCRIPTS_DATABASE_URL;
describe.skipIf(!PG)("one script id on two hosts (Postgres catalog and receipts, opt-in)", () => {
  const tenant = `hosts-${process.pid}-${Date.now()}`;
  let admin: pg.Client;
  beforeAll(async () => {
    admin = new pg.Client({ connectionString: PG });
    await admin.connect();
    await admin.query("INSERT INTO hypercrawl.tenants (id, name, slug) VALUES ($1, $1, $1)", [tenant]);
    process.env.DATABASE_URL = PG;
  });
  afterAll(async () => {
    const { closeAppDb } = await import("@hypercrawl/db");
    await closeAppDb();
    delete process.env.DATABASE_URL;
    await admin.query("DELETE FROM hypercrawl.tenants WHERE id = $1", [tenant]);
    await admin.end();
  });

  it("about:blank is a typed refusal; each host runs its own version and submits once", async (ctx) => {
    if (!browser) ctx.skip();
    const client = await connect({ tenantId: tenant });
    const { onA, onB } = await twoHosts(client, tenant);
    expect(onA.receipts).toBe("store");
    const { rows } = await admin.query(
      "SELECT idempotency_key, status FROM hypercrawl.script_action_receipts WHERE tenant_id = $1 AND script_id = 'x.post' ORDER BY created_at",
      [tenant],
    );
    expect(rows.map((r) => r.idempotency_key).sort()).toEqual([onA.idempotencyKey, onB.idempotencyKey].sort());
    expect(rows.every((r) => r.status === "succeeded")).toBe(true);
  }, 90000);
});
