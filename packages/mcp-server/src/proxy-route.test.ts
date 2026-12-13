import { describe, it, expect, vi } from "vitest";
import { fetchWithEscalation } from "@hypercrawl/core";
import {
  buildResidentialGate,
  classifyDirectError,
  createProxyRouteJudge,
  proxyRouteEvidence,
  residentialGateFromEnv,
} from "./proxy-route.js";

const PROXY = "http://user:pw@geo.iproyal.com:12321";
const BLOCKED = "<html><title>Just a moment...</title><body>checking your browser</body></html>";
const REAL = "<html><body><h1>Real page</h1><p>" + "x".repeat(300) + "</p></body></html>";
const ENV = { HYPERCRAWL_IPROYAL_PAUSED: "0" } as NodeJS.ProcessEnv;

/** OpenRouter's JEV endpoint is the outside world, so it is the only judge input faked. */
function jev(reply: { choice: string; probabilities: Record<string, number>; confidence?: number } | { status: number }) {
  const bodies: Array<{ state: { text: string } }> = [];
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    if ("status" in reply) return new Response("upstream down", { status: reply.status });
    return new Response(
      JSON.stringify({
        id: "dec-1",
        model: "typesafe/jev-1.13",
        answers: {
          proxy_route: {
            type: "choice",
            choice: reply.choice,
            confidence: reply.confidence ?? 0.95,
            probabilities: reply.probabilities,
          },
        },
        usage: { cost: 0.0003 },
      }),
      { status: 200 },
    );
  }) as typeof fetch;
  return { judge: createProxyRouteJudge({ apiKey: "k", fetchImpl }), bodies };
}

/** The browser is the other outside dependency: direct is blocked, residential returns the real page. */
function browser() {
  return vi.fn(async (_url: string, proxy?: string) => (proxy ? REAL : BLOCKED));
}

async function crawl(url: string, gate: NonNullable<ReturnType<typeof buildResidentialGate>>["gate"] | undefined, unblocker = true) {
  const fetchHtml = browser();
  const unblockerFetch = vi.fn(async () => REAL);
  const result = await fetchWithEscalation(url, {
    fetchHtml,
    residentialProxy: PROXY,
    env: ENV,
    ...(unblocker ? { unblockerFetch } : {}),
    ...(gate ? { residentialGate: gate } : {}),
  });
  const usedResidential = fetchHtml.mock.calls.some(([, proxy]) => proxy === PROXY);
  return { result, usedResidential, unblockerFetch };
}

const quiet = { tenant: () => "t1", log: () => {} };

