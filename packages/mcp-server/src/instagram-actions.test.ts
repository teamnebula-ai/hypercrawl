/**
 * POST /v1/instagram/accounts/:id/actions and GET /v1/instagram/actions/:key:
 * Idempotency-Key replay, mismatched-body 422, the kill switch, the daily
 * backstop, and tenant isolation. Instagram itself is a fake executor.
 */
import { describe, it, expect, vi } from "vitest";
import type { ActionReceipt, OrgAccount } from "@hypercrawl/registry";
import { handleRest, type RestFacadeDeps } from "./rest-facade.js";
import { handleInstagramAccounts, type OrgAccountStoreLike } from "./instagram-accounts.js";
import type { ActionExecutor, ReceiptStoreLike } from "./instagram-actions.js";
import { currentTenant } from "./tenant-context.js";

const ID = "00000000-0000-4000-8000-000000000001";
const account = { id: ID, platform: "instagram", label: "hs:org-a:dm-1", externalOrgId: "org-a", health: "healthy" } as OrgAccount;

function setup(env: Record<string, string> = { HYPERCRAWL_INSTAGRAM_ACTIONS: "1" }) {
  const store: OrgAccountStoreLike = {
    enroll: async () => account, listPins: async () => [], remove: async () => 0,
    get: async (tenantId, id) => (tenantId === "A" && id === ID ? account : null),
  };
  const rows = new Map<string, ActionReceipt>();
  const receipts: ReceiptStoreLike = {
    get: async (t, k) => rows.get(`${t}:${k}`) ?? null,
    reserve: async (i) => {
      if (rows.has(`${i.tenantId}:${i.key}`)) return false;
      rows.set(`${i.tenantId}:${i.key}`, { ...i, idempotencyKey: i.key, status: "pending", response: null } as unknown as ActionReceipt);
      return true;
    },
    finish: async (t, k, out) => { Object.assign(rows.get(`${t}:${k}`)!, out); },
    release: async (t, k) => (rows.get(`${t}:${k}`)?.status === "pending" && rows.delete(`${t}:${k}`) ? 1 : 0),
    countSince: async (t) => [...rows.keys()].filter((k) => k.startsWith(`${t}:`)).length,
  };
  const like: ActionExecutor = vi.fn(async () => ({ ok: true, status: "confirmed" as const, receipt: { mutation: "like", at: "t" } }));
  const deps: RestFacadeDeps = {
    resolveTenant: async (key) => (key === "hc_A" ? { tenantId: "A" } : key === "hc_B" ? { tenantId: "B" } : null),
    crawl: async () => ({}), search: async () => ({}), acquire: async () => ({}), openApiSpec: {},
    instagramDiscover: async () => ({ profile: {}, candidates: [], authenticated: false }),
    instagramAccounts: (req) => handleInstagramAccounts(req, {
      store, env, tenantId: () => currentTenant() ?? "local", actions: { receipts, executors: { story_like: like } },
    }),
  };
  return { deps, like, rows };
}

const body = { type: "story_like", target: { igUserId: "42" }, storyId: "9001" };
const act = (d: RestFacadeDeps, key = "k1", b: unknown = body, apiKey = "hc_A") => handleRest({
  method: "POST", path: `/v1/instagram/accounts/${ID}/actions`, body: b,
  headers: { authorization: `Bearer ${apiKey}`, "x-hyperscale-org": "org-a", ...(key ? { "idempotency-key": key } : {}) },
}, d);
const read = (d: RestFacadeDeps, key: string, apiKey = "hc_A") => handleRest({
  method: "GET", path: `/v1/instagram/actions/${key}`, body: undefined,
  headers: { authorization: `Bearer ${apiKey}`, "x-hyperscale-org": "org-a" },
}, d);

describe("Instagram actions", () => {
  it("runs the action once and replays the stored response for the same key", async () => {
    const { deps, like } = setup();
    const first = await act(deps);
    expect(first).toMatchObject({ status: 200, json: { ok: true, status: "confirmed" } });
    expect(await act(deps)).toEqual(first);
    expect(like).toHaveBeenCalledTimes(1);
    expect(await read(deps, "k1")).toMatchObject({ status: 200, json: { ok: true, status: "confirmed" } });
  });

  it("answers 422 when a key is reused with a different body", async () => {
    const { deps, like } = setup();
    await act(deps);
    const res = await act(deps, "k1", { ...body, storyId: "9002" });
    expect(res).toMatchObject({ status: 422, json: { code: "IDEMPOTENCY_MISMATCH" } });
    expect(like).toHaveBeenCalledTimes(1);
  });

  it("requires an Idempotency-Key", async () => {
    expect((await act(setup().deps, "")).status).toBe(400);
  });

  it("is stopped by the kill switch before anything runs", async () => {
    const { deps, like } = setup({});
    expect(await act(deps)).toMatchObject({ status: 503, json: { code: "ACTIONS_DISABLED" } });
    expect(like).not.toHaveBeenCalled();
  });

  it("stops at the per-account daily backstop", async () => {
    const { deps, like } = setup({ HYPERCRAWL_INSTAGRAM_ACTIONS: "1", HYPERCRAWL_INSTAGRAM_DAILY_CEILING: "1" });
    await act(deps, "k1");
    expect(await act(deps, "k2")).toMatchObject({ status: 200, json: { ok: false, code: "ACCOUNT_CAP", retryable: false } });
    expect(like).toHaveBeenCalledTimes(1);
  });

  it("stores a thrown write as UNCERTAIN and never retries it", async () => {
    const { deps, like } = setup();
    vi.mocked(like).mockRejectedValueOnce(new Error("no receipt in time"));
    expect(await act(deps)).toMatchObject({ status: 200, json: { ok: false, code: "UNCERTAIN", retryable: false } });
    expect(await act(deps)).toMatchObject({ json: { code: "UNCERTAIN" } });
    expect(like).toHaveBeenCalledTimes(1);
  });

  it("releases the key when the action was refused before Instagram was touched", async () => {
    const { deps, like, rows } = setup();
    vi.mocked(like).mockResolvedValueOnce({ ok: false, status: "failed", code: "ACCOUNT_BUSY", retryable: true, notAttempted: true });
    expect(await act(deps)).toEqual({ status: 409, json: { ok: false, status: "failed", code: "ACCOUNT_BUSY", retryable: true } });
    expect(rows.size).toBe(0);
    expect(await act(deps)).toMatchObject({ status: 200, json: { ok: true, status: "confirmed" } });
    expect(like).toHaveBeenCalledTimes(2);
  });

  it("answers 501 for an action this server cannot perform yet, storing nothing", async () => {
    const { deps, rows } = setup();
    expect(await act(deps, "k9", { type: "follow", target: { igUserId: "42", username: "ann" } })).toMatchObject({ status: 501, json: { code: "ACTION_NOT_IMPLEMENTED" } });
    expect(rows.size).toBe(0);
  });

  it("does not let tenant B act as, or read the receipts of, tenant A's account", async () => {
    const { deps, like } = setup();
    await act(deps);
    expect((await act(deps, "k5", body, "hc_B")).status).toBe(404);
    expect((await read(deps, "k1", "hc_B")).status).toBe(404);
    expect(like).toHaveBeenCalledTimes(1);
  });
});
