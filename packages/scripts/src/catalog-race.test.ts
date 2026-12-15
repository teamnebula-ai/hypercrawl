/**
 * Two saves racing on one script (two replicas authoring or healing at once) must not
 * overwrite each other's version: each gets its own version number, and every stored
 * version keeps the content it was reported with, so a rollback restores what ran.
 * The Postgres part is opt-in (HYPERCRAWL_TEST_SCRIPTS_DATABASE_URL, a migrated scratch DB).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { saveScriptVersion, sameScriptContent } from "./catalog.js";
import { PostgresScriptCatalog } from "./catalog-pg.js";
import { ScriptSchema, type Script } from "./schema.js";
import { InMemoryScriptCatalog, type ScriptCatalog } from "./scripts/library.js";
import { composeHtml } from "./__fixtures__/fake-site.js";
import { postScript } from "./__fixtures__/post-script.js";

const v1 = ScriptSchema.parse(postScript());
const a = ScriptSchema.parse(postScript({ authoredHtml: composeHtml("healable") }));
const b = ScriptSchema.parse(postScript({ authoredHtml: composeHtml("redesign") }));

async function race(catalog: ScriptCatalog) {
  await saveScriptVersion(catalog, v1);
  const [sa, sb] = await Promise.all([saveScriptVersion(catalog, a), saveScriptVersion(catalog, b)]);
  expect(new Set([sa.version, sb.version])).toEqual(new Set([2, 3]));
  expect(await catalog.versions!(v1.id)).toEqual([1, 2, 3]);
  for (const [saved, content] of [[sa, a], [sb, b]] as Array<[Script, Script]>) {
    expect(sameScriptContent((await catalog.getVersion!(v1.id, saved.version))!, content)).toBe(true);
  }
}

describe("concurrent saves of one script", () => {
  it("in memory: each save gets its own version and none is overwritten", async () => {
    await race(new InMemoryScriptCatalog());
  });

  it("put never replaces a stored version with different content", async () => {
    const c = new InMemoryScriptCatalog([v1]);
    await expect(c.put({ ...a, version: 1 })).rejects.toThrow(/version 1/);
    await c.put(v1);
    expect(sameScriptContent((await c.get(v1.id))!, v1)).toBe(true);
  });
});

const PG = process.env.HYPERCRAWL_TEST_SCRIPTS_DATABASE_URL;
const tenant = `race-${process.pid}-${Date.now()}`;
describe.skipIf(!PG)("concurrent saves in Postgres (opt-in)", () => {
  let client: pg.Client;
  beforeAll(async () => {
    client = new pg.Client({ connectionString: PG });
    await client.connect();
    await client.query("INSERT INTO hypercrawl.tenants (id, name, slug) VALUES ($1, $1, $1)", [tenant]);
  });
  afterAll(async () => {
    await client.query("DELETE FROM hypercrawl.tenants WHERE id = $1", [tenant]);
    await client.end();
  });

  it("each save gets its own version and none is overwritten", async () => {
    await race(new PostgresScriptCatalog(client, tenant));
  });
});
