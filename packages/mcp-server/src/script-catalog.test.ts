/**
 * Authored action scripts outlive the process (Phase 8 C3). With a database the server
 * keeps them in hypercrawl.authored_scripts, each call inside the tenant's RLS context,
 * so a restarted server (or another replica) runs them without authoring again. A healed
 * run is written back as a new version and the earlier version is kept.
 *
 * Browser parts use real Chromium against the loopback fixture microblog; nothing
 * leaves 127.0.0.1. The database part is opt-in: HYPERCRAWL_TEST_SCRIPTS_DATABASE_URL
 * pointing at a scratch database migrated from packages/db/drizzle.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Browser } from "playwright";
import { createPlaywrightDriver } from "@hypercrawl/browser";
import { InMemoryScriptCatalog, ScriptSchema, type Queryable } from "@hypercrawl/scripts";
import { launchTestChromium } from "../../scripts/src/chromium-test-helpers.js";
import { startSite, type RunningSite } from "../../scripts/src/__fixtures__/sites/server.js";
import { XSite } from "../../scripts/src/__fixtures__/sites/x-site.js";
import { postScript } from "../../scripts/src/__fixtures__/post-script.js";
import { createServer, type ServerDeps } from "./index.js";
import { BrowserSessionStore } from "./browser-sessions.js";
import { defaultScriptCatalog, tenantScriptCatalog } from "./script-catalog.js";
import type { TenantQueryRunner } from "./script-receipts.js";

/** A stand-in for authored_scripts: answers the statements PostgresScriptCatalog sends, per tenant context. */
function fakeTable() {
  const rows: Array<{ tenant_id: string; script_id: string; version: number; host: string; script: unknown }> = [];
  const tenants: string[] = [];
  let current = "";
  const q: Queryable = {
    async query(text, values = []) {
      const [tenant, id, v] = values as [string, string, number];
      if (tenant !== current) throw new Error(`row for ${tenant} outside tenant context ${current}`);
      const mine = rows.filter((r) => r.tenant_id === tenant);
      if (/^\s*INSERT/.test(text)) {
        const host = values[3] as string;
        const script = JSON.parse(String(values[4]));
        const at = mine.find((r) => r.script_id === id && r.version === v);
        if (at) Object.assign(at, { host, script });
        else rows.push({ tenant_id: tenant, script_id: id, version: v, host, script });
        return { rows: [] };
      }
      if (/SELECT DISTINCT script_id/.test(text)) return { rows: [...new Set(mine.map((r) => r.script_id))].sort().map((script_id) => ({ script_id })) };
      const ofId = mine.filter((r) => r.script_id === id).sort((a, b) => a.version - b.version);
      if (/SELECT version/.test(text)) return { rows: ofId.map((r) => ({ version: r.version })) };
      if (/AND version = \$3/.test(text)) return { rows: ofId.filter((r) => r.version === v).map((r) => ({ script: r.script })) };
      if (/ORDER BY version DESC/.test(text)) return { rows: ofId.slice(-1).map((r) => ({ script: r.script })) };
      throw new Error(`unexpected SQL: ${text}`);
    },
  };
  const run: TenantQueryRunner = async (tenant, fn) => {
    tenants.push(tenant);
    current = tenant;
    try {
      return await fn(q);
    } finally {
      current = "";
    }
  };
  return { run, rows, tenants };
}

describe("authored scripts across restarts (store level)", () => {
  it("a second catalog over the same table (a restarted server, another replica) has the script at the same version", async () => {
    const table = fakeTable();
    const script = ScriptSchema.parse(postScript());
    await tenantScriptCatalog(table.run, () => "t").put(script);
    const after = tenantScriptCatalog(table.run, () => "t");
    expect(await after.get(script.id)).toEqual(script);
    expect(await after.ids()).toEqual([script.id]);
    expect(await after.versions!(script.id)).toEqual([1]);
    expect(await after.getVersion!(script.id, 1)).toEqual(script);
    // Every call ran in the tenant's own context (RLS), and another tenant sees nothing.
    expect(new Set(table.tenants)).toEqual(new Set(["t"]));
    expect(await tenantScriptCatalog(table.run, () => "u").get(script.id)).toBeUndefined();
  });

  it("the server keeps authored scripts in Postgres whenever a database is configured", () => {
    for (const env of [{ DATABASE_URL: "postgres://db.invalid/x" }, { APP_DATABASE_URL: "postgres://db.invalid/x" }]) {
      const c = defaultScriptCatalog(env, () => "t");
      expect(c).toBeDefined();
      expect(c).not.toBeInstanceOf(InMemoryScriptCatalog);
    }
    expect(defaultScriptCatalog({}, () => "t")).toBeUndefined();
  });
});

let browser: Browser | null = null;
let running: RunningSite<XSite>;
let store: BrowserSessionStore;
let sessionId = "";
const saved: Record<string, string | undefined> = {};
const ENV = ["HYPERCRAWL_ALLOW_PRIVATE_NETWORK", "HYPERCRAWL_SCRIPT_MIN_GAP_S", "DATABASE_URL", "APP_DATABASE_URL"];

