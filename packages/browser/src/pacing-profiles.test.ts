/**
 * Humanize profiles (off / light / full): parsing and back-compat, the light profile's
 * latency bounds, the per-host and per-action overrides, and off == unpaced.
 */

import { describe, it, expect } from "vitest";
import { loadEnvConfig } from "@hypercrawl/shared";
import type { DriverHandle } from "@hypercrawl/core";
import { createPacer, pacerFromEnv, parseHumanize, type HumanPage, type HumanProfile, type Pacer } from "./pacing.js";
import { createHumanRng } from "./human.js";
import { createMemoryLedger } from "./pacing-limits.js";
import { createDriver, createActDriver, type AriaCapablePage, type HumanHandle } from "./driver.js";

/** A fake page that logs every primitive. */
function fakePage(url = "https://fixture.test/") {
  const calls: string[] = [];
  let currentUrl = url;
  const page: AriaCapablePage & HumanPage & { calls: string[]; setUrl(u: string): void } = {
    calls,
    setUrl: (u: string) => {
      currentUrl = u;
    },
    url: () => currentUrl,
    title: async () => "t",
    content: async () => "<html></html>",
    goto: async () => {},
    evaluate: async <T,>(): Promise<T> => {
      calls.push("evaluate");
      return { words: 300, width: 1280, height: 800 } as T;
    },
    resolve: async () => null,
    mouseClick: async (x: number, y: number) => {
      calls.push(`mouseClick ${Math.round(x)},${Math.round(y)}`);
    },
    mouseMove: async (x: number, y: number) => {
      calls.push(`mouseMove ${Math.round(x)},${Math.round(y)}`);
    },
    mouseDown: async () => {
      calls.push("mouseDown");
    },
    mouseUp: async () => {
      calls.push("mouseUp");
    },
    mouseDoubleClick: async () => {},
    mouseDrag: async () => {},
    mouseWheel: async (_dx: number, dy: number) => {
      calls.push(`wheel ${dy}`);
    },
    keyboardType: async (t: string) => {
      calls.push(`type ${t}`);
    },
    keyboardPress: async (k: string) => {
      calls.push(`press ${k}`);
    },
    keyDown: async (k: string) => {
      calls.push(`down ${k}`);
    },
    keyUp: async (k: string) => {
      calls.push(`up ${k}`);
    },
    newTab: async () => page,
    bringToFront: async () => {},
    isClosed: () => false,
    screenshotPng: async () => Buffer.from(""),
  } as never;
  return page;
}

