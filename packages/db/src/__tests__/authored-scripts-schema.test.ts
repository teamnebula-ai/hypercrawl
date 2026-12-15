import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasContainerRuntime } from "../../../registry/src/test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "../../../registry/src/runtime-test-helpers.js";
import * as schema from "../schema.js";
import { asTenant, readAsOwner } from "./schema-test-helpers.js";

const drizzleDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../drizzle");

it("migration 0030 adds authored_scripts with a number no other migration uses", () => {
  const journal = JSON.parse(readFileSync(join(drizzleDir, "meta/_journal.json"), "utf8")) as { entries: Array<{ idx: number; tag: string; when: number }> };
  const tags = journal.entries.map((e) => e.tag);
  expect(tags).toContain("0030_authored_scripts");
  const numbers = tags.map((t) => t.slice(0, 4));
  expect(new Set(numbers).size).toBe(numbers.length);
  expect(journal.entries.map((e) => e.idx)).toEqual(journal.entries.map((_, i) => i));
  const at = tags.indexOf("0030_authored_scripts");
  expect(journal.entries[at]!.when).toBeGreaterThan(journal.entries[at - 1]!.when);
  expect(readFileSync(join(drizzleDir, "rollback/0030_authored_scripts.down.sql"), "utf8")).toMatch(/DROP TABLE IF EXISTS "hypercrawl"\."authored_scripts"/);
  expect("authoredScripts" in schema).toBe(true);
});

it("migration 0031 keys authored script versions by host, after 0030 and with its own rollback", () => {
  const journal = JSON.parse(readFileSync(join(drizzleDir, "meta/_journal.json"), "utf8")) as { entries: Array<{ idx: number; tag: string; when: number }> };
  const tags = journal.entries.map((e) => e.tag);
  const at = tags.indexOf("0031_authored_scripts_host");
  expect(at).toBe(tags.indexOf("0030_authored_scripts") + 1);
  expect(journal.entries[at]!.when).toBeGreaterThan(journal.entries[at - 1]!.when);
  const up = readFileSync(join(drizzleDir, "0031_authored_scripts_host.sql"), "utf8");
  expect(up).toMatch(/UNIQUE\("tenant_id","script_id","host","version"\)/);
  expect(readFileSync(join(drizzleDir, "rollback/0031_authored_scripts_host.down.sql"), "utf8")).toMatch(/uq_authored_scripts_tenant_script_version/);
  // 0030 is never edited: its original constraint stays in its own file.
  expect(readFileSync(join(drizzleDir, "0030_authored_scripts.sql"), "utf8")).toMatch(/UNIQUE\("tenant_id","script_id","version"\)/);
});

let env: RuntimeTestEnv | undefined;
const RUN = hasContainerRuntime();
const row = (t: string, id = "board.test:post", version = 1) =>
  `INSERT INTO hypercrawl.authored_scripts(tenant_id, script_id, version, host, script)
   VALUES ('${t}', '${id}', ${version}, 'board.test', '{"id":"${id}"}')`;

if (RUN) beforeAll(async () => {
  env = await startRuntimeTestDb(["A", "B"]);
  await env.admin.query(`${row("A")}; ${row("B")}`);
}, 180_000);
if (RUN) afterAll(async () => stopRuntimeTestDb(env));

describe.skipIf(!RUN)("authored_scripts schema", () => {
  it("scopes rows and writes to the current tenant", async () => {
    expect(await asTenant(env!, "A", "SELECT tenant_id FROM hypercrawl.authored_scripts")).toEqual([{ tenant_id: "A" }]);
    expect(await asTenant(env!, "A", "UPDATE hypercrawl.authored_scripts SET host='x.test' WHERE tenant_id='B' RETURNING id")).toEqual([]);
    await expect(asTenant(env!, "A", row("B", "other"))).rejects.toMatchObject({ code: "42501" });
  });

  it("keeps one row per tenant, script and version; versions are positive", async () => {
    await expect(env!.admin.query(row("A"))).rejects.toMatchObject({ code: "23505" });
    await env!.admin.query(row("A", "board.test:post", 2));
    await expect(env!.admin.query(row("A", "board.test:post", 0))).rejects.toMatchObject({ code: "23514" });
  });

  it("keeps one version line per host: the same script id and version on another host is its own row", async () => {
    const onHost = (host: string, version: number) =>
      `INSERT INTO hypercrawl.authored_scripts(tenant_id, script_id, version, host, script)
       VALUES ('A', 'x.post', ${version}, '${host}', '{"id":"x.post"}')`;
    await env!.admin.query(onHost("a.test", 1));
    await env!.admin.query(onHost("b.test", 1));
    await expect(env!.admin.query(onHost("b.test", 1))).rejects.toMatchObject({ code: "23505" });
  });

  it("requires an existing tenant and stamps created/updated times", async () => {
    await expect(env!.admin.query(row("nobody"))).rejects.toMatchObject({ code: "23503" });
    const { rows } = await env!.admin.query("SELECT created_at, updated_at FROM hypercrawl.authored_scripts WHERE tenant_id = 'A' AND version = 1");
    expect(rows[0].created_at).toBeInstanceOf(Date);
    expect(rows[0].updated_at).toBeInstanceOf(Date);
  });

  it("forces RLS for an ordinary owner", async () => {
    expect(await readAsOwner(env!, "authored_scripts")).toEqual([]);
  });
});
