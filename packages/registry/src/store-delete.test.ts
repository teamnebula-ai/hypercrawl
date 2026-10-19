/**
 * Registry.delete — tenant-scoped removal of one saved template row, keyed by
 * (tenant, domain, url_pattern). Runs through the restricted runtime login
 * (service role) and the app role inside withTenantContext.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withTenantContext } from "@hypercrawl/db";
import type { Template } from "@hypercrawl/shared";
import { Registry } from "./store.js";
import { hasContainerRuntime } from "./test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "./runtime-test-helpers.js";

const RUN = hasContainerRuntime();
let env: RuntimeTestEnv | undefined;
let reg: Registry;

const tmpl = (domain: string, pattern = `${domain}/{slug}`): Template => ({
  domain,
  url_pattern: pattern,
  template_version: "1.0.0",
  version: 1,
  hit_count: 0,
  created_at: "2026-02-23T00:00:00.000Z",
  updated_at: "2026-02-23T00:00:00.000Z",
  tools: [],
});

if (RUN) beforeAll(async () => {
  env = await startRuntimeTestDb(["A", "B"]);
  reg = new Registry(env.db);
}, 180_000);
if (RUN) beforeEach(async () => {
  await env!.admin.query("DELETE FROM hypercrawl.registry_entries");
});
if (RUN) afterAll(async () => stopRuntimeTestDb(env));

describe.skipIf(!RUN)("Registry.delete", () => {
  it("deletes exactly the named template and leaves its siblings", async () => {
    await reg.upsert("A", tmpl("example.com"));
    await reg.upsert("A", tmpl("example.com", "example.com/other"));
    expect(await reg.delete("A", "example.com", "example.com/{slug}")).toBe(1);
    expect(await reg.get("A", "example.com", "example.com/{slug}")).toBeNull();
    expect(await reg.get("A", "example.com", "example.com/other")).not.toBeNull();
    expect(await reg.delete("A", "example.com", "example.com/{slug}")).toBe(0);
  });

  it("refuses tenant B deleting tenant A's template through the service login", async () => {
    await reg.upsert("A", tmpl("example.com"));
    expect(await reg.delete("B", "example.com", "example.com/{slug}")).toBe(0);
    expect(await reg.get("A", "example.com", "example.com/{slug}")).not.toBeNull();
  });

  it("deletes through the app role only inside its own tenant", async () => {
    await reg.upsert("A", tmpl("example.com"));
    expect(await withTenantContext("B", (tx) => new Registry(tx).delete("B", "example.com", "example.com/{slug}"))).toBe(0);
    expect(await withTenantContext("B", (tx) => new Registry(tx).delete("A", "example.com", "example.com/{slug}"))).toBe(0);
    expect(await reg.get("A", "example.com", "example.com/{slug}")).not.toBeNull();
    expect(await withTenantContext("A", (tx) => new Registry(tx).delete("A", "example.com", "example.com/{slug}"))).toBe(1);
    expect(await reg.get("A", "example.com", "example.com/{slug}")).toBeNull();
  });
});
