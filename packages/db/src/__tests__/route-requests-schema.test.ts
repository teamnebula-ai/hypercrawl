import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasContainerRuntime } from "../../../registry/src/test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "../../../registry/src/runtime-test-helpers.js";
import { asTenant, readAsOwner } from "./schema-test-helpers.js";

let env: RuntimeTestEnv | undefined;
const RUN = hasContainerRuntime();
const row = (t: string, outcome = "success") =>
  `INSERT INTO hypercrawl.route_requests(tenant_id, host, path_template, intent, auth_state, hour, candidate_id, outcome, latency_ms)
   VALUES ('${t}', 'shop.test', '/p/:id', 'data', 'anonymous', 9, 'fetch', '${outcome}', 12)`;

if (RUN) beforeAll(async () => {
  env = await startRuntimeTestDb(["A", "B"]);
  await env.admin.query(`${row("A")}; ${row("B")}`);
}, 180_000);
if (RUN) afterAll(async () => stopRuntimeTestDb(env));

describe.skipIf(!RUN)("route_requests schema (router request log)", () => {
  it("scopes rows and writes to the current tenant", async () => {
    expect(await asTenant(env!, "A", "SELECT tenant_id FROM hypercrawl.route_requests")).toEqual([{ tenant_id: "A" }]);
    await expect(asTenant(env!, "A", row("B"))).rejects.toMatchObject({ code: "42501" });
  });

  it("defaults the cost columns to zero and constrains outcome, auth state and hour", async () => {
    const [r] = (await env!.admin.query("SELECT proxy_bytes, proxy_usd, model_usd, usd, failure_kind, page_class FROM hypercrawl.route_requests WHERE tenant_id = 'A'")).rows;
    expect(r).toEqual({ proxy_bytes: "0", proxy_usd: 0, model_usd: 0, usd: 0, failure_kind: null, page_class: null });
    await expect(env!.admin.query(row("A", "maybe"))).rejects.toMatchObject({ code: "23514" });
    await expect(env!.admin.query(row("A").replace("'anonymous'", "'root'"))).rejects.toMatchObject({ code: "23514" });
    await expect(env!.admin.query(row("A").replace(", 9,", ", 24,"))).rejects.toMatchObject({ code: "23514" });
  });

  it("forces RLS for an ordinary owner", async () => {
    expect(await readAsOwner(env!, "route_requests")).toEqual([]);
  });
});
