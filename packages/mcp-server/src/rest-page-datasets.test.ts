/** POST /v1/datasets: the Collector's "Scrape this page" upload, saved under the key's tenant. */
import { describe, expect, it, vi } from "vitest";
import { handleRest, PAGE_DATASET_LIMITS, type RestFacadeDeps } from "./rest-facade.js";
import { currentTenant } from "./tenant-context.js";

const expiresAt = "2026-10-17T12:00:00.000Z";
function deps(overrides: Partial<RestFacadeDeps> = {}): RestFacadeDeps {
  return {
    resolveTenant: async (key) => key === "hc_a" ? { tenantId: "A" }
      : key === "hc_scoped" ? { tenantId: "A", permissions: ["sessions"] } : null,
    crawl: async () => ({}), search: async () => ({}), acquire: async () => ({}),
    instagramDiscover: async () => ({ profile: {}, candidates: [], authenticated: true }),
    openApiSpec: {},
    pageDatasets: {
      create: vi.fn(async (input) => ({ datasetId: "d1", itemCount: input.rows.length, expiresAt, tenant: currentTenant() })),
      get: vi.fn(async () => null), items: vi.fn(async () => null),
    },
    ...overrides,
  };
}
const body = { sourceUrl: "https://example.com/list?page=2", title: "List", kind: "cards", rows: [{ name: "Ada Example", url: "https://example.com/a" }] };
const post = (b: unknown, key = "hc_a") => ({ method: "POST", path: "/v1/datasets", headers: { authorization: `Bearer ${key}` }, body: b });

describe("POST /v1/datasets", () => {
  it("saves the rows under the API key's tenant and returns the id and expiry", async () => {
    const d = deps();
    const res = await handleRest(post(body), d);
    expect(res).toEqual({ status: 200, json: { datasetId: "d1", itemCount: 1, expiresAt } });
    expect(d.pageDatasets!.create).toHaveBeenCalledWith(expect.objectContaining({ ...body, name: "List" }));
    const create = d.pageDatasets!.create as ReturnType<typeof vi.fn>;
    expect(await create.mock.results[0]!.value).toMatchObject({ tenant: "A" });
  });

  it("fails closed without a key, with a bad key, or with a key lacking the datasets scope", async () => {
    const d = deps();
    expect((await handleRest({ ...post(body), headers: {} }, d)).status).toBe(401);
    expect((await handleRest(post(body, "hc_bad"), d)).status).toBe(401);
    expect(await handleRest(post(body, "hc_scoped"), d)).toEqual({ status: 403, json: { error: "api key not permitted for datasets" } });
    expect(d.pageDatasets!.create).not.toHaveBeenCalled();
  });

  it("answers 503 when no dataset store is configured", async () => {
    expect((await handleRest(post(body), deps({ pageDatasets: undefined }))).status).toBe(503);
  });

  it.each([
    ["no rows", { ...body, rows: [] }],
    ["too many rows", { ...body, rows: Array.from({ length: PAGE_DATASET_LIMITS.rows + 1 }, () => ({ a: "x" })) }],
    ["too many fields", { ...body, rows: [Object.fromEntries(Array.from({ length: PAGE_DATASET_LIMITS.fields + 1 }, (_, i) => [`f${i}`, "x"]))] }],
    ["long value", { ...body, rows: [{ a: "x".repeat(PAGE_DATASET_LIMITS.valueChars + 1) }] }],
    ["nested value", { ...body, rows: [{ a: { b: 1 } }] }],
    ["non-http url", { ...body, sourceUrl: "file:///etc/passwd" }],
    ["unknown field", { ...body, cookies: [] }],
    ["bad kind", { ...body, kind: "Cards!" }],
    ["long title", { ...body, title: "t".repeat(PAGE_DATASET_LIMITS.titleChars + 1) }],
  ])("rejects %s with 400", async (_name, bad) => {
    const d = deps();
    const res = await handleRest(post(bad), d);
    expect(res.status).toBe(400);
    expect(d.pageDatasets!.create).not.toHaveBeenCalled();
  });
});
