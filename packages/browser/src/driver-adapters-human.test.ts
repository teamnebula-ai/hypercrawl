/**
 * Both DriverPage adapters expose the raw primitives the human pacer needs: mouse
 * down/up, key down/up, and on resolved handles a viewport box, scroll-into-view and
 * focus. Fakes only.
 */

import { describe, it, expect, vi } from "vitest";
import type { Page as PlaywrightPage } from "playwright";
import type { Page as PuppeteerPage } from "puppeteer";
import { createPlaywrightDriverPage } from "./driver-playwright.js";
import { createPuppeteerDriverPage } from "./driver-puppeteer.js";
import type { HumanHandle } from "./driver.js";

describe("Playwright adapter human primitives", () => {
  it("maps mouse/key down/up and handle box/scroll/focus", async () => {
    const loc = {
      first: () => loc,
      boundingBox: vi.fn(async () => ({ x: 1, y: 2, width: 3, height: 4 })),
      scrollIntoViewIfNeeded: vi.fn(async () => undefined),
      focus: vi.fn(async () => undefined),
    };
    const page = {
      mouse: { down: vi.fn(async () => undefined), up: vi.fn(async () => undefined) },
      keyboard: { down: vi.fn(async () => undefined), up: vi.fn(async () => undefined) },
      locator: vi.fn(() => loc),
    };
    const dp = createPlaywrightDriverPage(page as unknown as PlaywrightPage);
    await dp.mouseDown!();
    await dp.mouseUp!();
    await dp.keyDown!("a");
    await dp.keyUp!("a");
    expect(page.mouse.down).toHaveBeenCalledTimes(1);
    expect(page.mouse.up).toHaveBeenCalledTimes(1);
    expect(page.keyboard.down).toHaveBeenCalledWith("a");
    expect(page.keyboard.up).toHaveBeenCalledWith("a");
    const h = (await dp.resolve({ selector: "#x" }, new Map())) as HumanHandle;
    expect(await h.boundingBox!()).toEqual({ x: 1, y: 2, width: 3, height: 4 });
    await h.scrollIntoView!();
    await h.focus!();
    expect(loc.scrollIntoViewIfNeeded).toHaveBeenCalled();
    expect(loc.focus).toHaveBeenCalled();
  });
});

describe("Puppeteer adapter human primitives", () => {
  it("maps mouse/key down/up and handle box/scroll/focus", async () => {
    const el = {
      boundingBox: vi.fn(async () => ({ x: 5, y: 6, width: 7, height: 8 })),
      scrollIntoView: vi.fn(async () => undefined),
      focus: vi.fn(async () => undefined),
    };
    const page = {
      mouse: { down: vi.fn(async () => undefined), up: vi.fn(async () => undefined) },
      keyboard: { down: vi.fn(async () => undefined), up: vi.fn(async () => undefined) },
      $: vi.fn(async () => el),
    };
    const dp = createPuppeteerDriverPage(page as unknown as PuppeteerPage) as ReturnType<
      typeof createPlaywrightDriverPage
    >;
    await dp.mouseDown!();
    await dp.mouseUp!();
    await dp.keyDown!("b");
    await dp.keyUp!("b");
    expect(page.mouse.down).toHaveBeenCalledTimes(1);
    expect(page.keyboard.down).toHaveBeenCalledWith("b");
    const h = (await dp.resolve({ selector: "#y" }, new Map())) as HumanHandle;
    expect(await h.boundingBox!()).toEqual({ x: 5, y: 6, width: 7, height: 8 });
    await h.scrollIntoView!();
    await h.focus!();
    expect(el.scrollIntoView).toHaveBeenCalled();
    expect(el.focus).toHaveBeenCalled();
  });
});
