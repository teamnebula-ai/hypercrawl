import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { ServeLifetime, installServeShutdown } from "./serve-lifetime.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

describe("serving process ownership", () => {
  it("fences admission and waits for requests and stoppers before ordered disposal", async () => {
    const owner = new ServeLifetime(), request = deferred(), worker = deferred(), phases: string[] = [];
    const admitted = owner.run(async () => { phases.push("request"); await request.promise; phases.push("request done"); });
    owner.onStop(async () => { phases.push("worker fenced"); await worker.promise; phases.push("worker done"); });
    owner.onStop(() => { phases.push("HTTP fenced"); });
    owner.afterDrain(() => { phases.push("browser"); }); owner.afterDrain(() => { phases.push("bridge"); });
    owner.afterDrain(() => { phases.push("database"); });
    const stop = owner.stopAndWait(); expect(owner.stopAndWait()).toBe(stop);
    await expect(owner.run(async () => undefined)).rejects.toThrow("shutting down");
    await Promise.resolve(); expect(phases).toContain("HTTP fenced"); expect(phases).not.toContain("browser");
    request.resolve(); await admitted; expect(phases).not.toContain("browser");
    worker.resolve(); await stop;
    expect(phases.slice(-3)).toEqual(["browser", "bridge", "database"]);
    expect(() => owner.onStop(() => undefined)).toThrow("during shutdown");
    expect(() => owner.afterDrain(() => undefined)).toThrow("during shutdown");
  });

  it("continues cleanup and reports failures after all owned work settles", async () => {
    const owner = new ServeLifetime(), phases: string[] = [];
    owner.onStop(() => { phases.push("stop"); throw new Error("stop failed"); });
    owner.afterDrain(async () => { phases.push("browser"); throw new Error("page failed"); });
    owner.afterDrain(() => { phases.push("database"); });
    const rejected = owner.run(async () => { throw new Error("request failed"); });
    await expect(rejected).rejects.toThrow("request failed");
    const error = await owner.stopAndWait().catch((e: AggregateError) => e);
    if (!(error instanceof AggregateError)) throw new Error("Expected shutdown error");
    expect(error.errors.map((e: Error) => e.message)).toEqual(["stop failed", "page failed"]);
    expect(phases).toEqual(["stop", "browser", "database"]);
  });

  it.each(["SIGINT", "SIGTERM", "end"])("drains once for %s and repeated signals", async (event) => {
    const owner = new ServeLifetime(), signals = new EventEmitter(), input = new EventEmitter(), wait = deferred();
    const stop = vi.fn(async () => wait.promise), errors = vi.fn(); owner.onStop(stop);
    installServeShutdown(owner, signals, input, errors);
    (event === "end" ? input : signals).emit(event); signals.emit("SIGTERM"); signals.emit("SIGINT");
    await Promise.resolve(); expect(stop).toHaveBeenCalledOnce();
    expect(signals.listenerCount("SIGTERM")).toBe(1);
    wait.resolve(); await owner.stopAndWait(); await Promise.resolve(); await Promise.resolve();
    expect(errors).not.toHaveBeenCalled(); expect(signals.listenerCount("SIGTERM")).toBe(0);
    expect(input.listenerCount("end")).toBe(0);
  });

  it("detaches listeners after programmatic startup or runtime failure drain", async () => {
    const owner = new ServeLifetime(), signals = new EventEmitter(), input = new EventEmitter();
    installServeShutdown(owner, signals, input, vi.fn());
    await owner.stopAndWait();
    expect(signals.listenerCount("SIGTERM")).toBe(0); expect(input.listenerCount("error")).toBe(0);
  });

  it("handles EOF that arrived before listener installation", async () => {
    const owner = new ServeLifetime(), signals = new EventEmitter(), input = Object.assign(new EventEmitter(), { readableEnded: true });
    const stop = vi.fn(); owner.onStop(stop); installServeShutdown(owner, signals, input, vi.fn());
    await owner.stopAndWait(); expect(stop).toHaveBeenCalledOnce();
  });

  it("reports input and cleanup errors while draining", async () => {
    const owner = new ServeLifetime(), signals = new EventEmitter(), input = new EventEmitter(), errors: unknown[] = [];
    owner.onStop(() => { throw new Error("cleanup failed"); });
    installServeShutdown(owner, signals, input, (error) => errors.push(error));
    input.emit("error", new Error("input failed"));
    await owner.stopAndWait().catch(() => undefined); await Promise.resolve();
    expect(errors).toHaveLength(2);
  });
});