beforeAll(async () => {
  for (const k of ENV) saved[k] = process.env[k];
  // The fixture is on loopback: the egress check only admits it with the local-development flag.
  process.env.HYPERCRAWL_ALLOW_PRIVATE_NETWORK = "1";
  // Fixture site only: the minimum gap is a human-pacing guard for real accounts.
  process.env.HYPERCRAWL_SCRIPT_MIN_GAP_S = "0";
  running = await startSite(new XSite());
  browser = (await launchTestChromium()).browser;
  store = new BrowserSessionStore({
    open: async () => {
      const page = await browser!.newPage();
      return { drivable: { close: () => page.close() } as never, driver: createPlaywrightDriver(page) };
    },
  });
  if (browser) sessionId = await store.open({} as never, "t");
}, 60000);

afterAll(async () => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await browser?.close();
  await running?.close();
});

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
  running.site.variant = "v1";
});

async function connect(extra: Partial<ServerDeps> = {}) {
  const deps = {
    version: "test", tenantId: "t", fetchHtml: async () => "<html></html>",
    registry: { listAll: async () => [], findByDomain: async () => [] } as never,
    browserSessions: store, toolsets: "", ...extra,
  } as ServerDeps;
  const server = createServer(deps);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "script-catalog-test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const close = () => Promise.all([client.close(), server.close()]);
  closers.push(close);
  return client;
}

const textOf = (r: unknown) => ((r as { content: Array<{ text?: string }> }).content[0]?.text ?? "");
const payload = (r: unknown) => JSON.parse(textOf(r)) as Record<string, unknown>;
const act = (client: Client, args: Record<string, unknown>, sid = sessionId) =>
  client.callTool({ name: "hypercrawl_act", arguments: { action: "script", sessionId: sid, ...args } });
const listed = async (client: Client, id: string) => {
  const r = await client.callTool({ name: "hypercrawl_status", arguments: { action: "scripts" } });
  return (JSON.parse(textOf(r)) as { scripts: Array<{ id: string; authored: boolean; version?: number; host?: string }> }).scripts.find((s) => s.id === id);
};

describe("authoring and healing write through the catalog", () => {
  it("authoring the same pages again is not a new version", async (ctx) => {
    if (!browser) ctx.skip();
    const catalog = new InMemoryScriptCatalog();
    const client = await connect({ scriptCatalog: catalog });
    for (let i = 0; i < 2; i++) {
      const r = await act(client, { scriptId: "x.post", author: true, url: running.base });
      expect(r.isError, textOf(r)).toBeFalsy();
      expect(payload(r)).toMatchObject({ authored: "x.post", version: 1 });
    }
    expect(await catalog.versions("x.post")).toEqual([1]);
  });

  it("a healed run is saved as the next version, the old version is kept, and the next run needs no heal", async (ctx) => {
    if (!browser) ctx.skip();
    const catalog = new InMemoryScriptCatalog();
    const client = await connect({ scriptCatalog: catalog });
    const a = await act(client, { scriptId: "x.post", author: true, url: running.base });
    expect(a.isError, textOf(a)).toBeFalsy();
    const v1 = await catalog.get("x.post");

    running.site.variant = "minor";
    const healed = await act(client, { scriptId: "x.post", inputs: { text: "heal through the tool" }, confirm: true, idempotencyKey: "heal-1" });
    expect(healed.isError, textOf(healed)).toBeFalsy();
    expect(payload(healed)).toMatchObject({ status: "succeeded", version: 1, healed: true, healedVersion: 2 });
    expect(await catalog.versions("x.post")).toEqual([1, 2]);
    expect(await catalog.getVersion("x.post", 1)).toEqual(v1);
    expect(await listed(client, "x.post")).toMatchObject({ authored: true, version: 2 });

    const next = await act(client, { scriptId: "x.post", inputs: { text: "after the heal" }, confirm: true, idempotencyKey: "heal-2" });
    expect(next.isError, textOf(next)).toBeFalsy();
    const p = payload(next);
    expect(p).toMatchObject({ status: "succeeded", version: 2, healed: false });
    expect(p.healedVersion).toBeUndefined();
    expect((p.structure as Array<{ decision: string }>)[0]?.decision).toBe("reuse");
    expect(await catalog.versions("x.post")).toEqual([1, 2]);
  }, 60000);
});

