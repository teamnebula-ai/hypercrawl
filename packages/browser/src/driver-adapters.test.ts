/**
 * @hypercrawl/agent — DriverPage adapter unit tests (BOTH backends, fakes only).
 *
 * The two adapters (`createPlaywrightDriverPage` / `createPuppeteerDriverPage`) are pure
 * translation layers from the backend-neutral `DriverPage`/`DriverHandle` surface onto a
 * live Playwright `Page` / Puppeteer `Page`. This suite drives each adapter over a
 * STRUCTURAL FAKE of its runtime page (no real browser, no network), asserting the exact
 * primitive calls the adapter is supposed to make for every `DriverPage` method:
 *
 *  - resolve precedence (ref -> selector -> role+text -> text) and the resulting handle
 *    actions (click/fill/type/pressEnter),
 *  - fill-vs-type SEMANTICS (Playwright fill = clear+set, type = append; Puppeteer fill =
 *    focus + select-all chord + type, type = el.type),
 *  - the x/y fallback contract (resolve returns null when only x/y are present),
 *  - tab open (newTab -> another DriverPage on the same context/browser),
 *  - screenshot returns Buffer bytes (the loop base64-encodes),
 *  - mouse/keyboard mapping incl. Puppeteer's wheel-delta object + chord-key split.
 *
 * These are the BOTH-backend "via fakes" adapter tests the Batch 2 spec's Testing section
 * calls for; the real wiring is exercised by the gated Puppeteer smoke + the live
 * Playwright driver.test.ts.
 */

import { describe, it, expect, vi } from "vitest";
import type { Page as PlaywrightPage } from "playwright";
import type { Page as PuppeteerPage } from "puppeteer";
import { createPlaywrightDriverPage } from "./driver-playwright.js";
import { createPuppeteerDriverPage } from "./driver-puppeteer.js";

// ---------------------------------------------------------------------------
// Playwright adapter — over a fake Playwright Page
// ---------------------------------------------------------------------------

/**
 * A fake Playwright Locator that records the action invoked on it. `.first()` returns the
 * same locator (the adapter always narrows with `.first()`), so a single recorder captures
 * the call regardless. Each recorder is tagged with how it was produced (locator/getByRole/
 * getByText) + the args, so resolve-precedence is assertable.
 */
function fakeLocator(tag: { via: string; arg?: unknown; opts?: unknown }) {
  const calls: Array<{ method: string; arg?: unknown }> = [];
  const loc = {
    tag,
    calls,
    first: () => loc,
    click: vi.fn(async () => {
      calls.push({ method: "click" });
    }),
    fill: vi.fn(async (t: string) => {
      calls.push({ method: "fill", arg: t });
    }),
    type: vi.fn(async (t: string) => {
      calls.push({ method: "type", arg: t });
    }),
    press: vi.fn(async (k: string) => {
      calls.push({ method: "press", arg: k });
    }),
  };
  return loc;
}

/** A structural fake of a Playwright Page recording every adapter call. */
function fakePlaywrightPage() {
  const created: Array<ReturnType<typeof fakeLocator>> = [];
  const mouse = { click: vi.fn(async () => undefined), wheel: vi.fn(async () => undefined) };
  const keyboard = { type: vi.fn(async () => undefined), press: vi.fn(async () => undefined) };
  let closed = false;
  // newTab uses page.context().newPage(); record the spawned child page so the test can
  // assert a fresh DriverPage wraps it. Typed `unknown[]` to avoid a self-referential
  // recursive type on this fake's own return shape (we only assert `.length`).
  const childPages: unknown[] = [];
  const ctx = {
    newPage: vi.fn(async () => {
      const child = fakePlaywrightPage();
      childPages.push(child.page);
      return child.page;
    }),
  };
  const page = {
    _created: created,
    _mouse: mouse,
    _keyboard: keyboard,
    _ctx: ctx,
    _childPages: childPages,
    url: () => "https://pw.test/",
    title: vi.fn(async () => "PW Title"),
    content: vi.fn(async () => "<html>pw</html>"),
    goto: vi.fn(async () => undefined),
    evaluate: vi.fn(async (fn: unknown, arg: unknown) => ({ echoedArg: arg, kind: typeof fn })),
    locator: vi.fn((sel: string) => {
      const l = fakeLocator({ via: "locator", arg: sel });
      created.push(l);
      return l;
    }),
    getByRole: vi.fn((role: string, opts: unknown) => {
      const l = fakeLocator({ via: "getByRole", arg: role, opts });
      created.push(l);
      return l;
    }),
    getByText: vi.fn((text: string) => {
      const l = fakeLocator({ via: "getByText", arg: text });
      created.push(l);
      return l;
    }),
    mouse,
    keyboard,
    context: () => ctx,
    bringToFront: vi.fn(async () => undefined),
    isClosed: () => closed,
    screenshot: vi.fn(async (_opts: unknown) => Buffer.from([0x89, 0x50, 0x4e, 0x47])),
    _close: () => {
      closed = true;
    },
  };
  return { page, mouse, keyboard, ctx, created, childPages };
}