describe("HYPERCRAWL_HUMANIZE profile parsing", () => {
  it("defaults to auto (per-action choice; see pacing-auto.test.ts)", () => {
    expect(loadEnvConfig({}).values.HYPERCRAWL_HUMANIZE).toBe("auto");
    expect(parseHumanize(undefined)).toBe("auto");
  });

  it("keeps 0 = off and 1 = the default profile (back-compat), and accepts the old flag words", () => {
    for (const raw of ["0", "off", "false", "no", "OFF"]) {
      expect(loadEnvConfig({ HYPERCRAWL_HUMANIZE: raw }).values.HYPERCRAWL_HUMANIZE).toBe("off");
      expect(parseHumanize(raw)).toBe("off");
    }
    for (const raw of ["1", "true", "yes", "on"]) {
      expect(loadEnvConfig({ HYPERCRAWL_HUMANIZE: raw }).values.HYPERCRAWL_HUMANIZE).toBe("light");
    }
  });

  it("accepts light and full by name, case-insensitively", () => {
    expect(loadEnvConfig({ HYPERCRAWL_HUMANIZE: "light" }).values.HYPERCRAWL_HUMANIZE).toBe("light");
    expect(loadEnvConfig({ HYPERCRAWL_HUMANIZE: "full" }).values.HYPERCRAWL_HUMANIZE).toBe("full");
    expect(loadEnvConfig({ HYPERCRAWL_HUMANIZE: " Full " }).values.HYPERCRAWL_HUMANIZE).toBe("full");
  });

  it("an unknown value is an error and falls back to the default", () => {
    const cfg = loadEnvConfig({ HYPERCRAWL_HUMANIZE: "medium" });
    expect(cfg.values.HYPERCRAWL_HUMANIZE).toBe("auto");
    expect(cfg.issues.some((i) => i.name === "HYPERCRAWL_HUMANIZE" && i.level === "error")).toBe(true);
    expect(() => parseHumanize("medium")).toThrow(/off \| light \| full/);
  });

  it("HYPERCRAWL_HUMANIZE_FULL_HOSTS defaults to empty and parses a comma list", () => {
    expect(loadEnvConfig({}).values.HYPERCRAWL_HUMANIZE_FULL_HOSTS).toEqual([]);
    expect(
      loadEnvConfig({ HYPERCRAWL_HUMANIZE_FULL_HOSTS: "linkedin.com, x.com ,," }).values.HYPERCRAWL_HUMANIZE_FULL_HOSTS,
    ).toEqual(["linkedin.com", "x.com"]);
  });

  it("pacerFromEnv builds the requested base profile, or none for off", () => {
    expect(pacerFromEnv({ account: "a", session: "s", env: {} })?.profile).toBe("light");
    expect(pacerFromEnv({ account: "a", session: "s", env: { HYPERCRAWL_HUMANIZE: "1" } })?.profile).toBe("light");
    expect(pacerFromEnv({ account: "a", session: "s", env: { HYPERCRAWL_HUMANIZE: "full" } })?.profile).toBe("full");
    expect(pacerFromEnv({ account: "a", session: "s", env: { HYPERCRAWL_HUMANIZE: "off" } })).toBeUndefined();
    expect(pacerFromEnv({ account: "a", session: "s", env: { HYPERCRAWL_HUMANIZE: "0" } })).toBeUndefined();
  });
});

describe("off == unpaced", () => {
  const script = async (make: (pg: AriaCapablePage) => ReturnType<typeof createDriver>): Promise<string[]> => {
    const page = fakePage();
    const handle = (): HumanHandle => ({
      click: async () => {
        page.calls.push("handle.click");
      },
      fill: async (t: string) => {
        page.calls.push(`handle.fill ${t}`);
      },
      type: async (t: string) => {
        page.calls.push(`handle.type ${t}`);
      },
      pressEnter: async () => {
        page.calls.push("handle.enter");
      },
      setInputFiles: async () => {},
      boundingBox: async () => ({ x: 1, y: 1, width: 50, height: 20 }),
      scrollIntoView: async () => {
        page.calls.push("handle.scrollIntoView");
      },
    });
    page.resolve = async (params: { selector?: string }) => (params.selector ? (handle() as DriverHandle) : null);
    const driver = make(page);
    await driver.click({ selector: "#a" });
    await driver.click({ x: 40, y: 50 });
    await driver.type({ selector: "#b", text: "hi", submit: true });
    await driver.type({ x: 5, y: 6, text: "yo", clear: false });
    await driver.scroll({ direction: "down" });
    await driver.scroll({ direction: "up", amount: 120 });
    await driver.key({ key: "Tab" });
    return page.calls;
  };

  it("HYPERCRAWL_HUMANIZE=off gives exactly the unpaced call sequence", async () => {
    const today = await script((pg) => createDriver(pg));
    for (const raw of ["off", "0", "false"]) {
      const off = await script((pg) =>
        createActDriver(pg, { account: "a", session: "s", env: { HYPERCRAWL_HUMANIZE: raw } }),
      );
      expect(off).toEqual(today);
    }
    expect(today).toContain("handle.click");
    expect(today.some((c) => c.startsWith("mouseMove"))).toBe(false);
  });

  it("off stays unpaced even when full hosts are listed", async () => {
    const today = await script((pg) => createDriver(pg));
    const off = await script((pg) =>
      createActDriver(pg, {
        account: "a",
        session: "s",
        env: { HYPERCRAWL_HUMANIZE: "off", HYPERCRAWL_HUMANIZE_FULL_HOSTS: "fixture.test" },
      }),
    );
    expect(off).toEqual(today);
  });
});

