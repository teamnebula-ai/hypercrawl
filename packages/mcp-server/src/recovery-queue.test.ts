import { describe, expect, it, vi } from "vitest";
import { RecoveryQueue } from "./recovery-queue.js";

describe("RecoveryQueue", () => {
  it("deduplicates active work and applies a retry cooldown", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    let now = 0;
    const queue = new RecoveryQueue(100, () => now);
    const job = vi.fn(() => pending);

    expect(queue.schedule("tool", job)).toBe("queued");
    expect(queue.schedule("tool", job)).toBe("in-flight");
    await Promise.resolve();
    expect(job).toHaveBeenCalledOnce();
    finish();
    await pending;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(queue.schedule("tool", job)).toBe("cooldown");
    now = 101;
    expect(queue.schedule("tool", async () => undefined)).toBe("queued");
  });

  it("contains synchronous and asynchronous job failures", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const queue = new RecoveryQueue(0);
    expect(() => queue.schedule("sync", () => { throw new Error("sync"); })).not.toThrow();
    expect(queue.schedule("async", async () => { throw new Error("async"); })).toBe("queued");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(error).toHaveBeenCalledTimes(2);
    error.mockRestore();
  });

  it("bounds distinct recovery work and drains queued jobs", async () => {
    const releases: Array<() => void> = [];
    const started: string[] = [];
    const queue = new RecoveryQueue(0, Date.now, 2, 1);
    const job = (key: string) => async () => {
      started.push(key);
      await new Promise<void>((resolve) => releases.push(resolve));
    };

    expect(queue.schedule("a", job("a"))).toBe("queued");
    expect(queue.schedule("b", job("b"))).toBe("queued");
    expect(queue.schedule("c", job("c"))).toBe("queued");
    expect(queue.schedule("d", job("d"))).toBe("saturated");
    await vi.waitFor(() => expect(started).toEqual(["a", "b"]));

    releases.shift()!();
    await vi.waitFor(() => expect(started).toEqual(["a", "b", "c"]));
    releases.splice(0).forEach((release) => release());
  });

  it("keeps one tenant from occupying every worker", async () => {
    const releases: Record<string, () => void> = {};
    const started: string[] = [];
    const queue = new RecoveryQueue(0, Date.now, 2, 10, 100, 1, 10, 1_000);
    const job = (key: string) => async () => {
      started.push(key);
      await new Promise<void>((resolve) => { releases[key] = resolve; });
    };

    expect(queue.schedule("a\n1", job("a1"), { group: "a" })).toBe("queued");
    expect(queue.schedule("a\n2", job("a2"), { group: "a" })).toBe("queued");
    expect(queue.schedule("b\n1", job("b1"), { group: "b" })).toBe("queued");
    await vi.waitFor(() => expect(started).toEqual(["a1", "b1"]));

    releases.a1!();
    await vi.waitFor(() => expect(started).toEqual(["a1", "b1", "a2"]));
    releases.a2!();
    releases.b1!();
  });

  it("rejects queued closures that exceed the retained-byte budget", async () => {
    let release!: () => void;
    const queue = new RecoveryQueue(0, Date.now, 1, 10, 100, 1, 10, 5);
    expect(queue.schedule(
      "a",
      () => new Promise<void>((resolve) => { release = resolve; }),
      { retainedBytes: 1 },
    )).toBe("queued");
    expect(queue.schedule("b", async () => undefined, { retainedBytes: 6 })).toBe("saturated");
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    release();
  });

  it("aborts a recovery job at its execution deadline and frees the slot", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const queue = new RecoveryQueue(0, Date.now, 1, 10, 100, 1, 10, 1_000, 10);
    const sawAbort = vi.fn();
    expect(queue.schedule("hung", async (signal) => {
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => {
          sawAbort();
          resolve();
        }, { once: true });
      });
    })).toBe("queued");

    await vi.waitFor(() => expect(sawAbort).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(queue.schedule("next", async () => undefined)).toBe("queued"));
    error.mockRestore();
  });

  it("reclaims expired cooldown keys", async () => {
    let now = 0;
    const queue = new RecoveryQueue(10, () => now, 1, 1, 2);
    expect(queue.schedule("a", async () => undefined)).toBe("queued");
    await vi.waitFor(() => expect(queue.schedule("a", async () => undefined)).toBe("cooldown"));

    now = 11;
    expect(queue.schedule("b", async () => undefined)).toBe("queued");
    await vi.waitFor(() => expect(queue.schedule("a", async () => undefined)).toBe("queued"));
  });
});
