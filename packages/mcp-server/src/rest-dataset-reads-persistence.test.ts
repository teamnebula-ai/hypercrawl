/** GET /v1/datasets/* end to end: facade -> buildPageDatasets -> real DatasetStore under restricted PostgreSQL. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeAppDb, closeDb } from "@hypercrawl/db";
import { hasContainerRuntime } from "../../registry/src/test-helpers.js";
import { startRuntimeTestDb, stopRuntimeTestDb, type RuntimeTestEnv } from "../../registry/src/runtime-test-helpers.js";
import { handleRest, type RestFacadeDeps } from "./rest-facade.js";
import { buildPageDatasets } from "./run-wiring.js";
import { currentTenant } from "./tenant-context.js";

describe.skipIf(!hasContainerRuntime())("dataset reads over REST against restricted PostgreSQL", () => {
  let env: RuntimeTestEnv;
  let deps: RestFacadeDeps;
  beforeAll(async () => {
    env = await startRuntimeTestDb(["A", "B"]);
    deps = {
      resolveTenant: async (key) => key === "hc_a" ? { tenantId: "A" } : key === "hc_b" ? { tenantId: "B" } : null,
      crawl: async () => ({}), search: async () => ({}), acquire: async () => ({}),
      instagramDiscover: async () => ({ profile: {}, candidates: [], authenticated: true }),
      openApiSpec: {},
      pageDatasets: buildPageDatasets(() => currentTenant()!),
    };
  }, 180_000);
  afterAll(async () => { await closeAppDb(); await closeDb(); await stopRuntimeTestDb(env); });

  const call = (method: string, path: string, key: string, body?: unknown, query?: Record<string, string>) =>
    handleRest({ method, path, headers: { authorization: `Bearer ${key}` }, body, ...(query ? { query } : {}) }, deps);
  const upload = { sourceUrl: "https://example.com/list", title: "Example list", kind: "cards",
    rows: [{ name: "Ada Example" }, { name: "Bo Sample" }, { name: "Cy Fixture" }] };

  it("reads back what POST saved, pages items, and hides it from tenant B and after expiry", async () => {
    const saved = await call("POST", "/v1/datasets", "hc_a", upload);
    expect(saved.status).toBe(200);
    const { datasetId, expiresAt } = saved.json as { datasetId: string; expiresAt: string };

    const meta = await call("GET", `/v1/datasets/${datasetId}`, "hc_a");
    expect(meta.status).toBe(200);
    expect(meta.json).toMatchObject({ datasetId, name: "Example list", itemCount: 3, expiresAt });
    expect(typeof (meta.json as { runId: unknown }).runId).toBe("string");
    expect(Date.parse((meta.json as { createdAt: string }).createdAt)).not.toBeNaN();

    expect(await call("GET", `/v1/datasets/${datasetId}/items`, "hc_a", undefined, { limit: "2", offset: "1" })).toEqual({
      status: 200,
      json: { datasetId, itemCount: 3, items: [{ seq: 2, data: { name: "Bo Sample" } }, { seq: 3, data: { name: "Cy Fixture" } }] },
    });

    // Tenant B's key cannot see tenant A's dataset, by either route.
    expect((await call("GET", `/v1/datasets/${datasetId}`, "hc_b")).status).toBe(404);
    expect((await call("GET", `/v1/datasets/${datasetId}/items`, "hc_b")).status).toBe(404);

    await env.admin.query("UPDATE hypercrawl.datasets SET expires_at = now() - interval '1 minute' WHERE id = $1", [datasetId]);
    expect((await call("GET", `/v1/datasets/${datasetId}`, "hc_a")).status).toBe(404);
    expect((await call("GET", `/v1/datasets/${datasetId}/items`, "hc_a")).status).toBe(404);
  });
});
