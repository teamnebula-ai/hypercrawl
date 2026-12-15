import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasContainerRuntime } from "../../../registry/src/test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "../../../registry/src/runtime-test-helpers.js";
import { asTenant, readAsOwner } from "./schema-test-helpers.js";

let env: RuntimeTestEnv | undefined;
const RUN = hasContainerRuntime();
const receipt = (t: string, key: string, status = "pending") =>
  `INSERT INTO hypercrawl.script_action_receipts(tenant_id, idempotency_key, script_id, script_version, status)
   VALUES ('${t}', '${key}', 'board.test:post', 1, '${status}')`;

if (RUN) beforeAll(async () => {
  env = await startRuntimeTestDb(["A", "B"]);
  await env.admin.query(`${receipt("A", "k")}; ${receipt("B", "k")}`);
}, 180_000);
if (RUN) afterAll(async () => stopRuntimeTestDb(env));

describe.skipIf(!RUN)("script_action_receipts schema", () => {
  it("scopes rows and writes to the current tenant", async () => {
    expect(await asTenant(env!, "A", "SELECT tenant_id FROM hypercrawl.script_action_receipts")).toEqual([{ tenant_id: "A" }]);
    expect(await asTenant(env!, "A", "UPDATE hypercrawl.script_action_receipts SET status='succeeded' WHERE tenant_id='B' RETURNING id")).toEqual([]);
    await expect(asTenant(env!, "A", receipt("B", "k2"))).rejects.toMatchObject({ code: "42501" });
  });

  it("allows one receipt per tenant and key", async () => {
    await expect(env!.admin.query(receipt("A", "k"))).rejects.toMatchObject({ code: "23505" });
  });

  it("requires an existing tenant and a known status", async () => {
    await expect(env!.admin.query(receipt("nobody", "k"))).rejects.toMatchObject({ code: "23503" });
    await expect(env!.admin.query(receipt("A", "k3", "done"))).rejects.toMatchObject({ code: "23514" });
  });

  it("forces RLS for an ordinary owner", async () => {
    expect(await readAsOwner(env!, "script_action_receipts")).toEqual([]);
  });
});
