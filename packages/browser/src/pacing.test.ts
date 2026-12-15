/**
 * The injectable pacer {beforeAction, typeText, moveAndClick, dwell} and its wiring
 * into the driver's click/type/scroll paths behind HYPERCRAWL_HUMANIZE.
 */

import { describe, it, expect } from "vitest";
import type { DriverHandle } from "@hypercrawl/core";
import { createPacer, pacerFromEnv, type HumanPage, type Pacer } from "./pacing.js";
import { createMemoryLedger, PacingRefusedError, type PacingLimits } from "./pacing-limits.js";
import { createDriver, createActDriver, type AriaCapablePage, type HumanHandle } from "./driver.js";

const OPEN: PacingLimits = { dailyCap: 0, quietHours: null, timeZone: "UTC" };

/** A fake page that logs every primitive and keeps a focused-field text buffer. */
function fakePage(url = "https://fixture.test/") {
  const calls: string[] = [];
  let text = "";
  let words = 120;
  const page: AriaCapablePage & HumanPage & { text(): string; setWords(n: number): void; calls: string[] } = {
    calls,
    text: () => text,
    setWords: (n: number) => {
      words = n;
    },
    url: () => url,
    title: async () => "t",
    content: async () => "<html></html>",
    goto: async () => {},
    evaluate: async <T,>(): Promise<T> => {
      calls.push("evaluate");
      return { words, width: 1280, height: 800 } as T;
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
      text += t;
    },
    keyboardPress: async (k: string) => {
      calls.push(`press ${k}`);
      if (k === "Backspace") text = text.slice(0, -1);
      if (k === "Control+A") text = "";
    },
    keyDown: async (k: string) => {
      calls.push(`down ${k}`);
      if (k === "Backspace") text = text.slice(0, -1);
      else if ([...k].length === 1) text += k;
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

function recordingSleep(): { sleep: (ms: number) => Promise<void>; slept: number[] } {
  const slept: number[] = [];
  return {
    slept,
    sleep: async (ms: number) => {
      slept.push(ms);
    },
  };
}

function pacer(seed = "seed", extra: Partial<Parameters<typeof createPacer>[0]> = {}): { p: Pacer; slept: number[] } {
  const { sleep, slept } = recordingSleep();
  const p = createPacer({
    seed,
    account: "acct",
    limits: OPEN,
    ledger: createMemoryLedger(),
    sleep,
    now: () => new Date("2026-12-14T15:00:00Z"),
    ...extra,
  });
  return { p, slept };
}

describe("createPacer", () => {
  it("moveAndClick moves along a path and presses inside the box, off-centre", async () => {
    const page = fakePage();
    const { p, slept } = pacer();
    const box = { x: 300, y: 300, width: 100, height: 30 };
    const pt = await p.moveAndClick(page, box);
    const moves = page.calls.filter((c) => c.startsWith("mouseMove"));
    expect(moves.length).toBeGreaterThan(5);
    expect(page.calls.slice(-2)).toEqual(["mouseDown", "mouseUp"]);
    expect(pt.x).toBeGreaterThan(300);
    expect(pt.x).toBeLessThan(400);
    expect(pt.y).toBeGreaterThan(300);
    expect(pt.y).toBeLessThan(330);
    expect(slept.reduce((a, b) => a + b, 0)).toBeGreaterThan(150);
    expect(p.cursor).toEqual(pt);
  });

  it("moveAndClick falls back to mouseClick when the page has no mouseDown/Up", async () => {
    const page = fakePage();
    (page as { mouseDown?: unknown }).mouseDown = undefined;
    (page as { mouseUp?: unknown }).mouseUp = undefined;
    const { p } = pacer();
    await p.moveAndClick(page, { x: 10, y: 10, width: 50, height: 20 });
    expect(page.calls[page.calls.length - 1]).toMatch(/^mouseClick /);
  });

  it("typeText produces the exact text with corrections and varied cadence", async () => {
    const page = fakePage();
    const { p, slept } = pacer("typing", { typoRate: 0.3 });
    const text = "hello there, general kenobi";
    await p.typeText(page, text);
    expect(page.text()).toBe(text);
    expect(page.calls.some((c) => c === "down Backspace")).toBe(true);
    expect(new Set(slept.map((s) => Math.round(s))).size).toBeGreaterThan(10);
  });

  it("typeText uses keyboardType for characters keyDown can't express", async () => {
    const page = fakePage();
    const { p } = pacer("uni", { typoRate: 0 });
    await p.typeText(page, "aé😀b");
    expect(page.text()).toBe("aé😀b");
  });

  it("beforeAction sleeps a think time, and dwells once per page in proportion to text", async () => {
    const page = fakePage();
    const { p, slept } = pacer("before");
    const d1 = await p.beforeAction("click", page);
    expect(d1.ok).toBe(true);
    const first = slept.reduce((a, b) => a + b, 0);
    slept.length = 0;
    await p.beforeAction("click", page);
    const second = slept.reduce((a, b) => a + b, 0);
    // The first action on a page also dwells, so it waits longer.
    expect(page.calls.filter((c) => c === "evaluate")).toHaveLength(1);
    expect(first).toBeGreaterThan(second);
    // More visible text -> longer dwell.
    const a = fakePage("https://fixture.test/a");
    a.setWords(10);
    const b = fakePage("https://fixture.test/b");
    b.setWords(600);
    const small: number[] = [];
    const big: number[] = [];
    for (let i = 0; i < 30; i++) {
      small.push(await pacer(`d${i}`).p.dwell(a));
      big.push(await pacer(`d${i}`).p.dwell(b));
    }
    expect(big.reduce((x, y) => x + y)).toBeGreaterThan(small.reduce((x, y) => x + y) * 2);
  });

  it("beforeAction returns a typed refusal in quiet hours and does not sleep", async () => {
    const page = fakePage();
    const { p, slept } = pacer("quiet", {
      limits: { dailyCap: 0, quietHours: { startMin: 0, endMin: 24 * 60 - 1 }, timeZone: "UTC" },
    });
    const d = await p.beforeAction("click", page);
    expect(d.ok).toBe(false);
    if (!d.ok) {
      expect(d.refusal.reason).toBe("quiet_hours");
      expect(d.refusal.nextAllowedAt).toMatch(/Z$/);
    }
    expect(slept).toEqual([]);
  });

  it("scroll splits the distance into wheel ticks that sum to it exactly", async () => {
    const page = fakePage();
    const { p } = pacer("scroll");
    await p.scroll(page, 700);
    const ticks = page.calls.filter((c) => c.startsWith("wheel ")).map((c) => Number(c.slice(6)));
    expect(ticks.length).toBeGreaterThan(2);
    expect(ticks.reduce((a, b) => a + b, 0)).toBe(700);
    const up = fakePage();
    await pacer("scroll-up").p.scroll(up, -300);
    expect(up.calls.filter((c) => c.startsWith("wheel ")).map((c) => Number(c.slice(6))).reduce((a, b) => a + b, 0)).toBe(-300);
  });

  it("is reproducible for a seed", async () => {
    const run = async (seed: string): Promise<{ calls: string[]; slept: number[] }> => {
      const page = fakePage();
      const { p, slept } = pacer(seed, { typoRate: 0.1 });
      await p.beforeAction("click", page);
      await p.moveAndClick(page, { x: 100, y: 100, width: 80, height: 20 });
      await p.typeText(page, "reproducible text");
      return { calls: page.calls, slept };
    };
    expect(await run("same")).toEqual(await run("same"));
    expect(await run("same")).not.toEqual(await run("other"));
  });
});

describe("pacerFromEnv", () => {
  it("applies daily caps and quiet hours only to an account's pacer, not to a generic agent session", async () => {
    const env = { HYPERCRAWL_ACTION_DAILY_CAP: "1", HYPERCRAWL_QUIET_HOURS: "off" };
    const sleep = async () => {};
    const page = fakePage();
    const generic = pacerFromEnv({ session: "s", env, sleep, ledger: createMemoryLedger() })!;
    expect((await generic.beforeAction("click", page)).ok).toBe(true);
    expect((await generic.beforeAction("click", page)).ok).toBe(true);
    const account = pacerFromEnv({ account: "acct-1", session: "s", env, sleep, ledger: createMemoryLedger() })!;
    expect((await account.beforeAction("click", page)).ok).toBe(true);
    expect((await account.beforeAction("click", page)).ok).toBe(false);
  });
  it("is on by default and off with HYPERCRAWL_HUMANIZE=0", () => {
    expect(pacerFromEnv({ account: "a", session: "s", env: {} })).toBeDefined();
    expect(pacerFromEnv({ account: "a", session: "s", env: { HYPERCRAWL_HUMANIZE: "0" } })).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Driver wiring
// ---------------------------------------------------------------------------

function handleWithBox(page: ReturnType<typeof fakePage>, box: { x: number; y: number; width: number; height: number } | null): HumanHandle {
  return {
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
    boundingBox: async () => box,
    scrollIntoView: async () => {
      page.calls.push("handle.scrollIntoView");
    },
    focus: async () => {
      page.calls.push("handle.focus");
    },
  };
}

describe("driver wiring", () => {
  it("with a pacer, click moves the mouse to the element box instead of a teleport click", async () => {
    const page = fakePage();
    page.resolve = async () => handleWithBox(page, { x: 200, y: 100, width: 60, height: 24 });
    const { p } = pacer("drv");
    const driver = createDriver(page, { pacer: p });
    const r = await driver.click({ selector: "#go" });
    expect(r.text).toBe("clicked");
    expect(page.calls).not.toContain("handle.click");
    expect(page.calls.filter((c) => c.startsWith("mouseMove")).length).toBeGreaterThan(3);
    expect(page.calls).toContain("mouseDown");
  });

  it("with a pacer, a handle without a box still clicks through the handle", async () => {
    const page = fakePage();
    page.resolve = async () => handleWithBox(page, null);
    const driver = createDriver(page, { pacer: pacer("nobox").p });
    await driver.click({ selector: "#go" });
    expect(page.calls).toContain("handle.click");
  });

  it("with a pacer, type clicks the field, clears it, and types the exact text", async () => {
    const page = fakePage();
    page.resolve = async () => handleWithBox(page, { x: 10, y: 10, width: 200, height: 30 });
    const driver = createDriver(page, { pacer: pacer("drv-type", { typoRate: 0.2 }).p });
    await driver.type({ selector: "#q", text: "exact text 42", submit: true });
    expect(page.calls).toContain("handle.fill ");
    expect(page.text()).toBe("exact text 42");
    expect(page.calls[page.calls.length - 1]).toBe("handle.enter");
  });

  it("with a pacer, scroll keeps the requested distance", async () => {
    const page = fakePage();
    const driver = createDriver(page, { pacer: pacer("drv-scroll").p });
    const r = await driver.scroll({ direction: "down", amount: 500 });
    expect(r.text).toBe("scrolled down 500px");
    const ticks = page.calls.filter((c) => c.startsWith("wheel ")).map((c) => Number(c.slice(6)));
    expect(ticks.reduce((a, b) => a + b, 0)).toBe(500);
    expect(ticks.length).toBeGreaterThan(1);
  });

  it("a refused action throws PacingRefusedError before touching the page", async () => {
    const page = fakePage();
    page.resolve = async () => handleWithBox(page, { x: 10, y: 10, width: 20, height: 20 });
    const { p } = pacer("cap", { limits: { dailyCap: 1, quietHours: null, timeZone: "UTC" } });
    const driver = createDriver(page, { pacer: p });
    await driver.click({ selector: "#a" });
    page.calls.length = 0;
    const err = await driver.click({ selector: "#a" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PacingRefusedError);
    expect((err as PacingRefusedError).refusal.reason).toBe("daily_cap");
    expect(page.calls.filter((c) => c !== "evaluate")).toEqual([]);
  });

  it("HYPERCRAWL_HUMANIZE=0 restores today's behaviour exactly", async () => {
    const run = async (make: (pg: AriaCapablePage) => ReturnType<typeof createDriver>): Promise<string[]> => {
      const page = fakePage();
      page.resolve = async (params: { selector?: string }) =>
        params.selector ? (handleWithBox(page, { x: 1, y: 1, width: 5, height: 5 }) as DriverHandle) : null;
      const driver = make(page);
      await driver.click({ selector: "#a" });
      await driver.click({ x: 40, y: 50 });
      await driver.type({ selector: "#b", text: "hi", submit: true });
      await driver.type({ x: 5, y: 6, text: "yo" });
      await driver.scroll({ direction: "down" });
      await driver.key({ key: "Enter" });
      return page.calls;
    };
    const today = await run((pg) => createDriver(pg));
    const off = await run((pg) =>
      createActDriver(pg, { account: "a", session: "s", env: { HYPERCRAWL_HUMANIZE: "0" } }),
    );
    expect(off).toEqual(today);
    expect(today).toContain("handle.click");
    expect(today).toContain("mouseClick 40,50");
    expect(today).toContain("wheel 600");
  });

  it("createActDriver humanizes by default", async () => {
    const page = fakePage();
    const { sleep } = recordingSleep();
    const driver = createActDriver(page, {
      account: "a",
      session: "s",
      env: { HYPERCRAWL_QUIET_HOURS: "off" },
      sleep,
    });
    await driver.click({ x: 40, y: 50 });
    expect(page.calls.filter((c) => c.startsWith("mouseMove")).length).toBeGreaterThan(1);
  });
});
