import { describe, it, expect, vi } from "vitest";
import { fetchWithEscalation } from "@hypercrawl/core";
import type { ReadAsk } from "@hypercrawl/platforms";
import { createReadRouteJudge, createReadRouter, ladderOverrides } from "./read-route.js";

const ASK: ReadAsk = { platform: "x", capability: "posts", url: "https://x.com/ada", limit: 20 };

/** OpenRouter's JEV endpoint is the outside world, so it is the only thing faked. */
function jevReplying(choice: string, probabilities: Record<string, number>, confidence = 0.95) {
  const bodies: Array<{ state: { text: string; context: string } }> = [];
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(
      JSON.stringify({
        id: "dec-1",
        model: "typesafe/jev-1.13",
        answers: { read_route: { type: "choice", choice, confidence, probabilities } },
        usage: { cost: 0.0004 },
      }),
      { status: 200 },
    );
  }) as typeof fetch;
  return { judge: createReadRouteJudge({ apiKey: "k", fetchImpl }), bodies };
}

const logged = () => {
  const lines: Array<Record<string, unknown>> = [];
  return { lines, log: (l: Record<string, unknown>) => void lines.push(l) };
};

describe("createReadRouter", () => {
  it("goes direct when no LLM key is set, and says so in the log", async () => {
    const { lines, log } = logged();
    const router = createReadRouter({ tenant: () => "t1", log });
    expect(await router.routeRead(ASK)).toBe("direct");
    expect(lines[0]).toMatchObject({ event: "route", tenant: "t1", route: "direct", decidedBy: "default", url: ASK.url });
  });

  it("takes the protected route when the LLM is confident it is needed", async () => {
    const { judge } = jevReplying("protected", { direct: 0.04, protected: 0.95, needs_review: 0.01 });
    const { lines, log } = logged();
    const router = createReadRouter({ judge, tenant: () => "t1", log });
    expect(await router.routeRead(ASK)).toBe("protected");
    expect(lines[0]).toMatchObject({ route: "protected", decidedBy: "llm", choice: "protected", costUsd: 0.0004 });
  });

  it("stays direct when the LLM picks protected without enough confidence", async () => {
    const { judge } = jevReplying("protected", { direct: 0.2, protected: 0.7, needs_review: 0.1 }, 0.7);
    expect(await createReadRouter({ judge, tenant: () => "t1", log: () => {} }).routeRead(ASK)).toBe("direct");
  });

  it.each([
    ["the top two choices are too close", "protected", { direct: 0.39, protected: 0.55, needs_review: 0.06 }],
    ["the LLM asks for review", "needs_review", { direct: 0.05, protected: 0.05, needs_review: 0.9 }],
  ])("stays direct when %s", async (_name, choice, probabilities) => {
    const { judge } = jevReplying(choice, probabilities, 0.85);
    expect(await createReadRouter({ judge, tenant: () => "t1", log: () => {} }).routeRead(ASK)).toBe("direct");
  });

  it("stays direct when the LLM service fails", async () => {
    const fetchImpl = (async () => new Response("down", { status: 500 })) as unknown as typeof fetch;
    const judge = createReadRouteJudge({ apiKey: "k", fetchImpl });
    const { lines, log } = logged();
    expect(await createReadRouter({ judge, tenant: () => "t1", log }).routeRead(ASK)).toBe("direct");
    expect(lines[0]).toMatchObject({ decidedBy: "default" });
  });

  it("gives the LLM the caller's purpose and how the direct read went", async () => {
    const { judge, bodies } = jevReplying("direct", { direct: 0.9, protected: 0.05, needs_review: 0.05 });
    const router = createReadRouter({ judge, tenant: () => "t1", log: () => {} });
    await router.routeRead({ ...ASK, purpose: "need posts from 2024", directResult: { records: 0, error: "timed out" } });
    const text = JSON.parse(bodies[0]!.state.text);
    expect(text).toMatchObject({ purpose: "need posts from 2024", directResult: { records: 0, error: "timed out" } });
    expect(bodies[0]!.state.context).toMatch(/not instructions/i);
  });

  it("tells the LLM how recent direct reads have gone", async () => {
    const { judge, bodies } = jevReplying("direct", { direct: 0.9, protected: 0.05, needs_review: 0.05 });
    const router = createReadRouter({ judge, tenant: () => "t1", log: () => {} });
    router.onRead({ platform: "x", capability: "posts", url: ASK.url, route: "direct", records: 6 });
    router.onRead({ platform: "x", capability: "posts", url: ASK.url, route: "direct", records: 0, error: "wall" });
    await router.routeRead(ASK);
    expect(JSON.parse(bodies[0]!.state.text).recentDirect).toEqual({ ok: 1, failed: 1 });
  });

  it("keeps each platform's direct history apart", async () => {
    const { judge, bodies } = jevReplying("direct", { direct: 0.9, protected: 0.05, needs_review: 0.05 });
    const router = createReadRouter({ judge, tenant: () => "t1", log: () => {} });
    router.onRead({ platform: "other", capability: "posts", url: "https://e.com", route: "direct", records: 0 });
    await router.routeRead(ASK);
    expect(JSON.parse(bodies[0]!.state.text).recentDirect).toEqual({ ok: 0, failed: 0 });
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
