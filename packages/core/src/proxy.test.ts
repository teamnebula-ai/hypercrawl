import { describe, it, expect } from "vitest";
import { ProxyPool } from "./proxy.js";

describe("ProxyPool", () => {
  it("round-robins through URLs", () => {
    const p = new ProxyPool(["a", "b", "c"]);
    expect([p.next(), p.next(), p.next(), p.next()]).toEqual(["a", "b", "c", "a"]);
  });

  it("trips a URL after failureThreshold failures and skips it", () => {
    const p = new ProxyPool(["a", "b"], { failureThreshold: 2, resetMs: 60_000 });
    p.next(); p.next();
    p.markFailure("a");
    p.markFailure("a");
    expect(p.next()).toBe("b");
    expect(p.next()).toBe("b");
  });

  it("returns undefined when all URLs are tripped", () => {
    const p = new ProxyPool(["a"], { failureThreshold: 1 });
    p.markFailure("a");
    expect(p.next()).toBeUndefined();
  });

  it("auto-resets a tripped URL after resetMs", () => {
    let t = 1_000;
    const p = new ProxyPool(["a"], { failureThreshold: 1, resetMs: 5_000, now: () => t });
    p.markFailure("a");
    expect(p.next()).toBeUndefined();
    t = 7_000;
    expect(p.next()).toBe("a");
  });

  it("markSuccess clears a partial failure count", () => {
    const p = new ProxyPool(["a"], { failureThreshold: 2 });
    p.markFailure("a");
    p.markSuccess("a");
    p.markFailure("a");
    expect(p.next()).toBe("a");
  });
});
