/**
 * One script id authored on several hosts (Phase 8 W3 fix).
 *
 *  - resolveScriptForUrl picks the host line with the runtime's own host rule (the
 *    script's host or an alias, subdomains included). A host-less pick happens only when
 *    exactly one host line exists; with several and no matching host (about:blank, an
 *    unrelated page) the answer is a typed "host_ambiguous" refusal, never a guess.
 *  - The host-less get is deterministic: the highest version, ties broken by host name.
 *  - The derived idempotency key includes the script's site host, so the same inputs on
 *    two sites are two submissions, while a repeat on one site is still a duplicate.
 *
 * In memory always; Postgres opt-in (HYPERCRAWL_TEST_SCRIPTS_DATABASE_URL, a scratch
 * database migrated from packages/db/drizzle).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { ScriptSchema, type Script } from "./schema.js";
import { InMemoryScriptCatalog, type ScriptCatalog } from "./scripts/library.js";
import { PostgresScriptCatalog } from "./catalog-pg.js";
import { resolveScriptForUrl, saveScriptVersion } from "./catalog.js";
import { deriveIdempotencyKey } from "./template.js";
import { runScript } from "./runtime.js";
import { InMemoryIdempotencyStore } from "./idempotency.js";
import { FakeSite, composeHtml } from "./__fixtures__/fake-site.js";
import { postScript } from "./__fixtures__/post-script.js";

const ID = "hosts:post";
const on = (host: string, opts: { aliases?: string[]; variant?: "v1" | "healable" } = {}): Script => {
  const raw = postScript({ host, base: `http://${host}`, ...(opts.variant ? { authoredHtml: composeHtml(opts.variant) } : {}) });
  return ScriptSchema.parse({ ...raw, id: ID, site: { ...raw.site, hostAliases: opts.aliases ?? [] } });
};

function resolverCases(name: string, fresh: () => Promise<ScriptCatalog>) {
  describe(`resolveScriptForUrl (${name})`, () => {
    it("with two host lines, about:blank (or no url) is a typed refusal naming the hosts, not the highest version", async () => {
      const c = await fresh();
      await saveScriptVersion(c, on("b.test"));
      await saveScriptVersion(c, on("a.test"));
      await saveScriptVersion(c, on("a.test", { variant: "healable" }));
      for (const url of ["about:blank", undefined, "chrome://newtab", "https://elsewhere.test/page"]) {
        const r = await resolveScriptForUrl(c, ID, url);
        expect(r, String(url)).toEqual({ ok: false, reason: "host_ambiguous", hosts: ["a.test", "b.test"] });
      }
    });

    it("picks the line of the url's host, its subdomains and its aliases", async () => {
      const c = await fresh();
      await saveScriptVersion(c, on("a.test"));
      await saveScriptVersion(c, on("a.test", { variant: "healable" }));
      await saveScriptVersion(c, on("b.test", { aliases: ["b-alias.test"] }));
      const pick = async (url: string) => {
        const r = await resolveScriptForUrl(c, ID, url);
        return r.ok ? `${r.script.site.host}@${r.script.version}` : r.reason;
      };
      expect(await pick("https://a.test/compose")).toBe("a.test@2");
      expect(await pick("https://b.test/")).toBe("b.test@1");
      expect(await pick("https://www.b.test/")).toBe("b.test@1");
      expect(await pick("https://B.TEST/x")).toBe("b.test@1");
      expect(await pick("https://b-alias.test/")).toBe("b.test@1");
      expect(await pick("https://m.b-alias.test/")).toBe("b.test@1");
    });

    it("prefers the most specific matching line (a subdomain line over its parent)", async () => {
      const c = await fresh();
      await saveScriptVersion(c, on("example.test"));
      await saveScriptVersion(c, on("sub.example.test"));
      const host = async (url: string) => {
        const r = await resolveScriptForUrl(c, ID, url);
        return r.ok ? r.script.site.host : r.reason;
      };
      expect(await host("https://sub.example.test/")).toBe("sub.example.test");
      expect(await host("https://x.sub.example.test/")).toBe("sub.example.test");
      expect(await host("https://www.example.test/")).toBe("example.test");
    });

    it("with exactly one host line, a page on no line (about:blank) still runs that line", async () => {
      const c = await fresh();
      await saveScriptVersion(c, on("only.test"));
      for (const url of ["about:blank", undefined, "https://elsewhere.test/"]) {
        const r = await resolveScriptForUrl(c, ID, url);
        expect(r.ok && r.script.site.host, String(url)).toBe("only.test");
      }
    });

    it("an id with no line is not authored", async () => {
      const c = await fresh();
      expect(await resolveScriptForUrl(c, "nothing:here", "https://a.test/")).toEqual({ ok: false, reason: "not_authored" });
      expect(await resolveScriptForUrl(c, "nothing:here", undefined)).toEqual({ ok: false, reason: "not_authored" });
    });

    it("lists the host lines of an id, sorted", async () => {
      const c = await fresh();
      await saveScriptVersion(c, on("b.test"));
      await saveScriptVersion(c, on("a.test"));
      expect(await c.hosts!(ID)).toEqual(["a.test", "b.test"]);
      expect(await c.hosts!("nothing:here")).toEqual([]);
    });

    it("the host-less get is deterministic: highest version, ties broken by host name", async () => {
      const c = await fresh();
      await saveScriptVersion(c, on("b.test"));
      await saveScriptVersion(c, on("a.test"));
      expect(await c.get(ID)).toMatchObject({ version: 1, site: { host: "a.test" } });
      await saveScriptVersion(c, on("b.test", { variant: "healable" }));
      expect(await c.get(ID)).toMatchObject({ version: 2, site: { host: "b.test" } });
    });
  });
}

resolverCases("in memory", async () => new InMemoryScriptCatalog());

const PG = process.env.HYPERCRAWL_TEST_SCRIPTS_DATABASE_URL;
const tenants: string[] = [];
let client: pg.Client;
describe.skipIf(!PG)("Postgres (opt-in)", () => {
  beforeAll(async () => {
    client = new pg.Client({ connectionString: PG });
    await client.connect();
  });
  afterAll(async () => {
    await client.query("DELETE FROM hypercrawl.tenants WHERE id = ANY($1)", [tenants]);
    await client.end();
  });
  resolverCases("Postgres", async () => {
    const t = `hosts-${process.pid}-${Date.now()}-${tenants.length}`;
    tenants.push(t);
    await client.query("INSERT INTO hypercrawl.tenants (id, name, slug) VALUES ($1, $1, $1)", [t]);
    return new PostgresScriptCatalog(client, t);
  });
});

describe("the derived idempotency key includes the script's site host", () => {
  const inputs = { text: "same inputs on two sites" };

  it("the same script id and inputs on two hosts derive two keys; one host derives one", () => {
    const a = deriveIdempotencyKey(on("a.test"), inputs, "tenant");
    const b = deriveIdempotencyKey(on("b.test"), inputs, "tenant");
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).not.toBe(a);
    expect(deriveIdempotencyKey(on("a.test", { variant: "healable" }), inputs, "tenant")).toBe(a);
    expect(deriveIdempotencyKey({ ...on("a.test"), version: 7 }, inputs, "tenant")).toBe(a);
  });

  it("a confirm run on each host submits once on each; a repeat on either is a duplicate", async () => {
    const store = new InMemoryIdempotencyStore();
    const siteA = new FakeSite({ origin: "http://a.test" });
    const siteB = new FakeSite({ origin: "http://b.test" });
    const ra = await runScript(on("a.test"), inputs, { driver: siteA, mode: "confirm", store, scope: "tenant" });
    const rb = await runScript(on("b.test"), inputs, { driver: siteB, mode: "confirm", store, scope: "tenant" });
    expect(ra.status).toBe("succeeded");
    expect(rb.status).toBe("succeeded");
    expect(rb.idempotencyKey).not.toBe(ra.idempotencyKey);
    expect(siteA.submits).toEqual([inputs.text]);
    expect(siteB.submits).toEqual([inputs.text]);
    const again = await runScript(on("b.test"), inputs, { driver: siteB, mode: "confirm", store, scope: "tenant" });
    expect(again.status).toBe("duplicate");
    expect(siteB.submits).toHaveLength(1);
  });
});
