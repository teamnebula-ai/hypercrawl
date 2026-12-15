/**
 * The bounded SPA settle phase of the learning loop, on a virtual clock. A scripted page
 * timeline (DOM states + network requests) drives the SAME `settlePage` + `NetworkActivity`
 * the live recording sessions use, so every timing rule is checked deterministically:
 *
 *   - a static page (no framework markers, real content, nothing pending) is not waited on;
 *   - an SPA is held until the network AND the DOM have been quiet for a window, and while it
 *     still looks like a loading shell (near-empty body / aria-busy), up to a hard cap;
 *   - long-polling and repeating analytics beacons do not hold the settle open;
 *   - a page that never goes quiet stops at the cap.
 */
import { describe, expect, it } from "vitest";
import {
  NetworkActivity,
  SETTLE_DEFAULTS,
  looksLikeSpa,
  settlePage,
  type PageSignals,
  type SettleProbe,
} from "./spa-settle.js";

interface DomState {
  at: number;
  textLength: number;
  domSize?: number;
  markers?: string[];
  busy?: boolean;
  scripts?: number;
}
interface Req {
  at: number;
  url: string;
  resourceType?: string;
  /** null = never finishes (a long poll). */
  duration: number | null;
}

/** A virtual-clock probe over a scripted page timeline. Time starts at 0 = settle start. */
function simProbe(dom: DomState[], reqs: Req[]): SettleProbe & { completed: (url: string) => boolean; inspections: number } {
  let t = 0;
  let inspections = 0;
  const activity = new NetworkActivity(() => t);
  const keys = reqs.map(() => ({}));
  const started = new Set<number>();
  const finished = new Set<number>();
  const apply = (): void => {
    reqs.forEach((r, i) => {
      if (!started.has(i) && r.at <= t) {
        started.add(i);
        activity.request(keys[i]!, r.url, r.resourceType ?? "fetch");
      }
      if (started.has(i) && !finished.has(i) && r.duration !== null && r.at + r.duration <= t) {
        finished.add(i);
        activity.finished(keys[i]!);
      }
    });
  };
  const domAt = (): PageSignals => {
    let cur = dom[0]!;
    for (const d of dom) if (d.at <= t) cur = d;
    return {
      markers: cur.markers ?? [],
      textLength: cur.textLength,
      domSize: cur.domSize ?? cur.textLength,
      busy: cur.busy ?? false,
      scripts: cur.scripts ?? 1,
    };
  };
  apply();
  return {
    now: () => t,
    sleep: async (ms) => {
      // Advance in 10 ms steps so request start/finish land at their scripted times.
      const end = t + ms;
      while (t < end) {
        t = Math.min(end, t + 10);
        apply();
      }
    },
    inspect: async () => {
      inspections++;
      return domAt();
    },
    network: () => activity.snapshot(),
    completed: (url) => reqs.some((r, i) => r.url === url && finished.has(i)),
    get inspections() {
      return inspections;
    },
  };
}

const CONTENT = 2_000;

describe("looksLikeSpa", () => {
  const net = { inflight: 0, lastActivityAt: 0 };
  it("is static for a content page with no framework markers and nothing pending", () => {
    expect(looksLikeSpa({ markers: [], textLength: CONTENT, domSize: 400, busy: false, scripts: 2 }, net)).toEqual([]);
  });
  it("flags framework markers, a near-empty scripted body, a busy region and pending XHR/fetch", () => {
    expect(looksLikeSpa({ markers: ["next"], textLength: CONTENT, domSize: 400, busy: false, scripts: 2 }, net)).toContain("framework:next");
    expect(looksLikeSpa({ markers: [], textLength: 12, domSize: 8, busy: false, scripts: 1 }, net)).toContain("shell");
    expect(looksLikeSpa({ markers: [], textLength: CONTENT, domSize: 400, busy: true, scripts: 1 }, net)).toContain("busy");
    expect(looksLikeSpa({ markers: [], textLength: CONTENT, domSize: 400, busy: false, scripts: 1 }, { inflight: 1, lastActivityAt: 0 })).toContain("pending-requests");
  });
  it("does not call a tiny page with no scripts an SPA (nothing can load later)", () => {
    expect(looksLikeSpa({ markers: [], textLength: 40, domSize: 10, busy: false, scripts: 0 }, net)).toEqual([]);
  });
});

