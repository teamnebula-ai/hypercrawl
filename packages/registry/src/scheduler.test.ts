import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Scheduler } from "./scheduler.js";

let scheduler: Scheduler | undefined;
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { scheduler?.stop(); scheduler = undefined; vi.useRealTimers(); vi.restoreAllMocks(); });
const T0 = new Date("2026-06-01T00:00:00Z");

describe("observable scheduler", () => {
  it("passes an explicit instant to atomic firing and propagates manual tick failure", async () => {
    const error = new Error("database unavailable");
    const fireDue = vi.fn().mockResolvedValueOnce(2).mockRejectedValueOnce(error);
    scheduler = new Scheduler({ scheduleStore: { fireDue } });
    expect(await scheduler.tick(T0)).toBe(2);
    expect(fireDue).toHaveBeenCalledWith(T0);
    await expect(scheduler.tick(T0)).rejects.toBe(error);
  });

  it("lets production firing select its PostgreSQL clock", async () => {
    const fireDue = vi.fn().mockResolvedValue(0);
    scheduler = new Scheduler({ scheduleStore: { fireDue } });
    scheduler.start(10);
    await vi.advanceTimersByTimeAsync(10);
    expect(fireDue).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it("reports interval errors and retries the next tick", async () => {
    const error = new Error("database unavailable");
    const fireDue = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(1);
    const onError = vi.fn();
    scheduler = new Scheduler({ scheduleStore: { fireDue }, onError });
    scheduler.start(10);
    await vi.advanceTimersByTimeAsync(10);
    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
    await vi.advanceTimersByTimeAsync(10);
    expect(fireDue).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("uses the default error reporter when none is supplied", async () => {
    const error = new Error("database unavailable");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    scheduler = new Scheduler({ scheduleStore: { fireDue: vi.fn().mockRejectedValue(error) } });
    scheduler.start(10);
    await vi.advanceTimersByTimeAsync(10);
    expect(log).toHaveBeenCalledExactlyOnceWith("HyperCrawl scheduler tick failed");
  });

  it("preserves both failures if an error reporter throws and continues ticking", async () => {
    const error = new Error("database unavailable"), reportingError = new Error("reporter unavailable");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const fireDue = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(1);
    scheduler = new Scheduler({ scheduleStore: { fireDue }, onError: () => { throw reportingError; } });
    scheduler.start(10);
    await vi.advanceTimersByTimeAsync(20);
    expect(fireDue).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledExactlyOnceWith("HyperCrawl scheduler error reporter failed");
  });

  it("observes an asynchronous error reporter rejection and retries", async () => {
    const error = new Error("database unavailable"), reportingError = new Error("reporter unavailable");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const fireDue = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(1);
    scheduler = new Scheduler({ scheduleStore: { fireDue }, onError: async () => { throw reportingError; } });
    scheduler.start(10);
    await vi.advanceTimersByTimeAsync(20);
    expect(fireDue).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledExactlyOnceWith("HyperCrawl scheduler error reporter failed");
  });

  it("does not overlap interval transactions, including across stop and restart", async () => {
    let finish!: (value: number) => void;
    const fireDue = vi.fn().mockImplementationOnce(() => new Promise<number>((resolve) => { finish = resolve; }))
      .mockResolvedValue(0);
    scheduler = new Scheduler({ scheduleStore: { fireDue } });
    scheduler.start(10);
    scheduler.start(10);
    await vi.advanceTimersByTimeAsync(30);
    expect(fireDue).toHaveBeenCalledTimes(1);
    scheduler.stop();
    scheduler.start(10);
    await vi.advanceTimersByTimeAsync(30);
    expect(fireDue).toHaveBeenCalledTimes(1);
    finish(1);
    await vi.advanceTimersByTimeAsync(10);
    expect(fireDue).toHaveBeenCalledTimes(2);
  });

  it("stops future ticks and can start again after stopping", async () => {
    const fireDue = vi.fn().mockResolvedValue(0);
    scheduler = new Scheduler({ scheduleStore: { fireDue } });
    scheduler.stop();
    scheduler.start(10);
    await vi.advanceTimersByTimeAsync(10);
    scheduler.stop();
    await vi.advanceTimersByTimeAsync(30);
    expect(fireDue).toHaveBeenCalledTimes(1);
    scheduler.start(10);
    await vi.advanceTimersByTimeAsync(10);
    expect(fireDue).toHaveBeenCalledTimes(2);
  });

  it.each([0, -1, 1.5, NaN, Infinity, 2_147_483_648])("rejects unsupported timer interval %j", (interval) => {
    scheduler = new Scheduler({ scheduleStore: { fireDue: vi.fn() } });
    expect(() => scheduler!.start(interval)).toThrow(/interval/);
    expect(vi.getTimerCount()).toBe(0);
  });
});

 it("keeps input-bearing database and reporter failures out of default logs", async () => {
  const marker = "fixture-private-run-input";
  const error = new Error(`Failed SQL params: ${marker}`);
  const reportingError = new Error(`Reporter rejected: ${marker}`);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  scheduler = new Scheduler({ scheduleStore: { fireDue: vi.fn().mockRejectedValue(error) } });
  scheduler.start(10); await vi.advanceTimersByTimeAsync(10); scheduler.stop();
  const onError = vi.fn().mockRejectedValue(reportingError);
  scheduler = new Scheduler({ scheduleStore: { fireDue: vi.fn().mockRejectedValue(error) }, onError });
  scheduler.start(10); await vi.advanceTimersByTimeAsync(10);
  expect(onError).toHaveBeenCalledWith(error);
  expect(JSON.stringify(log.mock.calls)).not.toContain(marker);
  expect(log.mock.calls.flat()).not.toContain(error);
  expect(log.mock.calls.flat().some((v) => v instanceof AggregateError)).toBe(false);
});
