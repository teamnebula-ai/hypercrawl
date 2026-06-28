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

  it("re-trips a cooled-down (half-open) URL immediately on a single failure", () => {
    // A chronically-bad proxy must not get the full failure budget again after
    // every cooldown — once it has been tripped, its post-cooldown probe is on
    // probation: ONE failure re-trips it (half-open semantics), so a dead exit
    // stops being handed out instead of being re-used `threshold` times per window.
    let t = 1_000;
    const p = new ProxyPool(["a", "b"], { failureThreshold: 3, resetMs: 5_000, now: () => t });
    // Trip "a" the normal way (threshold failures).
    p.markFailure("a");
    p.markFailure("a");
    p.markFailure("a");
    expect(p.next()).toBe("b"); // "a" tripped → skipped

    // Cooldown elapses: "a" is handed out again as a half-open probe.
    t = 7_000;
    expect(p.next()).toBe("a");

    // The probe fails — a SINGLE failure must re-trip it immediately, not start
    // a fresh threshold countdown.
    p.markFailure("a");
    expect(p.next()).toBe("b"); // "a" re-tripped, skipped again
    expect(p.next()).toBe("b");
  });

  it("a successful half-open probe closes the breaker (back to full budget)", () => {
    let t = 1_000;
    const p = new ProxyPool(["a"], { failureThreshold: 2, resetMs: 5_000, now: () => t });
    p.markFailure("a");
    p.markFailure("a");
    expect(p.next()).toBeUndefined(); // tripped

    t = 7_000;
    expect(p.next()).toBe("a"); // half-open probe
    p.markSuccess("a"); // probe succeeded → breaker closed, full budget restored

    // It now takes the full threshold again to re-trip (not a single failure).
    p.markFailure("a");
    expect(p.next()).toBe("a"); // one failure < threshold → still served
  });
});
