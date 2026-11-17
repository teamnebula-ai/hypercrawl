import { describe, it, expect } from "vitest";
import { BrowserSessionStore } from "./browser-sessions.js";

/** A fake opener: returns a closable handle and records closes. */
function fakeOpener() {
  const closed: string[] = [];
  let n = 0;
  return {
    closed,
    open: async () => {
      const id = `p${++n}`;
      return {
        drivable: {
          page: {} as never,
          close: async () => {
            closed.push(id);
          },
        },
        driver: { currentUrl: () => `https://example.com/${id}` } as never,
      };
    },
  };
}

describe("BrowserSessionStore", () => {
  it("opens a session and returns a retrievable id", async () => {
    const store = new BrowserSessionStore({ open: fakeOpener().open });
    const id = await store.open({});
    expect(typeof id).toBe("string");
    expect(store.get(id)).not.toBeNull();
  });

  it("refuses to exceed maxSessions", async () => {
    const store = new BrowserSessionStore({ open: fakeOpener().open, maxSessions: 2 });
    await store.open({});
    await store.open({});
    await expect(store.open({})).rejects.toThrow(/max_sessions/);
  });

  it("closes a session and releases its handle", async () => {
    const f = fakeOpener();
    const store = new BrowserSessionStore({ open: f.open });
    const id = await store.open({});
    expect(await store.close(id)).toBe(true);
    expect(store.get(id)).toBeNull();
    expect(f.closed).toHaveLength(1);
  });

  it("does not expose or close another tenant's session", async () => {
    const f = fakeOpener();
    const store = new BrowserSessionStore({ open: f.open });
    const id = await store.open({}, "tenant-a");

    expect(store.get(id, "tenant-b")).toBeNull();
    expect(store.list("tenant-b")).toEqual([]);
    expect(await store.close(id, "tenant-b")).toBe(false);
    expect(f.closed).toHaveLength(0);
    expect(store.get(id, "tenant-a")).not.toBeNull();
    expect(await store.close(id, "tenant-a")).toBe(true);
  });

  it("returns false when closing an unknown id", async () => {
    const store = new BrowserSessionStore({ open: fakeOpener().open });
    expect(await store.close("nope")).toBe(false);
  });

  it("frees a slot after close so a new session fits", async () => {
    const store = new BrowserSessionStore({ open: fakeOpener().open, maxSessions: 1 });
    const id = await store.open({});
    await store.close(id);
    await expect(store.open({})).resolves.toBeTypeOf("string");
  });

  it("sweeps sessions idle past the TTL and leaves fresh ones", async () => {
    let now = 1_000;
    const store = new BrowserSessionStore({
      open: fakeOpener().open,
      ttlMs: 100,
      now: () => now,
    });
    const stale = await store.open({});
    now = 1_050;
    const fresh = await store.open({});
    now = 1_120; // stale idle 120 > 100; fresh idle 70 < 100
    expect(await store.sweep()).toBe(1);
    expect(store.get(stale)).toBeNull();
    expect(store.get(fresh)).not.toBeNull();
  });

  it("closes an in-use session once it passes the absolute lifetime cap", async () => {
    let now = 1_000;
    const store = new BrowserSessionStore({ open: fakeOpener().open, ttlMs: 100, maxAgeMs: 300, now: () => now });
    const id = await store.open({});
    // Keep it busy so the idle TTL never fires; only the absolute cap can close it.
    for (now = 1_090; now < 1_300; now += 90) store.get(id);
    now = 1_310; // 310ms since open > 300 cap; 20ms since last touch < 100 TTL
    expect(await store.sweep()).toBe(1);
    expect(store.get(id)).toBeNull();
  });

  it("get() touches lastUsedAt so an active session survives the TTL", async () => {
    let now = 1_000;
    const store = new BrowserSessionStore({
      open: fakeOpener().open,
      ttlMs: 100,
      now: () => now,
    });
    const id = await store.open({});
    now = 1_080;
    store.get(id); // touch
    now = 1_150; // only 70ms since the touch
    expect(await store.sweep()).toBe(0);
    expect(store.get(id)).not.toBeNull();
  });

  it("lists open sessions with their url and idle age", async () => {
    let now = 5_000;
    const store = new BrowserSessionStore({ open: fakeOpener().open, now: () => now });
    const id = await store.open({});
    now = 5_250;
    const rows = store.list();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(id);
    expect(rows[0]!.url).toBe("https://example.com/p1");
    expect(rows[0]!.idleMs).toBe(250);
  });

  it("closeAll releases every handle", async () => {
    const f = fakeOpener();
    const store = new BrowserSessionStore({ open: f.open });
    await store.open({});
    await store.open({});
    await store.closeAll();
    expect(store.list()).toHaveLength(0);
    expect(f.closed).toHaveLength(2);
  });

  it("still forgets a session whose close() throws", async () => {
    const store = new BrowserSessionStore({
      open: async () => ({
        drivable: {
          page: {} as never,
          close: async () => {
            throw new Error("already gone");
          },
        },
        driver: { currentUrl: () => "https://x" } as never,
      }),
    });
    const id = await store.open({});
    expect(await store.close(id)).toBe(true);
    expect(store.get(id)).toBeNull();
  });
});

it.each([0, -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1])("rejects invalid browser capacity or TTL %s", (value) => {
  const open = fakeOpener().open;
  expect(() => new BrowserSessionStore({ open, maxSessions: value })).toThrow("capacity");
  expect(() => new BrowserSessionStore({ open, ttlMs: value })).toThrow("TTL");
});

it("owns a persistent profile session by tenant and releases its handle on close", async () => {
  const ordinary = fakeOpener();
  const profile = fakeOpener();
  const store = new BrowserSessionStore({ open: ordinary.open });
  const id = await store.open({}, "tenant-a", profile.open);
  expect(store.get(id, "tenant-b")).toBeNull();
  expect(store.get(id, "tenant-a")?.linkedInProfile).toBe(true);
  await store.close(id, "tenant-a");
  expect(profile.closed).toEqual(["p1"]);
  expect(ordinary.closed).toEqual([]);
});
