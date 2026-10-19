import { describe, expect, it, vi } from "vitest";
import { AnalyzeCapacityError, AsyncSemaphore } from "./analyze-limiter.js";

describe("AsyncSemaphore", () => {
  it("releases a granted permit when cancellation wins before task start", async () => {
    const limiter = new AsyncSemaphore(1, 2, 1_000);
    let release!: () => void;
    const first = limiter.run(() => new Promise<void>(resolve => { release = resolve; }));
    const controller = new AbortController();
    const task = vi.fn(async () => {});
    const second = limiter.run(task, controller.signal);
    const secondExpectation = expect(second).rejects.toThrow("caller stopped");
    await vi.waitFor(() => expect(release).toEqual(expect.any(Function)));
    controller.abort(new Error("caller stopped"));
    release();
    await first;
    await secondExpectation;
    expect(task).not.toHaveBeenCalled();
    await expect(limiter.run(async () => "available")).resolves.toBe("available");
  });

  it("removes an aborted queued waiter and continues serving the queue", async () => {
    const limiter = new AsyncSemaphore(1, 1, 1_000);
    let release!: () => void;
    const first = limiter.run(() => new Promise<void>(resolve => { release = resolve; }));
    const controller = new AbortController();
    const second = limiter.run(async () => "never", controller.signal);
    const secondExpectation = expect(second).rejects.toThrow("cancelled");
    await vi.waitFor(() => expect(release).toEqual(expect.any(Function)));
    controller.abort(new Error("cancelled"));
    release();
    await first;
    await secondExpectation;
    await expect(limiter.run(async () => "next")).resolves.toBe("next");
  });

  it("bounds the queue and rejects invalid construction", async () => {
    expect(() => new AsyncSemaphore(0, 1, 100)).toThrow(RangeError);
    expect(() => new AsyncSemaphore(1, 1, 0)).toThrow(RangeError);
    const limiter = new AsyncSemaphore(1, 0, 100);
    let release!: () => void;
    const first = limiter.run(() => new Promise<void>(resolve => { release = resolve; }));
    await expect(limiter.run(async () => "full")).rejects.toBeInstanceOf(AnalyzeCapacityError);
    release();
    await first;
  });
});