describe("the same script id authored on two hosts", () => {
  it("each host keeps its own version, and a run uses the version of the host the session is on", async (ctx) => {
    if (!browser) ctx.skip();
    // A second fixture site on another host name (both loopback).
    const other = await startSite(new XSite());
    closers.push(() => other.close());
    const bBase = other.base.replace("127.0.0.1", "localhost");
    const catalog = new InMemoryScriptCatalog();
    const client = await connect({ scriptCatalog: catalog });

    const a = await act(client, { scriptId: "x.post", author: true, url: running.base });
    expect(a.isError, textOf(a)).toBeFalsy();
    expect(payload(a)).toMatchObject({ authored: "x.post", version: 1, host: "127.0.0.1" });
    const b = await act(client, { scriptId: "x.post", author: true, url: bBase });
    expect(b.isError, textOf(b)).toBeFalsy();
    expect(payload(b)).toMatchObject({ authored: "x.post", version: 1, host: "localhost" });
    expect(await catalog.get("x.post", "127.0.0.1")).toMatchObject({ version: 1, site: { host: "127.0.0.1" } });
    expect(await catalog.get("x.post", "localhost")).toMatchObject({ version: 1, site: { host: "localhost" } });

    // Back on the first host: the run is the first host's script, and posts there.
    const nav = await client.callTool({ name: "hypercrawl_act", arguments: { action: "navigate", sessionId, url: running.base } });
    expect(nav.isError, textOf(nav)).toBeFalsy();
    const r = await act(client, { scriptId: "x.post", inputs: { text: "posted on the first host" }, confirm: true, idempotencyKey: "two-hosts-1" });
    expect(r.isError, textOf(r)).toBeFalsy();
    expect(payload(r)).toMatchObject({ status: "succeeded", version: 1 });
    expect(running.site.receipts.filter((x) => x.text === "posted on the first host")).toHaveLength(1);
    expect(other.site.receipts).toHaveLength(0);
  }, 60000);
});

const PG = process.env.HYPERCRAWL_TEST_SCRIPTS_DATABASE_URL;
describe.skipIf(!PG)("authored scripts survive a server restart (Postgres, opt-in)", () => {
  const tenant = `c3-${process.pid}-${Date.now()}`;
  let admin: pg.Client;
  let session = "";
  beforeAll(async () => {
    admin = new pg.Client({ connectionString: PG });
    await admin.connect();
    await admin.query("INSERT INTO hypercrawl.tenants (id, name, slug) VALUES ($1, $1, $1)", [tenant]);
    process.env.DATABASE_URL = PG;
    delete process.env.APP_DATABASE_URL;
    if (browser) session = await store.open({} as never, tenant);
  });
  afterAll(async () => {
    if (session) await store.close(session, tenant);
    const { closeAppDb } = await import("@hypercrawl/db");
    await closeAppDb();
    await admin.query("DELETE FROM hypercrawl.tenants WHERE id = $1", [tenant]);
    await admin.end();
  });

  const rows = async () =>
    (await admin.query("SELECT script_id, version FROM hypercrawl.authored_scripts WHERE tenant_id = $1 ORDER BY script_id, version", [tenant])).rows;

  it("author, restart, and the script is still authored at the same version; the next run does not author again", async (ctx) => {
    if (!browser) ctx.skip();
    const first = await connect({ tenantId: tenant });
    const a = await act(first, { scriptId: "x.post", author: true, url: running.base }, session);
    expect(a.isError, textOf(a)).toBeFalsy();
    expect(payload(a)).toMatchObject({ authored: "x.post", version: 1 });
    expect(await rows()).toEqual([{ script_id: "x.post", version: 1 }]);
    await Promise.all(closers.splice(0).map((c) => c()));

    // A new server: nothing in process memory carries over for this tenant.
    const second = await connect({ tenantId: tenant });
    expect(await listed(second, "x.post")).toMatchObject({ authored: true, version: 1, host: "127.0.0.1" });
    const r = await act(second, { scriptId: "x.post", inputs: { text: "after a restart" }, confirm: true, idempotencyKey: "restart-1" }, session);
    expect(r.isError, textOf(r)).toBeFalsy();
    expect(payload(r)).toMatchObject({ status: "succeeded", version: 1, receipts: "store" });
    expect(running.site.receipts.filter((x) => x.text === "after a restart")).toHaveLength(1);
    expect(await rows()).toEqual([{ script_id: "x.post", version: 1 }]);
  }, 60000);

  it("a heal after the restart is stored as version 2 and version 1 stays", async (ctx) => {
    if (!browser) ctx.skip();
    const server = await connect({ tenantId: tenant });
    running.site.variant = "minor";
    const r = await act(server, { scriptId: "x.post", inputs: { text: "pg heal" }, confirm: true, idempotencyKey: "restart-2" }, session);
    expect(r.isError, textOf(r)).toBeFalsy();
    expect(payload(r)).toMatchObject({ status: "succeeded", healedVersion: 2 });
    expect(await rows()).toEqual([{ script_id: "x.post", version: 1 }, { script_id: "x.post", version: 2 }]);
    await Promise.all(closers.splice(0).map((c) => c()));
    const again = await connect({ tenantId: tenant });
    expect(await listed(again, "x.post")).toMatchObject({ authored: true, version: 2 });
  }, 60000);
});
