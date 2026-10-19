/** GET /v1/datasets/:id and /v1/datasets/:id/items: read a dataset under the key's tenant. */
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { createRestFacade, handleRest, REST_DATASET_ITEMS_MAX_LIMIT, type RestFacadeDeps } from "./rest-facade.js";
import { currentTenant } from "./tenant-context.js";
import { REST_OPENAPI_SPEC } from "./rest-wiring.js";

const A_ID = "11111111-1111-4111-8111-111111111111";
const EXPIRED_ID = "22222222-2222-4222-8222-222222222222";
const UNKNOWN_ID = "33333333-3333-4333-8333-333333333333";
const meta = {
  datasetId: A_ID, name: "List", runId: "44444444-4444-4444-8444-444444444444", itemCount: 3,
  expiresAt: "2026-10-17T12:00:00.000Z", createdAt: "2026-10-14T12:00:00.000Z",
};
const rows = [1, 2, 3].map((seq) => ({ seq, data: { n: seq } }));

/**
 * A fake store with the real store's visibility rules: a dataset belongs to one
 * tenant, and an expired one reads as absent. The tenant comes from the ambient
 * request context, exactly as the wired store gets it.
 */
function store() {
  const owned: Record<string, { tenant: string; expired: boolean }> = {
    [A_ID]: { tenant: "A", expired: false }, [EXPIRED_ID]: { tenant: "A", expired: true },
  };
  const visible = (id: string) => {
    const ds = owned[id];
    return !!ds && ds.tenant === currentTenant() && !ds.expired;
  };
  return {
    create: vi.fn(),
    get: vi.fn(async (id: string) => visible(id) ? { ...meta, datasetId: id } : null),
    items: vi.fn(async (id: string, q: { limit: number; offset: number }) => visible(id)
      ? { itemCount: meta.itemCount, items: rows.slice(q.offset, q.offset + q.limit) } : null),
  };
}
function deps(overrides: Partial<RestFacadeDeps> = {}): RestFacadeDeps {
  return {
    resolveTenant: async (key) => key === "hc_a" ? { tenantId: "A" }
      : key === "hc_b" ? { tenantId: "B" }
      : key === "hc_scoped" ? { tenantId: "A", permissions: ["crawl"] }
      : key === "hc_ds" ? { tenantId: "A", permissions: ["datasets"] } : null,
    crawl: async () => ({}), search: async () => ({}), acquire: async () => ({}),
    instagramDiscover: async () => ({ profile: {}, candidates: [], authenticated: true }),
    openApiSpec: {},
    pageDatasets: store() as unknown as RestFacadeDeps["pageDatasets"],
    ...overrides,
  };
}
const get = (path: string, key = "hc_a", query: Record<string, string> = {}) =>
  ({ method: "GET", path, headers: { authorization: `Bearer ${key}` }, body: undefined, query });

describe("GET /v1/datasets/:id", () => {
  it("returns the dataset's metadata under the key's tenant", async () => {
    expect(await handleRest(get(`/v1/datasets/${A_ID}`), deps())).toEqual({ status: 200, json: meta });
  });

  it("answers 404 for an unknown id, a malformed id, another tenant's dataset, and an expired one", async () => {
    const d = deps();
    for (const [path, key] of [
      [`/v1/datasets/${UNKNOWN_ID}`, "hc_a"], ["/v1/datasets/not-a-uuid", "hc_a"],
      [`/v1/datasets/${A_ID}`, "hc_b"], [`/v1/datasets/${EXPIRED_ID}`, "hc_a"],
    ] as const) {
      expect(await handleRest(get(path, key), d)).toEqual({ status: 404, json: { error: "no such dataset" } });
    }
  });

  it("fails closed without a key, with a bad key, or with a key lacking the datasets scope", async () => {
    const d = deps();
    expect((await handleRest({ ...get(`/v1/datasets/${A_ID}`), headers: {} }, d)).status).toBe(401);
    expect((await handleRest(get(`/v1/datasets/${A_ID}`, "hc_bad"), d)).status).toBe(401);
    for (const path of [`/v1/datasets/${A_ID}`, `/v1/datasets/${A_ID}/items`]) {
      expect(await handleRest(get(path, "hc_scoped"), d)).toEqual({ status: 403, json: { error: "api key not permitted for datasets" } });
    }
    expect((await handleRest(get(`/v1/datasets/${A_ID}`, "hc_ds"), d)).status).toBe(200);
    expect(d.pageDatasets!.get).toHaveBeenCalledTimes(1);
  });

  it("answers 503 when no dataset store is configured", async () => {
    expect((await handleRest(get(`/v1/datasets/${A_ID}`), deps({ pageDatasets: undefined }))).status).toBe(503);
    expect((await handleRest(get(`/v1/datasets/${A_ID}/items`), deps({ pageDatasets: undefined }))).status).toBe(503);
  });
});