describe("JEV proxy routing on the escalation ladder", () => {
  it("skips IPRoyal when JEV is confident the block is not bot protection", async () => {
    const { judge } = jev({ choice: "regular", probabilities: { regular: 0.92, protected: 0.05, needs_review: 0.03 } });
    const lines: Array<Record<string, unknown>> = [];
    const gate = buildResidentialGate({ judge, tenant: () => "t1", log: (l) => void lines.push(l) })!.gate;
    const { result, usedResidential, unblockerFetch } = await crawl("https://shop.example.com/p/1", gate);
    expect(usedResidential).toBe(false);
    expect(unblockerFetch).toHaveBeenCalledOnce();
    expect(result.via).toBe("unblocker");
    expect(lines[0]).toMatchObject({ event: "route", tenant: "t1", host: "shop.example.com", route: "regular", decidedBy: "llm", costUsd: 0.0003 });
  });

  it("uses IPRoyal when JEV is confident the site is blocking bot traffic", async () => {
    const { judge } = jev({ choice: "protected", probabilities: { regular: 0.04, protected: 0.94, needs_review: 0.02 } });
    const { result, usedResidential } = await crawl("https://shop.example.com/p/1", buildResidentialGate({ judge, ...quiet })!.gate);
    expect(usedResidential).toBe(true);
    expect(result.via).toBe("residential");
  });

  // IPRoyal is metered: an unsure JEV answer skips it and lets the unblocker try
  // (Shawn, 2026-11-26). Only a confident "protected" spends residential bandwidth.
  it("skips IPRoyal when JEV picks regular without enough confidence", async () => {
    const { judge } = jev({ choice: "regular", probabilities: { regular: 0.55, protected: 0.4, needs_review: 0.05 }, confidence: 0.55 });
    const lines: Array<Record<string, unknown>> = [];
    const gate = buildResidentialGate({ judge, tenant: () => "t1", log: (l) => void lines.push(l) })!.gate;
    const { usedResidential, unblockerFetch } = await crawl("https://shop.example.com/p/1", gate);
    expect(usedResidential).toBe(false);
    expect(unblockerFetch).toHaveBeenCalledOnce();
    expect(lines[0]).toMatchObject({ route: "regular", decidedBy: "default_unsure" });
  });

  it("skips IPRoyal when JEV leans protected without enough confidence", async () => {
    const { judge } = jev({ choice: "protected", probabilities: { regular: 0.35, protected: 0.6, needs_review: 0.05 }, confidence: 0.6 });
    const { usedResidential } = await crawl("https://shop.example.com/p/1", buildResidentialGate({ judge, ...quiet })!.gate);
    expect(usedResidential).toBe(false);
  });

  it("skips IPRoyal when JEV says the evidence needs review", async () => {
    const { judge } = jev({ choice: "needs_review", probabilities: { regular: 0.3, protected: 0.3, needs_review: 0.4 }, confidence: 0.4 });
    const { usedResidential } = await crawl("https://shop.example.com/p/1", buildResidentialGate({ judge, ...quiet })!.gate);
    expect(usedResidential).toBe(false);
  });

  it("keeps IPRoyal when JEV is down, so an outage never removes a working tier", async () => {
    const { judge } = jev({ status: 503 });
    const lines: Array<Record<string, unknown>> = [];
    const gate = buildResidentialGate({ judge, tenant: () => "t1", log: (l) => void lines.push(l) })!.gate;
    const { usedResidential } = await crawl("https://shop.example.com/p/1", gate);
    expect(usedResidential).toBe(true);
    expect(lines[0]).toMatchObject({ route: "residential", decidedBy: "default" });
  });

  it("never asks JEV for hosts that must stay on IPRoyal", async () => {
    const { judge, bodies } = jev({ choice: "regular", probabilities: { regular: 0.99, protected: 0.005, needs_review: 0.005 } });
    const { usedResidential } = await crawl("https://www.instagram.com/nasa/", buildResidentialGate({ judge, ...quiet })!.gate);
    expect(bodies).toHaveLength(0);
    expect(usedResidential).toBe(true);
  });

  it("does not ask JEV for a page the direct fetch already got", async () => {
    const { judge, bodies } = jev({ choice: "regular", probabilities: { regular: 0.99, protected: 0.005, needs_review: 0.005 } });
    const fetchHtml = vi.fn(async () => REAL);
    await fetchWithEscalation("https://shop.example.com/", {
      fetchHtml,
      residentialProxy: PROXY,
      env: ENV,
      residentialGate: buildResidentialGate({ judge, ...quiet })!.gate,
    });
    expect(bodies).toHaveLength(0);
  });

  it("has no gate without a JEV key, leaving the ladder as it was", () => {
    expect(residentialGateFromEnv({}, () => "t1")).toBeUndefined();
    expect(residentialGateFromEnv({ JEV_OPENROUTER_API_KEY: "  " }, () => "t1")).toBeUndefined();
    expect(residentialGateFromEnv({ JEV_OPENROUTER_API_KEY: "k" }, () => "t1")?.gate).toBeTypeOf("function");
  });

  it("sends JEV a short summary, never the page body or query string", async () => {
    const { judge, bodies } = jev({ choice: "protected", probabilities: { regular: 0.04, protected: 0.94, needs_review: 0.02 } });
    const secretBody = BLOCKED.replace("checking your browser", "checking your browser SECRET-BODY-TEXT");
    await fetchWithEscalation("https://shop.example.com/p/1?token=abc", {
      fetchHtml: async (_u, proxy) => (proxy ? REAL : secretBody),
      residentialProxy: PROXY,
      env: ENV,
      residentialGate: buildResidentialGate({ judge, ...quiet })!.gate,
    });
    const sent = bodies[0]!.state.text;
    expect(sent).not.toContain("SECRET-BODY-TEXT");
    expect(sent).not.toContain("token=abc");
    expect(JSON.parse(sent)).toMatchObject({
      host: "shop.example.com",
      path: "/p/1",
      unblockerAvailable: false,
      directTitle: "Just a moment...",
      // Markers carry where they matched (heading:, text:) since the visible-text block detector.
      blockMarkers: expect.arrayContaining(["heading:just a moment", "text:checking your browser"]),
    });
  });

  it("passes the direct navigation error when the direct fetch threw", () => {
    expect(proxyRouteEvidence({ url: "https://a.example/x", directError: "net::ERR_TIMED_OUT", unblockerAvailable: true })).toEqual({
      host: "a.example",
      path: "/x",
      unblockerAvailable: true,
      directErrorKind: "timeout",
      directError: "net::ERR_TIMED_OUT",
    });
  });

  it("asks JEV once per host and block, not once per page", async () => {
    const { judge, bodies } = jev({ choice: "regular", probabilities: { regular: 0.92, protected: 0.05, needs_review: 0.03 } });
    let t = 0;
    const gate = buildResidentialGate({ judge, ...quiet, now: () => t })!.gate;
    for (const p of ["/a", "/b", "/c"]) await crawl(`https://shop.example.com${p}`, gate);
    expect(bodies).toHaveLength(1);
    t += 11 * 60_000;
    await crawl("https://shop.example.com/d", gate);
    expect(bodies).toHaveLength(2);
  });

  it("re-asks after an unsure answer instead of caching it", async () => {
    const { judge, bodies } = jev({ choice: "needs_review", probabilities: { regular: 0.3, protected: 0.3, needs_review: 0.4 }, confidence: 0.4 });
    const gate = buildResidentialGate({ judge, ...quiet })!.gate;
    await crawl("https://shop.example.com/a", gate);
    await crawl("https://shop.example.com/b", gate);
    expect(bodies).toHaveLength(2);
  });

  it("keeps IPRoyal without asking when the direct fetch threw and no unblocker follows", async () => {
    const { judge, bodies } = jev({ choice: "regular", probabilities: { regular: 0.99, protected: 0.005, needs_review: 0.005 } });
    const fetchHtml = vi.fn(async (_u: string, proxy?: string) => {
      if (!proxy) throw new Error("net::ERR_TIMED_OUT");
      return REAL;
    });
    const r = await fetchWithEscalation("https://shop.example.com/", {
      fetchHtml,
      residentialProxy: PROXY,
      env: ENV,
      residentialGate: buildResidentialGate({ judge, ...quiet })!.gate,
    });
    expect(bodies).toHaveLength(0);
    expect(r.via).toBe("residential");
  });

  it("lets JEV send an Akamai Access Denied page to IPRoyal even when an unblocker exists", async () => {
    const { judge, bodies } = jev({ choice: "protected", probabilities: { regular: 0.03, protected: 0.95, needs_review: 0.02 } });
    const fetchHtml = vi.fn(async (_u: string, proxy?: string) => (proxy ? REAL : "<html>Access Denied</html>"));
    const r = await fetchWithEscalation("https://www.store.example/item", {
      fetchHtml,
      residentialProxy: PROXY,
      env: ENV,
      unblockerFetch: async () => REAL,
      residentialGate: buildResidentialGate({ judge, ...quiet })!.gate,
    });
    expect(bodies).toHaveLength(1);
    expect(r.via).toBe("residential");
  });

  it("names the kind of navigation failure", () => {
    expect(classifyDirectError("page.goto: Timeout 30000ms exceeded.")).toBe("timeout");
    expect(classifyDirectError("net::ERR_CONNECTION_RESET at https://a")).toBe("connection_reset");
    expect(classifyDirectError("net::ERR_CONNECTION_REFUSED")).toBe("connection_refused");
    expect(classifyDirectError("net::ERR_NAME_NOT_RESOLVED")).toBe("dns");
    expect(classifyDirectError("net::ERR_CERT_DATE_INVALID")).toBe("tls");
    expect(classifyDirectError("net::ERR_ABORTED at https://a")).toBe("aborted");
    expect(classifyDirectError("something odd")).toBe("other");
  });

  it("sends JEV this host's recent direct and residential outcomes", async () => {
    const { judge, bodies } = jev({ choice: "regular", probabilities: { regular: 0.95, protected: 0.03, needs_review: 0.02 } });
    const router = buildResidentialGate({ judge, ...quiet })!;
    for (let i = 0; i < 3; i++) router.record({ url: "https://slow.example/a", via: "direct", blocked: false, triedResidential: false });
    router.record({ url: "https://slow.example/b", via: "unblocker", blocked: false, triedResidential: true });
    router.record({ url: "https://other.example/", via: "direct", blocked: false, triedResidential: false });
    await router.gate({ url: "https://slow.example/c", directError: "page.goto: Timeout 30000ms exceeded.", unblockerAvailable: true });
    expect(JSON.parse(bodies[0]!.state.text)).toMatchObject({
      directErrorKind: "timeout",
      hostHistory: { directOk: 3, directFailed: 1, residentialOk: 0, residentialFailed: 1 },
    });
  });

  it("records a ladder that threw as a failed direct fetch", async () => {
    const { judge, bodies } = jev({ choice: "protected", probabilities: { regular: 0.03, protected: 0.95, needs_review: 0.02 } });
    const router = buildResidentialGate({ judge, ...quiet })!;
    router.record({ url: "https://hard.example/a", blocked: true, triedResidential: true });
    router.record({ url: "https://hard.example/b", via: "specialist", blocked: false, triedResidential: false });
    await router.gate({ url: "https://hard.example/c", directHtml: BLOCKED, unblockerAvailable: true });
    expect(JSON.parse(bodies[0]!.state.text).hostHistory).toEqual({ directOk: 0, directFailed: 1, residentialOk: 0, residentialFailed: 1 });
  });
});
