import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasContainerRuntime, startRegistryTestDb, stopRegistryTestDb, type RegistryTestEnv } from "../../../registry/src/test-helpers.js";
import { asTenant, readAsOwner } from "./schema-test-helpers.js";
let env: RegistryTestEnv | undefined;
const RUN = hasContainerRuntime();
if (RUN) beforeAll(async () => {
  env = await startRegistryTestDb(["A", "B"]);
  await env.admin.query("INSERT INTO hypercrawl.webhooks(tenant_id, event, url, secret) VALUES ('A', 'run.succeeded', 'https://example.com', 'a'), ('B', 'run.failed', 'https://example.org', 'b')");
}, 180_000);
if (RUN) afterAll(async () => stopRegistryTestDb(env));
describe.skipIf(!RUN)("webhook schema tenant isolation", () => {
  it("scopes secrets and writes to the current tenant", async () => {
    expect(await asTenant(env!, "A", "SELECT secret, enabled FROM hypercrawl.webhooks")).toEqual([{ secret: "a", enabled: true }]);
    expect(await asTenant(env!, "B", "SELECT secret FROM hypercrawl.webhooks")).toEqual([{ secret: "b" }]);
    expect(await asTenant(env!, "", "SELECT secret FROM hypercrawl.webhooks")).toEqual([]);
    expect(await asTenant(env!, "A", "UPDATE hypercrawl.webhooks SET enabled=false WHERE tenant_id='B' RETURNING id")).toEqual([]);
    await expect(asTenant(env!, "A", "INSERT INTO hypercrawl.webhooks(tenant_id, event, url, secret) VALUES ('B', 'run.failed', 'https://example.com', 'wrong')")).rejects.toMatchObject({ code: "42501" });
  });
  it("forces RLS for an ordinary owner", async () => {
    expect(await readAsOwner(env!, "webhooks")).toEqual([]);
  });
});
