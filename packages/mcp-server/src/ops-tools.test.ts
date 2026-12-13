import { describe, it, expect } from "vitest";
import { EventRing, SessionNoticeRing, registerOpsTools } from "./ops-tools.js";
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

describe("hypercrawl_events session notices", () => {
  it("appends a verified save after acquisitions and includes no cookie values", async () => {
    const tools = new Map<string, (args: { limit?: number }) => Promise<{ content: Array<{ text: string }> }>>();
    registerOpsTools({
      registerTool: (name: string, _config: unknown, handler: (args: { limit?: number }) => Promise<{ content: Array<{ text: string }> }>) => {
        if (name === "hypercrawl_events") tools.set(name, handler);
      },
    } as never, {
      ring: new EventRing(10),
      sessionNotices: (() => {
        const notices = new SessionNoticeRing(10);
        notices.push({
          kind: "session.saved", domain: "facebook.com", cookieCount: 9,
          savedAt: "2026-12-09T00:00:00.000Z", verified: true,
        });
        return notices;
      })(),
      version: "test",
    });
    const text = (await tools.get("hypercrawl_events")!({})).content[0]!.text;
    expect(JSON.parse(text)).toEqual([{
      kind: "session.saved", domain: "facebook.com", cookieCount: 9,
      savedAt: "2026-12-09T00:00:00.000Z", verified: true,
    }]);
    expect(text).not.toContain("fixture-secret");
  });
});