// ---------------------------------------------------------------------------
// Light profile latency and tells, seeded.
// ---------------------------------------------------------------------------

const pct = (xs: number[], p: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))]!;
};
const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);

function sleeper(): { sleep: (ms: number) => Promise<void>; slept: number[] } {
  const slept: number[] = [];
  return { slept, sleep: async (ms: number) => void slept.push(Math.max(0, ms)) };
}

function makePacer(seed: string, profile: HumanProfile | undefined, sleep: (ms: number) => Promise<void>, extra = {}): Pacer {
  return createPacer({
    seed,
    ...(profile ? { profile } : {}),
    account: "acct",
    limits: { dailyCap: 0, quietHours: null, timeZone: "UTC" },
    ledger: createMemoryLedger(),
    sleep,
    ...extra,
  });
}

/** Seeded click targets: buttons of varied size anywhere in a 1280x800 viewport. */
function boxes(seed: string, n: number): Array<{ x: number; y: number; width: number; height: number }> {
  const rng = createHumanRng(seed);
  return Array.from({ length: n }, () => {
    const width = rng.uniform(40, 220);
    const height = rng.uniform(18, 48);
    return { x: rng.uniform(0, 1280 - width), y: rng.uniform(0, 800 - height), width, height };
  });
}

/** Added ms per click (gate + dwell + think + move + settle + press), n clicks on one page. */
async function clickLatencies(profile: HumanProfile | undefined, seed: string, n = 120): Promise<number[]> {
  const page = fakePage();
  const { sleep, slept } = sleeper();
  const p = makePacer(seed, profile, sleep);
  const out: number[] = [];
  for (const box of boxes(`${seed}:boxes`, n)) {
    const before = slept.length;
    const d = await p.beforeAction("click", page);
    expect(d.ok).toBe(true);
    await p.moveAndClick(page, box);
    out.push(sum(slept.slice(before)));
  }
  return out;
}

describe("light profile", () => {
  it("adds a median <= 300 ms per click (p95 <= 600 ms) over seeds", async () => {
    const all: number[] = [];
    for (const seed of ["a", "b", "c", "d", "e"]) all.push(...(await clickLatencies("light", seed)));
    expect(pct(all, 0.5)).toBeLessThanOrEqual(300);
    expect(pct(all, 0.95)).toBeLessThanOrEqual(600);
    // Not zero either: no action fires with no think at all.
    expect(Math.min(...all)).toBeGreaterThan(60);
  });

  it("full keeps today's think and dwell (median click well over 1 s)", async () => {
    const full = await clickLatencies("full", "a");
    expect(pct(full, 0.5)).toBeGreaterThan(1000);
    // createPacer without a profile is the original behaviour.
    expect(await clickLatencies(undefined, "a")).toEqual(full);
  });

  it("still moves along a curved path to a random point in the box, never a teleport", async () => {
    const page = fakePage();
    const { sleep } = sleeper();
    const p = makePacer("tells", "light", sleep);
    let centre = 0;
    const targets = boxes("tells:boxes", 100);
    for (const box of targets) {
      page.calls.length = 0;
      const pt = await p.moveAndClick(page, box);
      const moves = page.calls.filter((c) => c.startsWith("mouseMove"));
      expect(moves.length).toBeGreaterThanOrEqual(3);
      expect(pt.x).toBeGreaterThanOrEqual(box.x);
      expect(pt.x).toBeLessThanOrEqual(box.x + box.width);
      if (Math.abs(pt.x - (box.x + box.width / 2)) <= 1 && Math.abs(pt.y - (box.y + box.height / 2)) <= 1) centre++;
    }
    expect(centre / targets.length).toBeLessThan(0.1);
  });

  it("types fast with varied, non-identical intervals and no typos", async () => {
    const page = fakePage();
    const { sleep, slept } = sleeper();
    const p = makePacer("typing", "light", sleep, { typoRate: 0.2 });
    const text = "the quick brown fox jumps over the lazy dog 1234";
    await p.typeText(page, text);
    expect(page.calls.some((c) => c.includes("Backspace"))).toBe(false);
    expect(page.calls.filter((c) => c.startsWith("down ")).length).toBe([...text].length);
    // Each character costs one gap sleep and one hold sleep: down-to-down = gap + hold.
    const perChar: number[] = [];
    for (let i = 0; i + 1 < slept.length; i += 2) perChar.push(slept[i]! + slept[i + 1]!);
    const m = sum(perChar) / perChar.length;
    const sd = Math.sqrt(sum(perChar.map((x) => (x - m) ** 2)) / perChar.length);
    expect(pct(perChar, 0.5)).toBeLessThanOrEqual(110); // ~110+ wpm, a fast typist
    expect(pct(perChar, 0.5)).toBeGreaterThanOrEqual(45);
    expect(sd / m).toBeGreaterThan(0.2);
    let identical = 0;
    for (let i = 1; i < perChar.length; i++) if (Math.abs(perChar[i]! - perChar[i - 1]!) < 1) identical++;
    expect(identical).toBe(0);
  });

  it("is reproducible from the seed", async () => {
    expect(await clickLatencies("light", "same", 20)).toEqual(await clickLatencies("light", "same", 20));
  });
});

