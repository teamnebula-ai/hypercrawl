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
});
