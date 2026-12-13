/**
 * Instagram's request filter and the egress route guard share one Puppeteer page.
 * Both must decide every request (cooperative interception), and switching the
 * page back to interactive mode must not switch the guard off.
 */
import { afterEach, describe, expect, it } from "vitest";
import { installEgressRouteGuard, type EgressAddress } from "@hypercrawl/core/egress";
import { configureInstagramRequestClock, igRequest, prepareInstagramInteraction } from "./instagram-web.js";

const resolver = async (host: string): Promise<EgressAddress[]> => {
  if (host === "www.instagram.com") return [{ address: "157.240.1.174", family: 4 }];
  if (host === "metadata.test") return [{ address: "169.254.169.254", family: 4 }];
  throw new Error("ENOTFOUND");
};

/** A Puppeteer-shaped page that resolves interception the way Puppeteer's cooperative mode does. */
function cooperativePage() {
  let intercepting = false;
  const handlers = new Set<(r: unknown) => void>();
  const responseHandlers = new Set<(r: unknown) => void>();
  const mainFrame = {};
  const outcomes: Array<{ url: string; outcome: "continue" | "abort" | "unhandled" }> = [];
  let current = "about:blank";

  /** Run every handler, then pick the highest-priority decision (abort wins ties). */
  async function send(url: string, method = "GET", navigation = false): Promise<"continue" | "abort" | "unhandled"> {
    if (!intercepting) {
      outcomes.push({ url, outcome: "continue" });
      return "continue";
    }
    const decisions: Array<{ action: "continue" | "abort"; priority: number }> = [];
    const queued: Array<() => unknown> = [];
    const request = {
      url: () => url, method: () => method, isNavigationRequest: () => navigation, frame: () => mainFrame,
      isInterceptResolutionHandled: () => false,
      continueRequestOverrides: () => ({}),
      continue: async (_o?: unknown, priority?: number) => {
        if (priority === undefined) throw new Error("legacy (non-cooperative) continue would bypass other handlers");
        decisions.push({ action: "continue", priority });
      },
      abort: async (_c?: string, priority?: number) => {
        if (priority === undefined) throw new Error("legacy (non-cooperative) abort");
        decisions.push({ action: "abort", priority });
      },
      enqueueInterceptAction: (a: () => unknown) => queued.push(a),
    };
    for (const h of handlers) h(request);
    for (const a of queued) await a();
    await new Promise((r) => setTimeout(r, 0));
    let outcome: "continue" | "abort" | "unhandled" = "unhandled";
    let best = -Infinity;
    for (const d of decisions) {
      if (d.priority > best || (d.priority === best && d.action === "abort")) {
        best = d.priority;
        outcome = d.action;
      }
    }
    outcomes.push({ url, outcome });
    return outcome;
  }

  const page = {
    url: () => current,
    content: async () => "<main>feed</main>",
    mainFrame: () => mainFrame,
    setJavaScriptEnabled: async () => {},
    setRequestInterception: async (on: boolean) => { intercepting = on; },
    on: (e: string, h: (r: unknown) => void) => { (e === "request" ? handlers : responseHandlers).add(h); },
    off: (e: string, h: (r: unknown) => void) => { (e === "request" ? handlers : responseHandlers).delete(h); },
    goto: async (url: string) => {
      if ((await send(url, "GET", true)) !== "continue") throw new Error(`navigation to ${url} refused`);
      current = url;
      return { status: () => 200, headers: () => ({}) };
    },
    evaluate: async <A, R>(_fn: (arg: A) => Promise<R>, arg: A): Promise<R> => {
      const r = arg as unknown as { url: string; method: string };
      const outcome = await send(r.url, r.method);
      if (outcome !== "continue") throw new Error("in-page request refused");
      return { status: 200, text: JSON.stringify({ status: "ok" }), retryAfter: null } as R;
    },
  };
  configureInstagramRequestClock(page, { now: () => 0, sleep: async () => {} });
  return { page, send, outcomes, isIntercepting: () => intercepting };
}

afterEach(() => {
  delete process.env.HYPERCRAWL_ALLOW_PRIVATE_NETWORK;
});

describe("Instagram page with the egress guard", () => {
  it("lets both handlers decide every request, and keeps the guard on in interactive mode", async () => {
    const { page, send, isIntercepting } = cooperativePage();
    expect(await installEgressRouteGuard(page, { resolver, allowPrivate: false })).toBe(true);

    const res = await igRequest(page, { method: "GET", path: "/api/v1/accounts/current_user/" });
    expect(res.status).toBe(200);

    // Instagram's filter allows top-level instagram.com documents; the guard still
    // refuses a private destination, and its abort outranks the filter's continue.
    expect(await send("http://169.254.169.254/latest/meta-data/", "GET", true)).toBe("abort");
    // Unknown traffic stays blocked by Instagram's filter even when the guard allows it.
    expect(await send("https://www.instagram.com/graphql/query", "POST")).toBe("abort");

    await prepareInstagramInteraction(page);
    expect(isIntercepting()).toBe(true);
    // Scripts run freely again (the Instagram filter is gone) ...
    expect(await send("https://www.instagram.com/graphql/query", "POST")).toBe("continue");
    // ... but the egress guard still refuses private destinations.
    expect(await send("https://metadata.test/", "GET")).toBe("abort");
  });

  it("turns interception off for interactive mode when no guard is installed", async () => {
    const { page, isIntercepting } = cooperativePage();
    await igRequest(page, { method: "GET", path: "/api/v1/accounts/current_user/" });
    expect(isIntercepting()).toBe(true);
    await prepareInstagramInteraction(page);
    expect(isIntercepting()).toBe(false);
  });
});
