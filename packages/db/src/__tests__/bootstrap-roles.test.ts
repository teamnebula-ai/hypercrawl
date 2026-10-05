import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasContainerRuntime, startRegistryTestDb, stopRegistryTestDb, type RegistryTestEnv } from "../../../registry/src/test-helpers.js";
import { asTenant } from "./schema-test-helpers.js";

const bootstrap = readFileSync(fileURLToPath(new URL("../../drizzle/rls_bootstrap.sql", import.meta.url)), "utf8");
const RUN = hasContainerRuntime();
let env: RegistryTestEnv | undefined;
if (RUN) beforeAll(async () => {
  env = await startRegistryTestDb(["A", "B"]);
  await env.admin.query("INSERT INTO hypercrawl.registry_entries(tenant_id, domain, url_pattern, data) VALUES ('A', 'a.example', '/*', '{}'), ('B', 'b.example', '/*', '{}')");
}, 180_000);
if (RUN) afterAll(async () => stopRegistryTestDb(env));

describe.skipIf(!RUN)("RLS bootstrap canonical role admission", () => {
  it("rejects an existing app role that bypasses tenant RLS", async () => {
    const admin = env!.admin;
    await admin.query("BEGIN; ALTER ROLE hypercrawl_app BYPASSRLS");
    try {
      await admin.query("SET LOCAL ROLE hypercrawl_app; SELECT set_config('app.current_tenant_id', 'A', true)");
      expect((await admin.query("SELECT tenant_id FROM hypercrawl.registry_entries ORDER BY tenant_id")).rows)
        .toEqual([{ tenant_id: "A" }, { tenant_id: "B" }]);
    } finally { await admin.query("ROLLBACK"); }
    await admin.query("BEGIN; ALTER ROLE hypercrawl_app BYPASSRLS");
    try { await expect(admin.query(bootstrap)).rejects.toMatchObject({ code: "P0001" }); }
    finally { await admin.query("ROLLBACK"); }
    expect(await asTenant(env!, "A", "SELECT tenant_id FROM hypercrawl.registry_entries")).toEqual([{ tenant_id: "A" }]);
  });

  it.each([
    ["hypercrawl_app", "SUPERUSER"], ["hypercrawl_app", "CREATEDB"],
    ["hypercrawl_app", "CREATEROLE"], ["hypercrawl_app", "REPLICATION"],
    ["hypercrawl_app", "LOGIN"], ["hypercrawl_app", "INHERIT"],
    ["hypercrawl_service", "SUPERUSER"], ["hypercrawl_service", "CREATEDB"],
    ["hypercrawl_service", "CREATEROLE"], ["hypercrawl_service", "REPLICATION"],
    ["hypercrawl_service", "LOGIN"], ["hypercrawl_service", "NOBYPASSRLS"],
  ])("rejects unsafe canonical role attributes: %s %s", async (role, attribute) => {
    const admin = env!.admin;
    await admin.query(`BEGIN; ALTER ROLE ${role} ${attribute}`);
    try {
      await expect(admin.query(bootstrap)).rejects.toMatchObject({
        code: "P0001", message: "Canonical database roles have unexpected privileges",
      });
    } finally { await admin.query("ROLLBACK"); }
  });

  it.each(["hypercrawl_app", "hypercrawl_service"])("rejects an upstream role membership on %s", async (role) => {
    const admin = env!.admin;
    await admin.query(`BEGIN; CREATE ROLE bootstrap_parent NOLOGIN; GRANT bootstrap_parent TO ${role}`);
    try {
      await expect(admin.query(bootstrap)).rejects.toMatchObject({
        code: "P0001", message: "Canonical database roles have unexpected privileges",
      });
    } finally { await admin.query("ROLLBACK"); }
  });

  it("accepts a restricted login granted the canonical roles and preserves their attributes", async () => {
    const admin = env!.admin;
    await admin.query("BEGIN; CREATE ROLE bootstrap_runtime LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION; GRANT hypercrawl_service, hypercrawl_app TO bootstrap_runtime");
    try {
      const query = "SELECT rolname,rolcanlogin,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls,rolinherit FROM pg_roles WHERE rolname IN ('hypercrawl_app','hypercrawl_service','bootstrap_runtime') ORDER BY rolname";
      const before = (await admin.query(query)).rows;
      await admin.query(bootstrap);
      await admin.query(bootstrap);
      expect((await admin.query(query)).rows).toEqual(before);
    } finally { await admin.query("ROLLBACK"); }
  });
});
