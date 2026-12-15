/**
 * PostgresScriptCatalog over hypercrawl.authored_scripts (db migration 0030, FORCE RLS).
 *
 * The database part is opt-in: set HYPERCRAWL_TEST_SCRIPTS_DATABASE_URL to a scratch
 * database migrated from packages/db/drizzle (bench/exp/setup-arm-db.sh). The test
 * creates its own tenants. Skipped otherwise.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import * as catalogPg from "./catalog-pg.js";
import { PostgresScriptCatalog, AUTHORED_SCRIPTS_TABLE } from "./catalog-pg.js";
import { healScript, rollbackScript, saveScriptVersion } from "./catalog.js";
import { runScript } from "./runtime.js";
import { InMemoryIdempotencyStore } from "./idempotency.js";
import { ScriptSchema } from "./schema.js";
import { FakeSite, composeHtml } from "./__fixtures__/fake-site.js";
import { postScript } from "./__fixtures__/post-script.js";

it("ships no ad-hoc DDL: the table comes only from the db migration", () => {
  expect(AUTHORED_SCRIPTS_TABLE).toBe("hypercrawl.authored_scripts");
  expect(Object.keys(catalogPg).some((k) => /DDL|ensure/i.test(k))).toBe(false);
});

it("reads and writes each host's own version line: the host is part of the lookup and of the conflict key", async () => {
  const seen: Array<{ text: string; values: unknown[] }> = [];
  const db = {
    async query(text: string, values: unknown[] = []) {
      seen.push({ text, values });
      return { rows: /^\s*INSERT/.test(text) ? [{ id: "row" }] : [] };
    },
  };
  const c = new PostgresScriptCatalog(db, "t");
  await c.get("x.post", "a.test");
  expect(seen.at(-1)!.text).toMatch(/host = \$3/);
  expect(seen.at(-1)!.values).toEqual(["t", "x.post", "a.test"]);
  await c.put(ScriptSchema.parse(postScript({ host: "a.test", base: "http://a.test" })));
  expect(seen.at(-1)!.text).toMatch(/ON CONFLICT \(tenant_id, script_id, host, version\)/);
  // No host: the per-id lookup, unchanged.
  await c.get("x.post");
  expect(seen.at(-1)!.values).toEqual(["t", "x.post"]);
});

const PG = process.env.HYPERCRAWL_TEST_SCRIPTS_DATABASE_URL;
const suffix = `${process.pid}-${Date.now()}`;
const TA = `cat-a-${suffix}`;
const TB = `cat-b-${suffix}`;
let client: pg.Client;

describe.skipIf(!PG)("PostgresScriptCatalog (migrated schema, opt-in)", () => {
  beforeAll(async () => {
    client = new pg.Client({ connectionString: PG });
    await client.connect();
    for (const t of [TA, TB]) await client.query("INSERT INTO hypercrawl.tenants (id, name, slug) VALUES ($1, $1, $1)", [t]);
  });
  afterAll(async () => {
    await client.query("DELETE FROM hypercrawl.tenants WHERE id = ANY($1)", [[TA, TB]]);
    await client.end();
  });

  const v1 = ScriptSchema.parse(postScript());

  it("a script put by one instance is read back, whole, by a new instance (a restart)", async () => {
    await new PostgresScriptCatalog(client, TA).put(v1);
    const after = new PostgresScriptCatalog(client, TA);
    expect(await after.get(v1.id)).toEqual(v1);
    expect(await after.ids()).toEqual([v1.id]);
    expect(await after.versions(v1.id)).toEqual([1]);
    const { rows } = await client.query(`SELECT host, version, created_at, updated_at FROM ${AUTHORED_SCRIPTS_TABLE} WHERE tenant_id = $1`, [TA]);
    expect(rows).toEqual([expect.objectContaining({ host: "board.test", version: 1 })]);
    expect(rows[0].created_at).toBeInstanceOf(Date);
  });

  it("scripts are per tenant", async () => {
    expect(await new PostgresScriptCatalog(client, TB).get(v1.id)).toBeUndefined();
    expect(await new PostgresScriptCatalog(client, TB).ids()).toEqual([]);
  });

  it("a healed script is a new version and the old one stays for rollback", async () => {
    const c = new PostgresScriptCatalog(client, TA);
    const pages = new Map<string, string>();
    const r = await runScript(v1, { text: "pg heal" }, {
      driver: new FakeSite({ variant: "healable" }), mode: "confirm", store: new InMemoryIdempotencyStore(), onPageChecked: (id, html) => void pages.set(id, html),
    });
    const saved = await saveScriptVersion(c, healScript(v1, r, pages)!);
    expect(saved.version).toBe(2);
    expect(await c.versions(v1.id)).toEqual([1, 2]);
    expect((await c.get(v1.id))?.version).toBe(2);
    expect(await c.getVersion(v1.id, 1)).toEqual(v1);
    const back = await rollbackScript(c, v1.id, 1);
    expect(back.version).toBe(3);
    expect((await new PostgresScriptCatalog(client, TA).get(v1.id))?.steps).toEqual(v1.steps);
  });

  it("the same script id on two hosts keeps one version line per host, across a restart", async () => {
    const id = "two-hosts:post";
    const onA = ScriptSchema.parse({ ...postScript(), id });
    const onB = ScriptSchema.parse({ ...postScript({ host: "other.test", base: "http://other.test" }), id });
    const c = new PostgresScriptCatalog(client, TB);
    expect((await saveScriptVersion(c, onA)).version).toBe(1);
    expect((await saveScriptVersion(c, onB)).version).toBe(1);
    const after = new PostgresScriptCatalog(client, TB);
    expect(await after.get(id, "board.test")).toEqual(onA);
    expect(await after.get(id, "other.test")).toEqual(onB);
    expect(await after.versions(id, "other.test")).toEqual([1]);
    expect(await after.getVersion(id, 1, "board.test")).toEqual(onA);
    const changedA = ScriptSchema.parse({ ...postScript({ authoredHtml: composeHtml("healable") }), id });
    expect((await saveScriptVersion(after, changedA)).version).toBe(2);
    expect(await after.get(id, "other.test")).toEqual(onB);
    // Without a host: the per-id behaviour, the highest version of the id.
    expect(await after.get(id)).toMatchObject({ version: 2, site: { host: "board.test" } });
  });

  it("refuses a tenant that does not exist (the migration's FK)", async () => {
    await expect(new PostgresScriptCatalog(client, `nobody-${suffix}`).put(v1)).rejects.toMatchObject({ code: "23503" });
  });
});
