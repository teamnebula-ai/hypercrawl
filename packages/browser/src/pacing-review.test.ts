/**
 * Review follow-ups for the paced driver (P7.4), on a fake page:
 *  - a newline or tab in paced text is inserted as text, never typed as an Enter/Tab key;
 *  - a paced click aims only at a point the element itself receives, else fails loudly;
 *  - an append (clear:false) puts the caret at the end before typing;
 *  - key presses, selects and uploads count toward the daily cap; navigate, evaluate,
 *    download and new tabs are refused in quiet hours; an unresolvable target uses no slot.
 */

import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPacer, type Pacer } from "./pacing.js";
import { createMemoryLedger, checkActionWindow, PacingRefusedError, type PacingLimits } from "./pacing-limits.js";
import { createDriver, type AriaCapablePage, type HumanHandle } from "./driver.js";

type Box = { x: number; y: number; width: number; height: number };

function fakePage() {
  const calls: string[] = [];
  let text = "";
  const page = {
    calls,
    text: () => text,
    url: () => "https://fixture.test/",
    title: async () => "t",
    content: async () => "<html></html>",
    goto: async (u: string) => {
      calls.push(`goto ${u}`);
    },
    focusMultiLine: true,
    evaluate: async <T,>(expr: string): Promise<T> => {
      if (expr.includes("activeElement")) return page.focusMultiLine as T;
      calls.push(expr.includes("innerText") ? "evaluate" : "evaluate-script");
      return { words: 10, width: 1280, height: 800 } as T;
    },
    resolve: async (): Promise<HumanHandle | null> => null,
    mouseClick: async (x: number, y: number) => {
      calls.push(`mouseClick ${Math.round(x)},${Math.round(y)}`);
    },
    mouseMove: async () => {
      calls.push("mouseMove");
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
      calls.push(`type ${JSON.stringify(t)}`);
      text += t;
    },
    keyboardPress: async (k: string) => {
      calls.push(`press ${k}`);
      if (k === "Backspace") text = text.slice(0, -1);
    },
    keyDown: async (k: string) => {
      calls.push(`down ${JSON.stringify(k)}`);
      if (k === "Backspace") text = text.slice(0, -1);
      else if ([...k].length === 1) text += k;
    },
    keyUp: async (k: string) => {
      calls.push(`up ${JSON.stringify(k)}`);
    },
    insertText: async (t: string) => {
      calls.push(`insert ${JSON.stringify(t)}`);
      text += t;
    },
    newTab: async () => page,
    bringToFront: async () => {},
    isClosed: () => false,
    screenshotPng: async () => Buffer.from(""),
  };
  return page as typeof page & AriaCapablePage;
}

const noSleep = async (): Promise<void> => {};
const OPEN: PacingLimits = { dailyCap: 0, quietHours: null, timeZone: "UTC" };
const ALWAYS_QUIET: PacingLimits = { dailyCap: 0, quietHours: { startMin: 0, endMin: 24 * 60 - 1 }, timeZone: "UTC" };

function pacer(limits: PacingLimits = OPEN, typoRate = 0): Pacer {
  return createPacer({
    seed: "review",
    account: "acct",
    limits,
    ledger: createMemoryLedger(),
    typoRate,
    sleep: noSleep,
    now: () => new Date("2026-12-14T15:00:00Z"),
  });
}

function handle(page: ReturnType<typeof fakePage>, box: Box | null, extra: Partial<HumanHandle> = {}): HumanHandle {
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
    setInputFiles: async () => {
      page.calls.push("handle.setInputFiles");
    },
    boundingBox: async () => box,
    scrollIntoView: async () => {},
    focus: async () => {
      page.calls.push("handle.focus");
    },
    ...extra,
  };
}

describe("paced typing of control characters", () => {
  it("inserts a newline and a tab as text, never as an Enter or Tab key", async () => {
    const page = fakePage();
    await pacer(OPEN, 0.3).typeText(page, "line one\nline\ttwo\r\nend");
    expect(page.text()).toBe("line one\nline\ttwo\nend");
    const keyish = page.calls.filter((c) => /^(down|up|type|press) /.test(c));
    expect(keyish.some((c) => /\\n|\\r|\\t|Enter|Tab/.test(c))).toBe(false);
    expect(page.calls).toContain('insert "\\n"');
    expect(page.calls).toContain('insert "\\t"');
  });

  it("turns a line break into a space in a single-line field, so it cannot submit", async () => {
    const page = fakePage();
    page.focusMultiLine = false;
    await pacer().typeText(page, "line one\r\nline two\nend");
    expect(page.text()).toBe("line one line two end");
    expect(page.calls.some((c) => /\\n|\\r|Enter/.test(c))).toBe(false);
  });

  it("refuses to type a control character on a page without insertText", async () => {
    const page = fakePage();
    (page as { insertText?: unknown }).insertText = undefined;
    const err = await pacer().typeText(page, "a\nb").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(page.calls.some((c) => /\\n|Enter/.test(c))).toBe(false);
  });
});

