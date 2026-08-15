import { describe, it, expect } from "vitest";
import { EventRing } from "./ops-tools.js";
import type { AcquireRecord } from "@hypercrawl/core";

const rec = (url: string, tier: number): AcquireRecord =>
  ({ url, tier, ok: true, costUsd: 0.01, ms: 100 }) as unknown as AcquireRecord;

describe("EventRing", () => {
  it("retains pushed records", () => {
    const ring = new EventRing(10);
    ring.push(rec("https://a", 0));
    ring.push(rec("https://b", 1));
    expect(ring.all()).toHaveLength(2);
  });

  it("evicts the oldest past capacity", () => {
    const ring = new EventRing(2);
    ring.push(rec("https://a", 0));
    ring.push(rec("https://b", 1));
    ring.push(rec("https://c", 2));
    expect(ring.all()).toHaveLength(2);
    expect(ring.all()[0]!.url).toBe("https://b");
  });

  it("recent(n) returns the newest n, oldest first", () => {
    const ring = new EventRing(10);
    ring.push(rec("https://a", 0));
    ring.push(rec("https://b", 1));
    ring.push(rec("https://c", 2));
    expect(ring.recent(2).map((r) => r.url)).toEqual(["https://b", "https://c"]);
  });

  it("recent(n) beyond the held count returns everything", () => {
    const ring = new EventRing(10);
    ring.push(rec("https://a", 0));
    expect(ring.recent(50)).toHaveLength(1);
  });

  it("is empty before anything is pushed", () => {
    expect(new EventRing(5).all()).toEqual([]);
  });
});