describe("settlePage", () => {
  it("does not wait on a static page", async () => {
    const p = simProbe([{ at: 0, textLength: CONTENT, scripts: 0 }], []);
    const r = await settlePage(p);
    expect(r).toMatchObject({ spa: false, reason: "static", waitedMs: 0 });
    expect(p.inspections).toBe(1);
  });

  it("holds an SPA until a fetch fired after hydration has landed, then stops on quiet", async () => {
    const p = simProbe(
      [
        { at: 0, textLength: 10, markers: ["react"] },
        { at: 2_300, textLength: CONTENT, markers: ["react"] },
      ],
      [{ at: 1_200, url: "/api/products", duration: 1_000 }],
    );
    const r = await settlePage(p);
    expect(p.completed("/api/products")).toBe(true);
    expect(r).toMatchObject({ spa: true, reason: "quiet" });
    expect(r.waitedMs).toBeGreaterThanOrEqual(2_200);
    expect(r.waitedMs).toBeLessThan(2_200 + SETTLE_DEFAULTS.networkQuietMs + 400);
  });

  it("keeps waiting through a silent setTimeout gap while the page is still a loading shell", async () => {
    // Nothing happens on the network or in the DOM for 3 s: only the shell says "not done".
    const p = simProbe(
      [
        { at: 0, textLength: 9 },
        { at: 3_150, textLength: CONTENT },
      ],
      [{ at: 3_000, url: "/api/late", duration: 100 }],
    );
    const r = await settlePage(p);
    expect(p.completed("/api/late")).toBe(true);
    expect(r.reason).toBe("quiet");
  });

  it("follows a chained second-hop fetch that starts after the first one returns", async () => {
    const p = simProbe(
      [
        { at: 0, textLength: 10, markers: ["vue"] },
        { at: 2_500, textLength: CONTENT, markers: ["vue"] },
      ],
      [
        { at: 0, url: "/api/session", duration: 900 },
        { at: 1_300, url: "/api/items?session=abc", duration: 1_100 },
      ],
    );
    await settlePage(p);
    expect(p.completed("/api/items?session=abc")).toBe(true);
  });

  it("is not held open by a long poll that never returns", async () => {
    const p = simProbe(
      [
        { at: 0, textLength: 10, markers: ["react"] },
        { at: 1_100, textLength: CONTENT, markers: ["react"] },
      ],
      [
        { at: 0, url: "/poll", duration: null },
        { at: 400, url: "/api/data", duration: 600 },
      ],
    );
    const r = await settlePage(p);
    expect(p.completed("/api/data")).toBe(true);
    expect(r.reason).toBe("quiet");
    expect(r.waitedMs).toBeLessThan(SETTLE_DEFAULTS.longRequestMs + SETTLE_DEFAULTS.networkQuietMs + 500);
  });

  it("is not held open by an analytics beacon that repeats forever", async () => {
    const beacons: Req[] = Array.from({ length: 60 }, (_, i) => ({ at: i * 250, url: `/collect?t=${i}`, duration: 30 }));
    const p = simProbe(
      [
        { at: 0, textLength: 10, markers: ["react"] },
        { at: 1_000, textLength: CONTENT, markers: ["react"] },
      ],
      [...beacons, { at: 300, url: "/api/data", duration: 500 }],
    );
    const r = await settlePage(p);
    expect(p.completed("/api/data")).toBe(true);
    expect(r.reason).toBe("quiet");
    expect(r.waitedMs).toBeLessThan(3_000);
  });

  it("stops at the hard cap on a page whose DOM never stops changing", async () => {
    const ticks: DomState[] = Array.from({ length: 200 }, (_, i) => ({ at: i * 100, textLength: CONTENT + i, markers: ["react"] }));
    const p = simProbe(ticks, []);
    const r = await settlePage(p, { maxMs: 4_000 });
    expect(r.reason).toBe("cap");
    expect(r.waitedMs).toBeGreaterThanOrEqual(4_000);
    expect(r.waitedMs).toBeLessThan(4_000 + 200);
  });

  it("survives an inspect that throws (navigation in flight) and keeps settling", async () => {
    const p = simProbe([{ at: 0, textLength: 10, markers: ["react"] }, { at: 500, textLength: CONTENT, markers: ["react"] }], []);
    let calls = 0;
    const inner = p.inspect;
    const flaky: SettleProbe = {
      ...p,
      now: p.now,
      sleep: p.sleep,
      network: p.network,
      inspect: async () => {
        calls++;
        if (calls === 2) throw new Error("Execution context was destroyed");
        return inner();
      },
    };
    const r = await settlePage(flaky);
    expect(r.reason).toBe("quiet");
  });
});

describe("NetworkActivity", () => {
  it("counts in-flight XHR/fetch/script, ignores images, fonts, beacons and event streams", () => {
    let t = 0;
    const a = new NetworkActivity(() => t);
    for (const type of ["image", "font", "stylesheet", "media", "ping", "eventsource", "websocket"]) a.request({}, `/x.${type}`, type);
    expect(a.snapshot()).toEqual({ inflight: 0, lastActivityAt: Number.NEGATIVE_INFINITY });
    const k = {};
    t = 50;
    a.request(k, "/api/a", "xhr");
    a.request({}, "/app.js", "script");
    expect(a.snapshot().inflight).toBe(2);
    t = 80;
    a.finished(k);
    expect(a.snapshot()).toEqual({ inflight: 1, lastActivityAt: 80 });
  });

  it("drops a request from the in-flight count once it has been pending past longRequestMs", () => {
    let t = 0;
    const a = new NetworkActivity(() => t, { longRequestMs: 2_000 });
    a.request({}, "/poll", "fetch");
    t = 1_999;
    expect(a.snapshot().inflight).toBe(1);
    t = 2_001;
    expect(a.snapshot().inflight).toBe(0);
  });

  it("treats the same endpoint seen repeatedly as polling noise", () => {
    let t = 0;
    const a = new NetworkActivity(() => t, { repeatLimit: 3 });
    for (let i = 0; i < 3; i++) {
      const k = {};
      t = i * 100;
      a.request(k, `https://x.test/collect?i=${i}`, "fetch");
      a.finished(k);
    }
    const before = a.snapshot().lastActivityAt;
    t = 1_000;
    a.request({}, "https://x.test/collect?i=9", "fetch");
    expect(a.snapshot()).toEqual({ inflight: 0, lastActivityAt: before });
  });
});