// ---------------------------------------------------------------------------
// Per-host and per-action overrides.
// ---------------------------------------------------------------------------

/** Median think+dwell ms over n clicks' beforeAction on `url`. */
async function thinkMedian(p: Pacer, sleptRef: number[], url: string, n = 40, profile?: HumanProfile): Promise<number> {
  const page = fakePage(url);
  const xs: number[] = [];
  for (let i = 0; i < n; i++) {
    const before = sleptRef.length;
    const d = await p.beforeAction("click", page, profile ? { profile } : undefined);
    expect(d.ok).toBe(true);
    xs.push(sum(sleptRef.slice(before)));
  }
  return pct(xs, 0.5);
}

const OPEN_ENV = { HYPERCRAWL_QUIET_HOURS: "off", HYPERCRAWL_ACTION_DAILY_CAP: "0" };

describe("per-host override (HYPERCRAWL_HUMANIZE_FULL_HOSTS)", () => {
  it("hosts matching a listed suffix get full; others keep the base profile", async () => {
    const { sleep, slept } = sleeper();
    const p = pacerFromEnv({
      account: "a",
      session: "s",
      env: { ...OPEN_ENV, HYPERCRAWL_HUMANIZE_FULL_HOSTS: "linkedin.com, .X.com" },
      sleep,
    })!;
    expect(p.profile).toBe("light");
    // Full think time has a 250 ms floor and an 800 ms median; light's median is ~70 ms.
    expect(await thinkMedian(p, slept, "https://www.linkedin.com/feed/")).toBeGreaterThan(500);
    expect(await thinkMedian(p, slept, "https://linkedin.com/in/someone")).toBeGreaterThan(500);
    expect(await thinkMedian(p, slept, "https://x.com/home")).toBeGreaterThan(500);
    expect(await thinkMedian(p, slept, "https://example.test/")).toBeLessThan(150);
    // A suffix match is on a label boundary: notlinkedin.com is not linkedin.com.
    expect(await thinkMedian(p, slept, "https://notlinkedin.com/")).toBeLessThan(150);
    expect(await thinkMedian(p, slept, "https://linkedin.com.evil.test/")).toBeLessThan(150);
  });

  it("an unparseable page URL keeps the base profile", async () => {
    const { sleep, slept } = sleeper();
    const p = pacerFromEnv({ account: "a", session: "s", env: { ...OPEN_ENV, HYPERCRAWL_HUMANIZE_FULL_HOSTS: "linkedin.com" }, sleep })!;
    expect(await thinkMedian(p, slept, "about:blank")).toBeLessThan(150);
  });

  it("with HYPERCRAWL_HUMANIZE=full every host is full", async () => {
    const { sleep, slept } = sleeper();
    const p = pacerFromEnv({ account: "a", session: "s", env: { ...OPEN_ENV, HYPERCRAWL_HUMANIZE: "full" }, sleep })!;
    expect(await thinkMedian(p, slept, "https://example.test/")).toBeGreaterThan(500);
  });
});