describe("createPlaywrightDriverPage (fake Playwright page)", () => {
  it("passthrough surface: url/title/content/goto/evaluate/mouse/keyboard/bringToFront/isClosed", async () => {
    const { page } = fakePlaywrightPage();
    const dp = createPlaywrightDriverPage(page as unknown as PlaywrightPage);

    expect(dp.url()).toBe("https://pw.test/");
    expect(await dp.title()).toBe("PW Title");
    expect(await dp.content()).toBe("<html>pw</html>");

    await dp.goto("https://x.test", { waitUntil: "networkidle" });
    expect(page.goto).toHaveBeenCalledWith("https://x.test", { waitUntil: "networkidle" });

    // evaluate forwards (fn, arg) straight through. The callback is never actually run (the
    // fake intercepts evaluate and echoes the arg); it just satisfies the (arg)=>T signature.
    const evaled = await dp.evaluate<{ echoedArg: unknown }>(
      (arg: unknown) => ({ echoedArg: arg }),
      "ARG",
    );
    expect(evaled.echoedArg).toBe("ARG");

    await dp.mouseClick(11, 22);
    expect(page.mouse.click).toHaveBeenCalledWith(11, 22);
    await dp.mouseWheel(0, 600);
    expect(page.mouse.wheel).toHaveBeenCalledWith(0, 600);
    await dp.keyboardType("hello");
    expect(page.keyboard.type).toHaveBeenCalledWith("hello");
    await dp.keyboardPress("Enter");
    expect(page.keyboard.press).toHaveBeenCalledWith("Enter");

    await dp.bringToFront();
    expect(page.bringToFront).toHaveBeenCalled();
    expect(dp.isClosed()).toBe(false);
  });

  it("resolve precedence: ref -> selector -> role+text -> text; null when only x/y", async () => {
    const { page } = fakePlaywrightPage();
    const dp = createPlaywrightDriverPage(page as unknown as PlaywrightPage);
    const refs = new Map([["e3", { selector: "[data-hc-ref=\"hc-ref-2\"]" }]]);

    // ref wins: resolves via page.locator(entry.selector)
    const byRef = await dp.resolve({ ref: "e3" }, refs);
    expect(byRef).not.toBeNull();
    expect(page.locator).toHaveBeenLastCalledWith("[data-hc-ref=\"hc-ref-2\"]");

    // selector (no ref) -> page.locator(selector)
    await dp.resolve({ selector: "#thing" }, refs);
    expect(page.locator).toHaveBeenLastCalledWith("#thing");

    // role+text -> page.getByRole(role, { name: text })
    await dp.resolve({ role: "button", text: "Go" }, refs);
    expect(page.getByRole).toHaveBeenLastCalledWith("button", { name: "Go" });

    // text-only -> page.getByText(text)
    await dp.resolve({ text: "Hello" }, refs);
    expect(page.getByText).toHaveBeenLastCalledWith("Hello");

    // only x/y -> null (loop uses mouse fallback)
    expect(await dp.resolve({}, refs)).toBeNull();

    // unknown ref (not in map) and no other field -> null
    expect(await dp.resolve({ ref: "e99" }, refs)).toBeNull();
  });

  it("handle fill = locator.fill (clear+set); type = locator.type (append); pressEnter = press('Enter'); click", async () => {
    const { page, created } = fakePlaywrightPage();
    const dp = createPlaywrightDriverPage(page as unknown as PlaywrightPage);

    const h = (await dp.resolve({ selector: "#f" }, new Map()))!;
    await h.fill("abc");
    await h.type("def");
    await h.pressEnter();
    await h.click();

    const loc = created[created.length - 1]!;
    expect(loc.calls).toEqual([
      { method: "fill", arg: "abc" },
      { method: "type", arg: "def" },
      { method: "press", arg: "Enter" },
      { method: "click" },
    ]);
  });

  it("newTab opens on the SAME context (context().newPage()) and returns a DriverPage", async () => {
    const { page, ctx, childPages } = fakePlaywrightPage();
    const dp = createPlaywrightDriverPage(page as unknown as PlaywrightPage);

    const tab = await dp.newTab();
    expect(ctx.newPage).toHaveBeenCalledTimes(1);
    expect(childPages.length).toBe(1);
    // The returned object is a DriverPage wrapping the child page.
    expect(typeof tab.url).toBe("function");
    expect(typeof tab.screenshotPng).toBe("function");
  });

  it("screenshotPng returns PNG Buffer bytes via screenshot({type:'png'})", async () => {
    const { page } = fakePlaywrightPage();
    const dp = createPlaywrightDriverPage(page as unknown as PlaywrightPage);
    const buf = await dp.screenshotPng();
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(page.screenshot).toHaveBeenCalledWith({ type: "png" });
    // base64 of PNG magic header (the loop will encode it for an image block).
    expect(buf.toString("base64").startsWith("iVBORw")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Puppeteer adapter — over a fake Puppeteer Page
// ---------------------------------------------------------------------------

/** A fake Puppeteer ElementHandle recording the action invoked on it. */
function fakeElement(selector: string) {
  const calls: Array<{ method: string; arg?: unknown }> = [];
  return {
    selector,
    calls,
    focus: vi.fn(async () => {
      calls.push({ method: "focus" });
    }),
    click: vi.fn(async () => {
      calls.push({ method: "click" });
    }),
    type: vi.fn(async (t: string) => {
      calls.push({ method: "type", arg: t });
    }),
    press: vi.fn(async (k: string) => {
      calls.push({ method: "press", arg: k });
    }),
  };
}

/**
 * A structural fake of a Puppeteer Page. `$` returns a fakeElement for known selectors;
 * `evaluate` is configurable (used for the role+text in-page resolver — the adapter calls
 * `page.evaluate(fn, {role?, text})` and expects the stamped selector back). keyboard
 * records the down/press/up sequence so chord splitting + select-all are assertable.
 */
function fakePuppeteerPage(opts: {
  knownSelectors?: Set<string>;
  evaluateReturns?: unknown;
} = {}) {
  const known = opts.knownSelectors ?? new Set<string>();
  const elements = new Map<string, ReturnType<typeof fakeElement>>();
  const kb: Array<{ op: string; key: string }> = [];
  const mouse = { click: vi.fn(async () => undefined), wheel: vi.fn(async () => undefined) };
  let closed = false;
  // Typed `unknown[]` to avoid a self-referential recursive type on this fake's own return
  // shape (we only assert `.length`).
  const childPages: unknown[] = [];
  const ctx = {
    newPage: vi.fn(async () => {
      const child = fakePuppeteerPage(opts);
      childPages.push(child.page);
      return child.page;
    }),
  };
  const page = {
    _kb: kb,
    _mouse: mouse,
    _ctx: ctx,
    _childPages: childPages,
    _elements: elements,
    url: () => "https://pup.test/",
    title: vi.fn(async () => "Pup Title"),
    content: vi.fn(async () => "<html>pup</html>"),
    goto: vi.fn(async () => undefined),
    evaluate: vi.fn(async (_fn: unknown, _arg: unknown) =>
      opts.evaluateReturns !== undefined ? opts.evaluateReturns : null,
    ),
    $: vi.fn(async (sel: string) => {
      if (!known.has(sel)) return null;
      const el = fakeElement(sel);
      elements.set(sel, el);
      return el;
    }),
    mouse,
    keyboard: {
      type: vi.fn(async () => undefined),
      press: vi.fn(async (k: string) => {
        kb.push({ op: "press", key: k });
      }),
      down: vi.fn(async (k: string) => {
        kb.push({ op: "down", key: k });
      }),
      up: vi.fn(async (k: string) => {
        kb.push({ op: "up", key: k });
      }),
    },
    browserContext: () => ctx,
    bringToFront: vi.fn(async () => undefined),
    isClosed: () => closed,
    screenshot: vi.fn(async (_opts: unknown) => new Uint8Array([0x89, 0x50, 0x4e, 0x47])),
    _close: () => {
      closed = true;
    },
  };
  return { page, kb, mouse, ctx, childPages, elements };
}

describe("createPuppeteerDriverPage (fake Puppeteer page)", () => {
  it("passthrough surface: url/title/content/goto + goto maps networkidle->networkidle0", async () => {
    const { page } = fakePuppeteerPage();
    const dp = createPuppeteerDriverPage(page as unknown as PuppeteerPage);

    expect(dp.url()).toBe("https://pup.test/");
    expect(await dp.title()).toBe("Pup Title");
    expect(await dp.content()).toBe("<html>pup</html>");
    expect(dp.isClosed()).toBe(false);

    await dp.goto("https://x.test", { waitUntil: "networkidle" });
    // The agent's "networkidle" maps to Puppeteer's "networkidle0".
    expect(page.goto).toHaveBeenCalledWith("https://x.test", { waitUntil: "networkidle0" });

    await dp.goto("https://y.test", { waitUntil: "domcontentloaded" });
    expect(page.goto).toHaveBeenLastCalledWith("https://y.test", { waitUntil: "domcontentloaded" });

    await dp.bringToFront();
    expect(page.bringToFront).toHaveBeenCalled();
  });

  it("resolve by ref/selector uses page.$(selector); fill = focus + select-all chord + type; type appends", async () => {
    const { page, kb } = fakePuppeteerPage({ knownSelectors: new Set(['[data-hc-ref="hc-ref-2"]', "#f"]) });
    const dp = createPuppeteerDriverPage(page as unknown as PuppeteerPage);
    const refs = new Map([["e3", { selector: '[data-hc-ref="hc-ref-2"]' }]]);

    // ref -> page.$(entry.selector)
    const byRef = await dp.resolve({ ref: "e3" }, refs);
    expect(byRef).not.toBeNull();
    expect(page.$).toHaveBeenLastCalledWith('[data-hc-ref="hc-ref-2"]');

    // selector -> page.$(selector)
    const h = (await dp.resolve({ selector: "#f" }, refs))!;
    expect(h).not.toBeNull();

    // fill = focus + (Control down, 'a' press, Control up) + el.type(text)
    await h.fill("xyz");
    expect(kb).toEqual([
      { op: "down", key: "Control" },
      { op: "press", key: "a" },
      { op: "up", key: "Control" },
    ]);
    const el = page._elements.get("#f")!;
    expect(el.calls).toEqual([{ method: "focus" }, { method: "type", arg: "xyz" }]);

    // With in-page selection available (every real ElementHandle), fill selects the
    // value in-page and deletes it with Backspace instead of the chord (Control+A does
    // not select all on macOS).
    kb.length = 0;
    const hs = (await dp.resolve({ selector: "#f" }, refs))!;
    const els = page._elements.get("#f")! as ReturnType<typeof fakeElement> & { evaluate?: unknown };
    els.evaluate = vi.fn(async () => true);
    await hs.fill("new");
    expect(kb).toEqual([{ op: "press", key: "Backspace" }]);
    expect(els.calls).toEqual([{ method: "focus" }, { method: "type", arg: "new" }]);

    // type = el.type only (append, no select-all)
    const h2 = (await dp.resolve({ selector: "#f" }, refs))!;
    await h2.type("more");
    const el2 = page._elements.get("#f")!;
    expect(el2.calls[el2.calls.length - 1]).toEqual({ method: "type", arg: "more" });
  });

  it("resolve returns null when only x/y (no targeting fields) and when $ misses", async () => {
    const { page } = fakePuppeteerPage({ knownSelectors: new Set() });
    const dp = createPuppeteerDriverPage(page as unknown as PuppeteerPage);
    // No targeting fields -> null (mouse fallback).
    expect(await dp.resolve({}, new Map())).toBeNull();
    // selector that $ can't find -> null.
    expect(await dp.resolve({ selector: "#missing" }, new Map())).toBeNull();
  });

  it("resolve role+text goes through an in-page evaluate then $-es the stamped selector", async () => {
    const stamped = '[data-hc-rt="hc-rt-4"]';
    const { page } = fakePuppeteerPage({
      knownSelectors: new Set([stamped]),
      evaluateReturns: stamped,
    });
    const dp = createPuppeteerDriverPage(page as unknown as PuppeteerPage);

    const h = await dp.resolve({ role: "button", text: "Submit" }, new Map());
    expect(page.evaluate).toHaveBeenCalledTimes(1);
    // The evaluate arg carries the role+text the resolver matches on.
    expect(page.evaluate.mock.calls[0]![1]).toEqual({ role: "button", text: "Submit" });
    // Then it $-es the selector the in-page resolver stamped.
    expect(page.$).toHaveBeenLastCalledWith(stamped);
    expect(h).not.toBeNull();
  });

  it("mouse mapping: wheel takes a {deltaX,deltaY} object; click passes x,y", async () => {
    const { page } = fakePuppeteerPage();
    const dp = createPuppeteerDriverPage(page as unknown as PuppeteerPage);
    await dp.mouseClick(7, 9);
    expect(page.mouse.click).toHaveBeenCalledWith(7, 9);
    await dp.mouseWheel(0, 600);
    expect(page.mouse.wheel).toHaveBeenCalledWith({ deltaX: 0, deltaY: 600 });
  });

  it("keyboardPress: single key -> press(key); chord -> down(mods) / press(last) / up(mods reversed)", async () => {
    const { page, kb } = fakePuppeteerPage();
    const dp = createPuppeteerDriverPage(page as unknown as PuppeteerPage);

    await dp.keyboardPress("Enter");
    expect(kb).toEqual([{ op: "press", key: "Enter" }]);

    kb.length = 0;
    await dp.keyboardPress("Control+A");
    expect(kb).toEqual([
      { op: "down", key: "Control" },
      { op: "press", key: "A" },
      { op: "up", key: "Control" },
    ]);

    await dp.keyboardType("typed");
    expect(page.keyboard.type).toHaveBeenCalledWith("typed");
  });

  it("newTab opens on browserContext().newPage() and returns a DriverPage", async () => {
    const { page, ctx, childPages } = fakePuppeteerPage();
    const dp = createPuppeteerDriverPage(page as unknown as PuppeteerPage);
    const tab = await dp.newTab();
    expect(ctx.newPage).toHaveBeenCalledTimes(1);
    expect(childPages.length).toBe(1);
    expect(typeof tab.screenshotPng).toBe("function");
  });

  it("screenshotPng returns a Buffer from the {type:'png',encoding:'binary'} bytes", async () => {
    const { page } = fakePuppeteerPage();
    const dp = createPuppeteerDriverPage(page as unknown as PuppeteerPage);
    const buf = await dp.screenshotPng();
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(page.screenshot).toHaveBeenCalledWith({ type: "png", encoding: "binary" });
    expect(buf.toString("base64").startsWith("iVBORw")).toBe(true);
  });
});
