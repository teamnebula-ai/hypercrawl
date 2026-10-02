import { setImmediate as tick } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { BrowserSessionStore, type BrowserSessionStoreOptions } from "./browser-sessions.js";

type Opened = Awaited<ReturnType<BrowserSessionStoreOptions["open"]>>;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
function page(close: () => void | Promise<void> = async () => undefined): Opened {
  return { drivable: { close }, driver: { currentUrl: () => "about:blank" } } as unknown as Opened;
}

describe("BrowserSessionStore terminal disposal", () => {
  it("waits for a pending opener and closes its late page before resolving", async () => {
    const opening = deferred<Opened>(), closing = deferred<void>(), entered = deferred<void>();
    const close = vi.fn(async () => { entered.resolve(); await closing.promise; });
    const opener = vi.fn(() => opening.promise), store = new BrowserSessionStore({ open: opener });
    const opened = store.open({});
    void opened.catch(() => {});
    let settled = false;
    const disposed = store.dispose().then(() => { settled = true; });
    await tick();
    expect(settled).toBe(false);
    opening.resolve(page(close));
    await entered.promise;
    await expect(opened).rejects.toThrow("disposed");
    expect(settled).toBe(false);
    expect(store.list()).toEqual([]);
    await expect(store.open({})).rejects.toThrow("disposed");
    expect(opener).toHaveBeenCalledOnce();
    closing.resolve();
    await disposed;
    expect(close).toHaveBeenCalledOnce();
  });

  it("waits for an invisible running close without closing the page twice", async () => {
    const gate = deferred<void>(), entered = deferred<void>();
    const close = vi.fn(async () => { entered.resolve(); await gate.promise; });
    const store = new BrowserSessionStore({ open: async () => page(close) });
    const id = await store.open({}, "A"), closing = store.close(id, "A");
    await entered.promise;
    expect(store.get(id, "A")).toBeNull();
    let settled = false;
    const disposed = store.dispose().then(() => { settled = true; });
    await tick();
    expect(settled).toBe(false);
    gate.resolve();
    expect(await closing).toBe(true);
    await disposed;
    expect(close).toHaveBeenCalledOnce();
  });

  it("waits for a running sweep and releases the remaining tenant's page", async () => {
    const gate = deferred<void>(), entered = deferred<void>();
    const closeA = vi.fn(async () => { entered.resolve(); await gate.promise; }), closeB = vi.fn(async () => {});
    let now = 0, opened = 0;
    const store = new BrowserSessionStore({ open: async () => page(opened++ === 0 ? closeA : closeB), now: () => now, ttlMs: 1 });
    await store.open({}, "A"); await store.open({}, "B"); now = 2;
    const sweeping = store.sweep();
    await entered.promise;
    let settled = false;
    const disposed = store.dispose().then(() => { settled = true; });
    await tick();
    expect(settled).toBe(false);
    gate.resolve();
    expect(await sweeping).toBe(2);
    await disposed;
    expect(closeA).toHaveBeenCalledOnce(); expect(closeB).toHaveBeenCalledOnce();
    expect(store.list("A")).toEqual([]); expect(store.list("B")).toEqual([]);
  });

  it("keeps closeAll reusable and terminal disposal idempotent", async () => {
    const close = vi.fn(async () => {}), store = new BrowserSessionStore({ open: async () => page(close) });
    await store.open({}); await store.closeAll(); await store.open({});
    const disposed = store.dispose();
    expect(store.dispose()).toBe(disposed);
    await disposed; await store.dispose();
    await expect(store.open({})).rejects.toThrow("disposed");
    expect(close).toHaveBeenCalledTimes(2);
  });

  it.each(["sync", "async"])("preserves %s opener failure and completes empty disposal", async (kind) => {
    const failure = new Error("opener failure");
    const store = new BrowserSessionStore({ open: () => {
      if (kind === "sync") throw failure;
      return Promise.reject(failure);
    } });
    const opened = store.open({});
    void opened.catch(() => {});
    const disposed = store.dispose();
    await expect(opened).rejects.toBe(failure);
    await disposed;
    await expect(store.open({})).rejects.toThrow("disposed");
  });

  it.each(["sync", "async"])("attempts every page before reporting %s close failure and permits cleanup retry", async (kind) => {
    const failure = new Error("close failure"), gate = deferred<void>(), entered = deferred<void>();
    const failedClose = vi.fn<() => Promise<void>>(() => { if (kind === "sync") throw failure; return Promise.reject(failure); });
    const goodClose = vi.fn(async () => { entered.resolve(); await gate.promise; });
    let opened = 0;
    const store = new BrowserSessionStore({ open: async () => page(opened++ === 0 ? failedClose : goodClose) });
    await store.open({}); await store.open({});
    let settled = false;
    const disposed = store.dispose().finally(() => { settled = true; });
    void disposed.catch(() => {});
    await entered.promise; await tick();
    expect(settled).toBe(false);
    gate.resolve();
    await expect(disposed).rejects.toMatchObject({ name: "AggregateError", errors: [failure] });
    expect(failedClose).toHaveBeenCalledOnce(); expect(goodClose).toHaveBeenCalledOnce();
    failedClose.mockImplementation(async () => {});
    await store.dispose();
    expect(failedClose).toHaveBeenCalledTimes(2); expect(goodClose).toHaveBeenCalledOnce();
    await expect(store.open({})).rejects.toThrow("disposed");
  });

  it("retains a handle after legacy close failure so disposal can retry it", async () => {
    const close = vi.fn().mockRejectedValueOnce(new Error("close failure")).mockResolvedValue(undefined);
    const store = new BrowserSessionStore({ open: async () => page(close) });
    const id = await store.open({});
    expect(await store.close(id)).toBe(true); expect(store.get(id)).toBeNull();
    await store.dispose();
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("counts pending opens toward the session cap", async () => {
    const gate = deferred<Opened>(), opener = vi.fn(() => gate.promise);
    const store = new BrowserSessionStore({ open: opener, maxSessions: 1 });
    const opened = store.open({});
    await expect(store.open({})).rejects.toThrow("max_sessions");
    gate.resolve(page()); await opened; await store.dispose();
    expect(opener).toHaveBeenCalledOnce();
  });

  it("reserves capacity until an invisible running close releases its page", async () => {
    const gate = deferred<void>(), entered = deferred<void>();
    const close = vi.fn(async () => { entered.resolve(); await gate.promise; });
    const opener = vi.fn(async () => page(close)), store = new BrowserSessionStore({ open: opener, maxSessions: 1 });
    const id = await store.open({}), closing = store.close(id);
    await entered.promise;
    try {
      await expect(store.open({})).rejects.toThrow("max_sessions");
      expect(opener).toHaveBeenCalledOnce();
    } finally { gate.resolve(); await closing; await store.dispose(); }
  });

  it("keeps a failed close counted so repeated opens cannot accumulate live pages", async () => {
    const close = vi.fn().mockRejectedValue(new Error("close failure")), opener = vi.fn(async () => page(close));
    const store = new BrowserSessionStore({ open: opener, maxSessions: 1 });
    const id = await store.open({});
    await store.close(id);
    try {
      for (let attempt = 0; attempt < 3; attempt++) await expect(store.open({})).rejects.toThrow("max_sessions");
      expect(opener).toHaveBeenCalledOnce();
    } finally { close.mockResolvedValue(undefined); await store.dispose(); }
  });

  it("keeps caller tenant ownership even when an opener returns extra metadata", async () => {
    const store = new BrowserSessionStore({ open: async () => ({ ...page(), tenantId: "B" }) });
    const id = await store.open({}, "A");
    expect(store.get(id, "A")).not.toBeNull(); expect(store.get(id, "B")).toBeNull();
    await store.dispose();
  });

  it("retains a materialized page when metadata construction fails", async () => {
    const failure = new Error("clock failure"), close = vi.fn(async () => {});
    const store = new BrowserSessionStore({ open: async () => page(close), now: () => { throw failure; } });
    await expect(store.open({})).rejects.toBe(failure);
    await store.dispose();
    expect(close).toHaveBeenCalledOnce();
  });

  it("releases a failed opener's reserved capacity", async () => {
    const failure = new Error("opener failure"), opener = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(page());
    const store = new BrowserSessionStore({ open: opener, maxSessions: 1 });
    await expect(store.open({})).rejects.toBe(failure);
    await expect(store.open({})).resolves.toEqual(expect.any(String));
    await store.dispose();
  });
});
