import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasContainerRuntime } from "../../../registry/src/test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "../../../registry/src/runtime-test-helpers.js";
import { asTenant, readAsOwner } from "./schema-test-helpers.js";

let env: RuntimeTestEnv | undefined;
const RUN = hasContainerRuntime();
const bootstrap = readFileSync(fileURLToPath(new URL("../../drizzle/rls_bootstrap.sql", import.meta.url)), "utf8");
if (RUN) beforeAll(async () => {
  env = await startRuntimeTestDb(["A", "B"]);
  await env.admin.query("INSERT INTO hypercrawl.webhooks(tenant_id, event, url, secret) VALUES ('A', 'run.succeeded', 'https://example.com', 'a'), ('B', 'run.failed', 'https://example.org', 'b')");
}, 180_000);
if (RUN) afterAll(async () => stopRuntimeTestDb(env));

describe.skipIf(!RUN)("webhook schema tenant isolation and credential grants", () => {
  it("scopes metadata and writes to the current tenant", async () => {
    expect(await asTenant(env!, "A", "SELECT tenant_id, enabled FROM hypercrawl.webhooks")).toEqual([{ tenant_id: "A", enabled: true }]);
    expect(await asTenant(env!, "B", "SELECT tenant_id FROM hypercrawl.webhooks")).toEqual([{ tenant_id: "B" }]);
    expect(await asTenant(env!, "", "SELECT id FROM hypercrawl.webhooks")).toEqual([]);
    expect(await asTenant(env!, "A", "UPDATE hypercrawl.webhooks SET enabled=false WHERE tenant_id='B' RETURNING id")).toEqual([]);
    await expect(asTenant(env!, "A", "INSERT INTO hypercrawl.webhooks(tenant_id, event, url, secret) VALUES ('B', 'run.failed', 'https://example.com', 'wrong')")).rejects.toMatchObject({ code: "42501" });
    expect(await asTenant(env!, "A", "INSERT INTO hypercrawl.webhooks(tenant_id, event, url, secret) VALUES ('A', 'run.failed', 'https://example.com', 'new') RETURNING tenant_id, enabled"))
      .toEqual([{ tenant_id: "A", enabled: true }]);
  });

  it.each(["A", "B", ""])("denies signing-secret reads for app tenant %j", async (tenant) => {
    for (const projection of ["secret", "*"]) {
      await expect(asTenant(env!, tenant, `SELECT ${projection} FROM hypercrawl.webhooks`))
        .rejects.toMatchObject({ code: "42501" });
    }
  });

  it("retains signing-secret access for the actual restricted service login", async () => {
    expect((await env!.db.execute(sql`SELECT current_user AS role, session_user AS login,
      (SELECT rolsuper FROM pg_roles WHERE rolname=session_user) AS superuser`)).rows)
      .toEqual([{ role: "hypercrawl_service", login: "runtime_test_login", superuser: false }]);
    expect((await env!.db.execute(sql`SELECT tenant_id, secret FROM hypercrawl.webhooks ORDER BY tenant_id`)).rows)
      .toEqual([{ tenant_id: "A", secret: "a" }, { tenant_id: "B", secret: "b" }]);
  });

  it("removes a stale secret-column grant and remains restricted after bootstrap reruns", async () => {
    await env!.admin.query("GRANT SELECT (secret) ON hypercrawl.webhooks TO hypercrawl_app");
    expect(await asTenant(env!, "A", "SELECT secret FROM hypercrawl.webhooks")).toEqual([{ secret: "a" }]);
    for (let pass = 0; pass < 2; pass++) {
      await env!.admin.query(bootstrap);
      await expect(asTenant(env!, "A", "SELECT secret FROM hypercrawl.webhooks")).rejects.toMatchObject({ code: "42501" });
      expect(await asTenant(env!, "A", "SELECT tenant_id, enabled FROM hypercrawl.webhooks")).toEqual([{ tenant_id: "A", enabled: true }]);
    }
  });

  it("reports the migrated schema policy count rather than public policies", async () => {
    const admin = env!.admin, notices: string[] = [];
    const collect = (notice: { message?: string }) => { if (notice.message) notices.push(notice.message); };
    await admin.query("BEGIN");
    admin.on("notice", collect);
    try {
      await admin.query("CREATE TABLE public.policy_count_probe(id text); ALTER TABLE public.policy_count_probe ENABLE ROW LEVEL SECURITY; CREATE POLICY hc_policy_count_probe ON public.policy_count_probe USING (true)");
      await admin.query(bootstrap);
      const expected = (await admin.query("SELECT count(*)::int AS n FROM pg_policies WHERE schemaname='hypercrawl' AND policyname LIKE 'hc_%'")).rows[0].n;
      expect(expected).toBeGreaterThan(1);
      const reported = notices.find((notice) => notice.includes("hc_% policies present:"));
      expect(reported?.match(/present:\s+(\d+)/)?.[1]).toBe(String(expected));
    } finally {
      admin.removeListener("notice", collect);
      await admin.query("ROLLBACK");
    }
  });

  it("forces RLS for an ordinary owner", async () => {
    expect(await readAsOwner(env!, "webhooks")).toEqual([]);
  });
});
