import { describe, it, expect, vi } from "vitest";
import { fetchWithEscalation } from "@hypercrawl/core";
import type { ReadAsk } from "@hypercrawl/platforms";
import { createReadRouter, ladderOverrides } from "./read-route.js";

const ASK: ReadAsk = { platform: "x", capability: "posts", url: "https://x.com/ada", limit: 20 };

const logged = () => {
  const lines: Array<Record<string, unknown>> = [];
  return { lines, log: (l: Record<string, unknown>) => void lines.push(l) };
};

describe("createReadRouter", () => {
  it("goes direct and says so in the log", async () => {
    const { lines, log } = logged();
    const router = createReadRouter({ tenant: () => "t1", log });
    expect(await router.routeRead(ASK)).toBe("direct");
    expect(lines[0]).toMatchObject({ event: "route", tenant: "t1", route: "direct", decidedBy: "default", url: ASK.url });
  });

  it("logs how each read ended", () => {
    const { lines, log } = logged();
    const router = createReadRouter({ tenant: () => "t1", log });
    router.onRead({ platform: "x", capability: "posts", url: ASK.url, route: "direct", records: 6 });
    expect(lines[0]).toMatchObject({ event: "read", tenant: "t1", route: "direct", records: 6, url: ASK.url });
  });
});

describe("ladderOverrides", () => {
  it("takes X pages off the metered residential rung", () => {
    expect(ladderOverrides("https://x.com/ada")).toEqual({ residentialProxy: "" });
    expect(ladderOverrides("https://twitter.com/ada")).toEqual({ residentialProxy: "" });
  });

  it("leaves other sites on the ladder as they were", () => {
    expect(ladderOverrides("https://example.com/")).toEqual({});
  });

  it("really does skip the residential rung for X", async () => {
    const fetchHtml = vi.fn(async () => "<html><title>Just a moment...</title></html>");
    await fetchWithEscalation("https://x.com/ada", {
      fetchHtml,
      env: { HYPERCRAWL_RESIDENTIAL_PROXY: "http://u:p@metered.example:1" },
      ...ladderOverrides("https://x.com/ada"),
    }).catch(() => undefined);
    expect(fetchHtml.mock.calls.some((c) => (c as unknown[])[1])).toBe(false);
  });
});
