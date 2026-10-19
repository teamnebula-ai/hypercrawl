import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasContainerRuntime } from "../../../registry/src/test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "../../../registry/src/runtime-test-helpers.js";
import { asTenant, readAsOwner } from "./schema-test-helpers.js";

let env: RuntimeTestEnv | undefined;
const RUN = hasContainerRuntime();
const account = (t: string) =>
  `INSERT INTO hypercrawl.platform_accounts(id, tenant_id, platform, label, storage_state_encrypted, external_org_id)
   VALUES ('00000000-0000-4000-8000-00000000000${t === "A" ? 1 : 2}', '${t}', 'instagram', 'hs:o:${t}', '\\x00', 'o')`;
const receipt = (t: string, key: string) =>
  `INSERT INTO hypercrawl.instagram_action_receipts(tenant_id, account_id, idempotency_key, request_hash, action, target)
   VALUES ('${t}', '00000000-0000-4000-8000-00000000000${t === "A" ? 1 : 2}', '${key}', 'h', 'story_like', '42')`;

if (RUN) beforeAll(async () => {
  env = await startRuntimeTestDb(["A", "B"]);
  await env.admin.query(`${account("A")}; ${account("B")}; ${receipt("A", "k")}; ${receipt("B", "k")}`);
}, 180_000);
if (RUN) afterAll(async () => stopRuntimeTestDb(env));

describe.skipIf(!RUN)("instagram_action_receipts schema", () => {
  it("scopes rows and writes to the current tenant", async () => {
    expect(await asTenant(env!, "A", "SELECT tenant_id FROM hypercrawl.instagram_action_receipts")).toEqual([{ tenant_id: "A" }]);
    expect(await asTenant(env!, "A", "UPDATE hypercrawl.instagram_action_receipts SET status='failed' WHERE tenant_id='B' RETURNING id")).toEqual([]);
    await expect(asTenant(env!, "A", receipt("B", "k2"))).rejects.toMatchObject({ code: "42501" });
  });

  it("allows one receipt per tenant and key", async () => {
    await expect(env!.admin.query(receipt("A", "k"))).rejects.toMatchObject({ code: "23505" });
  });

  it("forces RLS for an ordinary owner", async () => {
    expect(await readAsOwner(env!, "instagram_action_receipts")).toEqual([]);
  });
});