describe("GET /v1/datasets/:id/items", () => {
  it("returns the first 100 items by default", async () => {
    const d = deps();
    expect(await handleRest(get(`/v1/datasets/${A_ID}/items`), d))
      .toEqual({ status: 200, json: { datasetId: A_ID, itemCount: 3, items: rows } });
    expect(d.pageDatasets!.items).toHaveBeenCalledWith(A_ID, { limit: 100, offset: 0 });
  });

  it("pages with limit and offset", async () => {
    const res = await handleRest(get(`/v1/datasets/${A_ID}/items`, "hc_a", { limit: "1", offset: "1" }), deps());
    expect(res).toEqual({ status: 200, json: { datasetId: A_ID, itemCount: 3, items: [rows[1]] } });
  });

  it("answers 404 for an unknown id, another tenant's dataset, and an expired one", async () => {
    const d = deps();
    for (const [id, key] of [[UNKNOWN_ID, "hc_a"], [A_ID, "hc_b"], [EXPIRED_ID, "hc_a"]] as const) {
      expect(await handleRest(get(`/v1/datasets/${id}/items`, key), d)).toEqual({ status: 404, json: { error: "no such dataset" } });
    }
  });

  it.each([
    ["limit 0", { limit: "0" }], ["limit over the cap", { limit: String(REST_DATASET_ITEMS_MAX_LIMIT + 1) }],
    ["negative offset", { offset: "-1" }], ["fractional limit", { limit: "1.5" }],
    ["non-numeric offset", { offset: "abc" }], ["empty limit", { limit: "" }],
    ["huge offset", { offset: "99999999999999999999" }],
  ])("rejects %s with 400", async (_name, query) => {
    const d = deps();
    const res = await handleRest(get(`/v1/datasets/${A_ID}/items`, "hc_a", query), d);
    expect(res.status).toBe(400);
    expect(d.pageDatasets!.items).not.toHaveBeenCalled();
  });

  it("accepts the maximum limit", async () => {
    const d = deps();
    const res = await handleRest(get(`/v1/datasets/${A_ID}/items`, "hc_a", { limit: String(REST_DATASET_ITEMS_MAX_LIMIT) }), d);
    expect(res.status).toBe(200);
    expect(d.pageDatasets!.items).toHaveBeenCalledWith(A_ID, { limit: REST_DATASET_ITEMS_MAX_LIMIT, offset: 0 });
  });
});

describe("node adapter", () => {
  it("passes the query string to the route and keeps it out of the path", async () => {
    const d = deps();
    const req = Object.assign(new EventEmitter(), {
      method: "GET", url: `/v1/datasets/${A_ID}/items?limit=2&offset=1&limit=9`,
      headers: { authorization: "Bearer hc_a" }, socket: { remoteAddress: "203.0.113.9" }, destroy: vi.fn(),
    });
    let sent = "";
    const res = { statusCode: 0, headersSent: false, setHeader() {}, end(b: string) { sent = b; this.headersSent = true; } };
    const done = createRestFacade(d)(req as never, res as never);
    req.emit("end");
    await done;
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(sent)).toEqual({ datasetId: A_ID, itemCount: 3, items: rows.slice(1, 3) });
    expect(d.pageDatasets!.items).toHaveBeenCalledWith(A_ID, { limit: 2, offset: 1 });
  });
});

describe("OpenAPI description", () => {
  it("documents both read routes", () => {
    const paths = REST_OPENAPI_SPEC.paths as Record<string, { get?: unknown }>;
    expect(paths["/v1/datasets/{datasetId}"]?.get).toBeDefined();
    expect(paths["/v1/datasets/{datasetId}/items"]?.get).toBeDefined();
  });
});