describe("per-action profile option", () => {
  it("a caller can ask for full or light on one action, overriding base and host", async () => {
    const { sleep, slept } = sleeper();
    const p = pacerFromEnv({ account: "a", session: "s", env: { ...OPEN_ENV, HYPERCRAWL_HUMANIZE_FULL_HOSTS: "linkedin.com" }, sleep })!;
    expect(await thinkMedian(p, slept, "https://example.test/", 40, "full")).toBeGreaterThan(500);
    expect(await thinkMedian(p, slept, "https://www.linkedin.com/", 40, "light")).toBeLessThan(150);
  });

  it("moveAndClick, typeText and scroll take the option too", async () => {
    const page = fakePage("https://example.test/");
    const { sleep, slept } = sleeper();
    const p = makePacer("per-action", "light", sleep);
    const box = { x: 900, y: 600, width: 60, height: 20 };
    let before = slept.length;
    await p.typeText(page, "abcdefghijklmnop", { profile: "full" });
    const fullTyping = sum(slept.slice(before));
    before = slept.length;
    await p.typeText(page, "abcdefghijklmnop");
    const lightTyping = sum(slept.slice(before));
    expect(fullTyping).toBeGreaterThan(lightTyping * 1.5);
    await p.moveAndClick(page, box, { profile: "full" });
    await p.scroll(page, 300, { profile: "full" });
  });

  it("withProfile gives a view that shares the stream, cursor and ledger", async () => {
    const page = fakePage("https://example.test/");
    const { sleep, slept } = sleeper();
    const p = makePacer("view", "light", sleep);
    const full = p.withProfile("full");
    expect(full.profile).toBe("full");
    await full.moveAndClick(page, { x: 500, y: 300, width: 40, height: 20 });
    expect(p.cursor).toEqual(full.cursor);
    expect(await thinkMedian(full, slept, "https://example.test/")).toBeGreaterThan(500);
    // A full-profile pacer can likewise drop to light for one action.
    expect(await thinkMedian(full, slept, "https://example.test/", 40, "light")).toBeLessThan(150);
  });

  it("createActDriver accepts a profile for the whole driver", async () => {
    const page = fakePage("https://example.test/");
    const { sleep, slept } = sleeper();
    const driver = createActDriver(page, { account: "a", session: "s", env: OPEN_ENV, sleep, profile: "full" });
    await driver.click({ x: 40, y: 50 });
    // Full: dwell (base >= 120 ms) + think (>= 250 ms) at least.
    expect(sum(slept)).toBeGreaterThan(370);
  });
});

describe("light profile path shape", () => {
  it("light paths bow like full ones: few near-straight (>= 0.99 chord/length) paths", async () => {
    const straightRate = async (profile: HumanProfile): Promise<number> => {
      const page = fakePage();
      const { sleep } = sleeper();
      const p = makePacer(`bow-${profile}`, profile, sleep);
      let straight = 0;
      const targets = boxes("bow:boxes", 200);
      for (const box of targets) {
        const from = p.cursor;
        page.calls.length = 0;
        await p.moveAndClick(page, box);
        const pts = [from, ...page.calls.filter((c) => c.startsWith("mouseMove")).map((c) => {
          const [x, y] = c.slice(10).split(",").map(Number);
          return { x: x!, y: y! };
        })];
        let len = 0;
        for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i]!.x - pts[i - 1]!.x, pts[i]!.y - pts[i - 1]!.y);
        const chord = Math.hypot(pts[pts.length - 1]!.x - pts[0]!.x, pts[pts.length - 1]!.y - pts[0]!.y);
        if (len > 0 && chord / len >= 0.99) straight++;
      }
      return straight / targets.length;
    };
    expect(await straightRate("light")).toBeLessThan(0.35);
  });
});