describe("paced click hit check", () => {
  it("moveAndClick does not press when the point check fails, and says why", async () => {
    const page = fakePage();
    const err = await pacer()
      .moveAndClick(page, { x: 10, y: 10, width: 100, height: 30 }, { check: async () => "covered by div#overlay" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/covered by div#overlay/);
    expect(page.calls).not.toContain("mouseDown");
    expect(page.calls.some((c) => c.startsWith("mouseClick"))).toBe(false);
  });

  it("moveAndClick re-checks after the move and does not press if the target got covered", async () => {
    const page = fakePage();
    let n = 0;
    const err = await pacer()
      .moveAndClick(page, { x: 10, y: 10, width: 100, height: 30 }, {
        check: async () => (n++ === 0 ? null : "covered by div#late"),
      })
      .catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/div#late/);
    expect(page.calls).toContain("mouseMove");
    expect(page.calls).not.toContain("mouseDown");
  });

  it("moveAndClick passes the box fraction of the chosen point to the check", async () => {
    const page = fakePage();
    const seen: Array<[number, number]> = [];
    const box = { x: 100, y: 200, width: 80, height: 20 };
    const pt = await pacer().moveAndClick(page, box, {
      check: async (fx, fy) => {
        seen.push([fx, fy]);
        return null;
      },
    });
    expect(seen.length).toBeGreaterThanOrEqual(2);
    const [fx, fy] = seen[seen.length - 1]!;
    expect(fx).toBeCloseTo((pt.x - box.x) / box.width, 6);
    expect(fy).toBeCloseTo((pt.y - box.y) / box.height, 6);
    expect(page.calls).toContain("mouseDown");
  });

  it("a paced driver click on a covered element throws and presses nothing", async () => {
    const page = fakePage();
    page.resolve = async () =>
      handle(page, { x: 10, y: 10, width: 100, height: 30 }, { actionable: async () => "covered by div#overlay" });
    const driver = createDriver(page, { pacer: pacer() });
    const err = await driver.click({ selector: "#go" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/click.*covered by div#overlay/);
    expect(page.calls).not.toContain("mouseDown");
    expect(page.calls).not.toContain("handle.click");
  });

  it("a paced driver type into a covered field throws and types nothing", async () => {
    const page = fakePage();
    page.resolve = async () =>
      handle(page, { x: 10, y: 10, width: 100, height: 30 }, { actionable: async () => "covered by div#modal" });
    const driver = createDriver(page, { pacer: pacer() });
    const err = await driver.type({ selector: "#q", text: "hi" }).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/type.*covered by div#modal/);
    expect(page.text()).toBe("");
    expect(page.calls.some((c) => c.startsWith("handle.fill"))).toBe(false);
  });
});

describe("paced append", () => {
  it("clear:false moves the caret to the end before typing", async () => {
    const page = fakePage();
    page.resolve = async () =>
      handle(page, { x: 10, y: 10, width: 300, height: 30 }, {
        caretToEnd: async () => {
          page.calls.push("handle.caretToEnd");
          return true;
        },
      });
    const driver = createDriver(page, { pacer: pacer() });
    await driver.type({ selector: "#q", text: "ZZ", clear: false });
    const caret = page.calls.indexOf("handle.caretToEnd");
    const firstKey = page.calls.findIndex((c) => c.startsWith("down "));
    expect(caret).toBeGreaterThan(page.calls.lastIndexOf("mouseUp"));
    expect(caret).toBeLessThan(firstKey);
    expect(page.calls.some((c) => c.startsWith("handle.fill"))).toBe(false);
  });

  it("presses End when the element cannot place the caret itself", async () => {
    const page = fakePage();
    page.resolve = async () =>
      handle(page, { x: 10, y: 10, width: 300, height: 30 }, { caretToEnd: async () => false });
    const driver = createDriver(page, { pacer: pacer() });
    await driver.type({ selector: "#q", text: "ZZ", clear: false });
    const end = page.calls.indexOf("press End");
    expect(end).toBeGreaterThan(-1);
    expect(end).toBeLessThan(page.calls.findIndex((c) => c.startsWith("down ")));
  });
});

describe("caps and quiet hours cover every acting method", () => {
  it("key presses, selects and uploads count toward the daily cap", () => {
    const limits: PacingLimits = { dailyCap: 3, quietHours: null, timeZone: "UTC" };
    const ledger = createMemoryLedger();
    const now = new Date("2026-12-14T15:00:00Z");
    for (const kind of ["key", "select", "upload"] as const) {
      expect(checkActionWindow({ account: "a", kind, now, limits, ledger }).ok).toBe(true);
    }
    expect(ledger.count("a", "2026-12-14")).toBe(3);
    const r = checkActionWindow({ account: "a", kind: "key", now, limits, ledger });
    expect(r.ok).toBe(false);
  });

  it("a paced driver refuses key('Enter') once the cap is used", async () => {
    const page = fakePage();
    const driver = createDriver(page, { pacer: pacer({ dailyCap: 2, quietHours: null, timeZone: "UTC" }) });
    await driver.key({ key: "Enter" });
    await driver.key({ key: "Enter" });
    const err = await driver.key({ key: "Enter" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PacingRefusedError);
    expect(page.calls.filter((c) => c === "press Enter")).toHaveLength(2);
  });

  it("in quiet hours a paced driver refuses select, upload, evaluate, navigate, download and openTab", async () => {
    const page = fakePage();
    page.resolve = async () => handle(page, { x: 10, y: 10, width: 30, height: 30 });
    const driver = createDriver(page, { pacer: pacer(ALWAYS_QUIET) });
    const attempts: Array<[string, () => Promise<unknown>]> = [
      ["select", () => driver.select({ selector: "#s", value: "1" })],
      ["evaluate", () => driver.evaluate({ script: "1 + 1" })],
      ["navigate", () => driver.navigate({ url: "https://fixture.test/next" })],
      ["download", () => driver.download({ url: "https://fixture.test/f.bin" })],
      ["openTab", () => driver.openTab({ url: "https://fixture.test/tab" })],
    ];
    for (const [name, run] of attempts) {
      const err = await run().catch((e: unknown) => e);
      expect(err, name).toBeInstanceOf(PacingRefusedError);
    }
    expect(page.calls.filter((c) => c === "evaluate-script" || c.startsWith("goto"))).toEqual([]);
  });

  it("an upload in quiet hours is refused before the file is attached", async () => {
    const page = fakePage();
    page.resolve = async () => handle(page, { x: 10, y: 10, width: 30, height: 30 });
    const dir = mkdtempSync(join(tmpdir(), "hc-pacing-upload-"));
    writeFileSync(join(dir, "x.txt"), "x");
    const prev = process.env.HYPERCRAWL_UPLOAD_ROOT;
    process.env.HYPERCRAWL_UPLOAD_ROOT = dir;
    try {
      const driver = createDriver(page, { pacer: pacer(ALWAYS_QUIET) });
      const err = await driver.upload({ selector: "#f", paths: [join(dir, "x.txt")] }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PacingRefusedError);
      expect(page.calls).not.toContain("handle.setInputFiles");
    } finally {
      if (prev === undefined) delete process.env.HYPERCRAWL_UPLOAD_ROOT;
      else process.env.HYPERCRAWL_UPLOAD_ROOT = prev;
    }
  });

  it("a click or type with no resolvable target does not use a cap slot", async () => {
    const page = fakePage();
    const ledger = createMemoryLedger();
    const p = createPacer({
      seed: "slot",
      account: "acct",
      limits: { dailyCap: 5, quietHours: null, timeZone: "UTC" },
      ledger,
      sleep: noSleep,
      now: () => new Date("2026-12-14T15:00:00Z"),
    });
    const driver = createDriver(page, { pacer: p });
    await expect(driver.click({ selector: "#missing" })).rejects.toThrow(/no resolvable target/);
    await expect(driver.type({ selector: "#missing", text: "x" })).rejects.toThrow(/no resolvable target/);
    expect(ledger.count("acct", "2026-12-14")).toBe(0);
  });
});
