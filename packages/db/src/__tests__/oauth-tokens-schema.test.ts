import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasContainerRuntime } from "../../../registry/src/test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "../../../registry/src/runtime-test-helpers.js";
import { asTenant, readAsOwner } from "./schema-test-helpers.js";

let env: RuntimeTestEnv | undefined;
const RUN = hasContainerRuntime();
const insert = (tenant: string, hash: string) =>
  `INSERT INTO hypercrawl.oauth_tokens(tenant_id, user_id, client_id, resource, family_id, kind, token_hash, expires_at)
   VALUES ('${tenant}', 'user-${tenant}', 'client', 'https://hc.test/mcp', gen_random_uuid(), 'access', '${hash}', now() + interval '1 hour')`;

if (RUN) beforeAll(async () => {
  env = await startRuntimeTestDb(["A", "B"]);
  await env.admin.query(`${insert("A", "hash-a")}; ${insert("B", "hash-b")}`);
}, 180_000);
if (RUN) afterAll(async () => stopRuntimeTestDb(env));

describe.skipIf(!RUN)("oauth_tokens schema", () => {
  it("scopes rows and writes to the current tenant", async () => {
    expect(await asTenant(env!, "A", "SELECT tenant_id, kind FROM hypercrawl.oauth_tokens")).toEqual([{ tenant_id: "A", kind: "access" }]);
    expect(await asTenant(env!, "", "SELECT id FROM hypercrawl.oauth_tokens")).toEqual([]);
    expect(await asTenant(env!, "A", "UPDATE hypercrawl.oauth_tokens SET revoked_at=now() WHERE tenant_id='B' RETURNING id")).toEqual([]);
    await expect(asTenant(env!, "A", insert("B", "hash-wrong"))).rejects.toMatchObject({ code: "42501" });
  });

  it("hides token hashes from the app role", async () => {
    await expect(asTenant(env!, "A", "SELECT token_hash FROM hypercrawl.oauth_tokens")).rejects.toMatchObject({ code: "42501" });
  });

  it("rejects an unknown token kind and a duplicate hash", async () => {
    await expect(env!.admin.query(insert("A", "hash-a"))).rejects.toMatchObject({ code: "23505" });
    await expect(env!.admin.query(insert("A", "hash-c").replace("'access'", "'other'"))).rejects.toMatchObject({ code: "23514" });
  });

  it("forces RLS for an ordinary owner", async () => {
    expect(await readAsOwner(env!, "oauth_tokens")).toEqual([]);
  });
});
