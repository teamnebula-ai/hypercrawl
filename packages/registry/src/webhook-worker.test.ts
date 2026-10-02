import { afterEach, describe, expect, it, vi } from "vitest";
import { WebhookWorker, buildPayload, type WebhookWorkerOptions } from "./webhook-worker.js";
import { sign } from "./webhook-delivery.js";
import { createPinnedDeliveryFetch } from "./webhook-transport.js";
import type { PendingDelivery } from "./webhooks.js";

const T0 = new Date("2026-06-01T00:00:00Z");
const delivery = (id = "delivery"): PendingDelivery => ({
  id, tenantId: "A", webhookId: "hook", runId: "run", claimToken: "token",
  event: "run.succeeded", url: "https://hooks.example/event", secret: "fixture-secret", attempt: 0,
});
const target = { hostname: "hooks.example", addresses: [{ address: "1.1.1.1", family: 4 as const }] };
function fixture(overrides: Partial<WebhookWorkerOptions> = {}) {
  const store = { claimDue: vi.fn().mockResolvedValueOnce([delivery()]).mockResolvedValue([]),
    markDelivered: vi.fn().mockResolvedValue(true), reschedule: vi.fn().mockResolvedValue(true),
    markFailed: vi.fn().mockResolvedValue(true) };
  const cancel = vi.fn().mockResolvedValue(undefined);
  const fetch = vi.fn().mockResolvedValue({ status: 204, body: { cancel } });
  const resolve = vi.fn().mockResolvedValue(target), onError = vi.fn();
  const worker = new WebhookWorker({ store, fetch, resolve, onError, ...overrides });
  return { worker, store, fetch, resolve, onError, cancel };
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("process-owned webhook delivery", () => {
  it("signs exact payload bytes and sends only vetted addresses without redirects", async () => {
    const f = fixture();
    expect(await f.worker.tick(T0)).toEqual({ delivered: 1, rescheduled: 0, failed: 0, claimLost: 0 });
    const body = buildPayload(delivery(), T0);
    expect(f.store.claimDue).toHaveBeenCalledWith(T0, 1, 30_000);
    expect(f.fetch).toHaveBeenCalledExactlyOnceWith(delivery().url, expect.objectContaining({
      method: "POST", body, redirect: "error", addresses: target.addresses,
      headers: { "Content-Type": "application/json", "X-HyperCrawl-Signature": sign(body, "fixture-secret"), "X-HyperCrawl-Event": "run.succeeded" },
    }));
    expect(f.cancel).toHaveBeenCalledOnce();
    expect(f.store.markDelivered).toHaveBeenCalledExactlyOnceWith("delivery", "token", 204, T0);
  });

  it("passes undefined production clocks to claim and fenced persistence", async () => {
    const f = fixture(); await f.worker.tick();
    expect(f.store.claimDue).toHaveBeenCalledWith(undefined, 1, 30_000);
    expect(f.store.markDelivered).toHaveBeenCalledWith("delivery", "token", 204, undefined);
  });

  it("uses a private explicit clock across caller mutation", async () => {
    const f = fixture(), clock = new Date(T0);
    let release!: (value: PendingDelivery[]) => void;
    f.store.claimDue.mockImplementationOnce(() => new Promise((done) => { release = done; }));
    const pending = f.worker.tick(clock); clock.setUTCFullYear(2030); release([delivery()]);
    await pending;
    expect(f.store.markDelivered).toHaveBeenCalledWith("delivery", "token", 204, T0);
  });

  it("reschedules non-2xx responses and preserves response status", async () => {
    const f = fixture(); f.fetch.mockResolvedValue({ status: 503, body: null });
    expect(await f.worker.tick(T0)).toMatchObject({ rescheduled: 1 });
    expect(f.store.reschedule).toHaveBeenCalledExactlyOnceWith("delivery", "token", 1, new Date(T0.getTime() + 60_000), 503, T0);
  });

  it.each([0, 99, 600, 700, NaN, 400.5])("retries unsupported HTTP status %j without passing it to persistence", async (status) => {
    const f = fixture(); f.fetch.mockResolvedValue({ status, body: { cancel: f.cancel } });
    expect(await f.worker.tick(T0)).toMatchObject({ rescheduled: 1, delivered: 0 });
    expect(f.store.reschedule).toHaveBeenCalledWith("delivery", "token", 1, new Date(T0.getTime() + 60_000), undefined, T0);
    expect(f.cancel).toHaveBeenCalledOnce();
    expect(f.onError).toHaveBeenCalledWith(expect.objectContaining({ message: "Unsupported webhook response status" }));
  });

  it("fails an exhausted delivery after an unsupported HTTP status", async () => {
    const f = fixture(); f.store.claimDue.mockReset().mockResolvedValueOnce([{ ...delivery(), attempt: 5 }]).mockResolvedValue([]);
    f.fetch.mockResolvedValue({ status: 700, body: null });
    expect(await f.worker.tick(T0)).toMatchObject({ failed: 1 });
    expect(f.store.markFailed).toHaveBeenCalledWith("delivery", "token", undefined, T0);
  });

  it("persists a network failure before reporting it", async () => {
    const f = fixture(), error = new Error("network failed"), observed: string[] = [];
    f.fetch.mockRejectedValue(error);
    f.store.reschedule.mockImplementation(async () => { observed.push("saved"); return true; });
    f.onError.mockImplementation(() => { observed.push("reported"); });
    expect(await f.worker.tick(T0)).toMatchObject({ rescheduled: 1 });
    expect(observed).toEqual(["saved", "reported"]);
    expect(f.onError).toHaveBeenCalledWith(error);
  });

  it("marks exhausted retry schedules failed", async () => {
    const f = fixture(); f.store.claimDue.mockReset().mockResolvedValueOnce([{ ...delivery(), attempt: 5 }]).mockResolvedValue([]);
    f.fetch.mockResolvedValue({ status: 500, body: null });
    expect(await f.worker.tick(T0)).toMatchObject({ failed: 1 });
    expect(f.store.markFailed).toHaveBeenCalledExactlyOnceWith("delivery", "token", 500, T0);
  });

  it.each(["success", "retry", "failure"])("counts lost %s fences without claiming a saved outcome", async (mode) => {
    const f = fixture();
    f.store.markDelivered.mockResolvedValue(false); f.store.reschedule.mockResolvedValue(false); f.store.markFailed.mockResolvedValue(false);
    if (mode !== "success") f.fetch.mockResolvedValue({ status: 500, body: null });
    if (mode === "failure") f.store.claimDue.mockReset().mockResolvedValueOnce([{ ...delivery(), attempt: 5 }]).mockResolvedValue([]);
    expect(await f.worker.tick(T0)).toEqual({ delivered: 0, rescheduled: 0, failed: 0, claimLost: 1 });
  });

  it("retains acknowledged success when body cleanup fails", async () => {
    const f = fixture(), error = new Error("cleanup failed"); f.cancel.mockRejectedValue(error);
    expect(await f.worker.tick(T0)).toMatchObject({ delivered: 1 });
    expect(f.store.reschedule).not.toHaveBeenCalled(); expect(f.onError).toHaveBeenCalledWith(error);
  });

  it("persists a bodyless 204 when the real pinned transport's cleanup rejects", async () => {
    const error = new Error("agent cleanup failed");
    const fetch = createPinnedDeliveryFetch(async () => ({ status: 204 }),
      () => ({ close: async () => { throw error; } }));
    const f = fixture({ fetch, batchSize: 1 });
    expect(await f.worker.tick(T0)).toMatchObject({ delivered: 1, rescheduled: 0 });
    expect(f.store.reschedule).not.toHaveBeenCalled(); expect(f.onError).toHaveBeenCalledWith(error);
  });

  it("bounds cleanup time without retrying an acknowledged bodyless response", async () => {
    const fetch = createPinnedDeliveryFetch(async () => ({ status: 204 }),
      () => ({ close: () => new Promise(() => {}) }));
    const f = fixture({ fetch, timeoutMs: 10, batchSize: 1 });
    expect(await f.worker.tick(T0)).toMatchObject({ delivered: 1, rescheduled: 0 });
    expect(f.onError).toHaveBeenCalledOnce();
  });

  it("retains transport and database errors when saving retry fails", async () => {
    const f = fixture(), network = new Error("network failed"), db = new Error("database failed");
    f.fetch.mockRejectedValue(network); f.store.reschedule.mockRejectedValue(db);
    const result = await f.worker.tick(T0).catch((error: AggregateError) => error);
    expect(result).toBeInstanceOf(AggregateError);
    expect((result as AggregateError).errors[0].errors).toEqual([network, db]);
    expect(f.store.claimDue).toHaveBeenCalledTimes(5);
  });

  it("caps claims and in-flight network requests by batch and concurrency", async () => {
    const f = fixture({ batchSize: 7, concurrency: 2 });
    let claims = 0, active = 0, peak = 0;
    f.store.claimDue.mockReset().mockImplementation(async () => [delivery(String(++claims))]);
    f.fetch.mockImplementation(async () => { active++; peak = Math.max(peak, active); await new Promise((done) => setTimeout(done, 2)); active--; return { status: 204, body: null }; });
    expect(await f.worker.tick(T0)).toMatchObject({ delivered: 7 });
    expect(claims).toBe(7); expect(peak).toBe(2);
  });

  it("waits for other pumps before rejecting and stops new claims after database failure", async () => {
    const f = fixture({ batchSize: 10, concurrency: 2 });
    f.store.claimDue.mockReset().mockResolvedValueOnce([delivery("bad")]).mockResolvedValueOnce([delivery("slow")]);
    let finish!: () => void;
    f.fetch.mockImplementation((url, init) => JSON.parse(init.body).deliveryId === "bad"
      ? Promise.resolve({ status: 204, body: null }) : new Promise((done) => { finish = () => done({ status: 204, body: null }); }));
    f.store.markDelivered.mockImplementation(async (id) => { if (id === "bad") throw new Error("database failed"); return true; });
    let settled = false;
    const pending = f.worker.tick(T0).catch((error) => { settled = true; return error; });
    await new Promise((done) => setTimeout(done, 5)); expect(settled).toBe(false);
    finish(); expect(await pending).toBeInstanceOf(AggregateError);
    expect(f.store.claimDue).toHaveBeenCalledTimes(2);
  });

  it("bounds DNS time and prevents fetch after resolver deadline", async () => {
    const f = fixture({ timeoutMs: 10, concurrency: 1, batchSize: 1 });
    f.resolve.mockImplementation(() => new Promise(() => {}));
    expect(await f.worker.tick(T0)).toMatchObject({ rescheduled: 1 });
    expect(f.fetch).not.toHaveBeenCalled(); expect(f.onError).toHaveBeenCalledOnce();
  });

  it("cancels a late response after fetch ignores the deadline", async () => {
    const f = fixture({ timeoutMs: 10, concurrency: 1, batchSize: 1 });
    let late!: (value: unknown) => void;
    f.fetch.mockImplementation(() => new Promise((done) => { late = done; }));
    expect(await f.worker.tick(T0)).toMatchObject({ rescheduled: 1 });
    late({ status: 204, body: { cancel: f.cancel } });
    await new Promise((done) => setTimeout(done, 1)); expect(f.cancel).toHaveBeenCalledOnce();
    expect(f.store.markDelivered).not.toHaveBeenCalled();
  });

  it("keeps interval ticks from overlapping across stop and restart", async () => {
    vi.useFakeTimers(); const f = fixture({ concurrency: 1, batchSize: 1 });
    let finish!: (value: PendingDelivery[]) => void;
    f.store.claimDue.mockReset().mockImplementationOnce(() => new Promise((done) => { finish = done; })).mockResolvedValue([]);
    f.worker.start(10);
    try {
      await vi.advanceTimersByTimeAsync(30); f.worker.stop(); f.worker.start(10);
      await vi.advanceTimersByTimeAsync(30); expect(f.store.claimDue).toHaveBeenCalledTimes(1);
      finish([]); await vi.advanceTimersByTimeAsync(10); expect(f.store.claimDue).toHaveBeenCalledTimes(2);
    } finally { f.worker.stop(); }
  });

  it("waits for an in-flight interval delivery before process cleanup", async () => {
    vi.useFakeTimers(); const f = fixture({ concurrency: 1 });
    let finish!: (value: unknown) => void;
    f.fetch.mockImplementation(() => new Promise((done) => { finish = done; }));
    f.worker.start(10); await vi.advanceTimersByTimeAsync(10);
    let stopped = false; const waiting = f.worker.stopAndWait().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(10); expect(stopped).toBe(false);
    finish({ status: 204, body: null }); await waiting;
    expect(f.store.markDelivered).toHaveBeenCalledOnce(); expect(f.store.claimDue).toHaveBeenCalledOnce();
  });

  it("stops additional claims after a stopped tick finishes its delivery", async () => {
    const f = fixture({ concurrency: 1 }); let finish!: (value: unknown) => void;
    f.fetch.mockImplementation(() => new Promise((done) => { finish = done; }));
    const pending = f.worker.tick(T0); await new Promise((done) => setTimeout(done, 1));
    f.worker.stop(); finish({ status: 204, body: null });
    expect(await pending).toMatchObject({ delivered: 1 }); expect(f.store.claimDue).toHaveBeenCalledOnce();
  });

  it("reports interval and reporter failure without exposing private details, and retries", async () => {
    vi.useFakeTimers(); const db = new Error("database failed"), observer = new Error("observer failed");
    const f = fixture({ onError: async () => { throw observer; } });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    f.store.claimDue.mockReset().mockRejectedValueOnce(db).mockResolvedValue([]); f.worker.start(10);
    try {
      await vi.advanceTimersByTimeAsync(20);
      expect(log).toHaveBeenCalledWith("HyperCrawl webhook error reporter failed");
      expect(f.store.claimDue.mock.calls.length).toBeGreaterThan(1);
    } finally { f.worker.stop(); }
  });

  it("omits private database and reporter errors from default logs", async () => {
    vi.useFakeTimers();
    const marker = "fixture-private-delivery-input";
    const db = new Error(`Failed SQL params: ${marker}`), observer = new Error(`Reporter: ${marker}`);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const f = fixture({ onError: undefined });
    f.store.claimDue.mockReset().mockRejectedValueOnce(db).mockResolvedValue([]);
    f.worker.start(10);
    try { await vi.advanceTimersByTimeAsync(10); } finally { await f.worker.stopAndWait(); }
    const onError = vi.fn().mockRejectedValue(observer);
    const g = fixture({ onError });
    g.store.claimDue.mockReset().mockRejectedValueOnce(db).mockResolvedValue([]);
    g.worker.start(10);
    try { await vi.advanceTimersByTimeAsync(10); } finally { await g.worker.stopAndWait(); }
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ errors: [db] }));
    expect(log).toHaveBeenCalledWith("HyperCrawl webhook worker failed");
    expect(log).toHaveBeenCalledWith("HyperCrawl webhook error reporter failed");
    expect(log.mock.calls.flat().every((value) => typeof value === "string")).toBe(true);
    expect(log.mock.calls.flat().join(" ")).not.toContain(marker);
  });

  it.each([0, -1, 1.5, NaN, Infinity, 2_147_483_648])("rejects unsupported timer inputs %j", (value) => {
    expect(() => fixture({ batchSize: value })).toThrow(/batch/);
    expect(() => fixture({ concurrency: value })).toThrow(/concurrency/);
    expect(() => fixture({ timeoutMs: value })).toThrow(/timeout/);
    expect(() => fixture().worker.start(value)).toThrow(/interval/);
  });
});
