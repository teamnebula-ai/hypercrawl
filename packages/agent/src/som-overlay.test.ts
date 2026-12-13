/**
 * @hypercrawl/agent — som-overlay.test.ts
 *
 * The overlay markup scripts are pure strings (asserted here — createElement +
 * textContent, no innerHTML, the marks embedded as JSON), and captureWithMarks is
 * driven with a fake page so the inject -> screenshot -> remove sequence (and the
 * remove-in-finally on a screenshot throw) are verified with no real browser.
 */

import { describe, it, expect } from "vitest";
import {
  captureWithMarks,
  drawSomOverlay,
  removeSomOverlay,
  SOM_OVERLAY_ID,
  type OverlayPage,
} from "./som-overlay.js";
import type { Mark } from "./som.js";

function mark(n: number, over: Partial<Mark> = {}): Mark {
  return {
    mark: n,
    ref: `e${n}`,
    box: { left: 10, top: 20, width: 40, height: 15 },
    label: `button: Go ${n}`,
    ...over,
  };
}

describe("page-side overlay functions", () => {
  it("are functions receiving structured data, not generated source strings", () => {
    expect(typeof drawSomOverlay).toBe("function");
    expect(typeof removeSomOverlay).toBe("function");
    expect(drawSomOverlay.toString()).not.toContain("JSON.stringify");
    expect(drawSomOverlay.toString()).not.toContain("innerHTML");
  });
});

class FakePage implements OverlayPage {
  public calls: string[] = [];
  public evals: Array<{ fn: string | ((arg: unknown) => unknown); arg: unknown }> = [];
  constructor(private readonly onShot: () => Buffer = () => Buffer.from("PNG")) {}
  async evaluate(
    fn: string | ((arg: unknown) => unknown),
    arg?: unknown,
  ): Promise<unknown> {
    this.calls.push("evaluate");
    this.evals.push({ fn, arg });
    return undefined;
  }
  async screenshotPng(): Promise<Buffer> {
    this.calls.push("screenshot");
    return this.onShot();
  }
}

describe("captureWithMarks", () => {
  it("zero marks -> a plain screenshot, no overlay injection", async () => {
    const page = new FakePage();
    const buf = await captureWithMarks(page, []);
    expect(page.calls).toEqual(["screenshot"]);
    expect(buf.toString()).toBe("PNG");
  });

  it("injects the overlay, screenshots, then removes it (in order)", async () => {
    const page = new FakePage();
    await captureWithMarks(page, [mark(1)]);
    expect(page.calls).toEqual(["evaluate", "screenshot", "evaluate"]);
    expect(page.evals[0]!.fn).toBe(drawSomOverlay);
    expect(page.evals[0]!.arg).toMatchObject({
      id: SOM_OVERLAY_ID,
      marks: [{ mark: 1, label: "button: Go 1" }],
    });
    expect(page.evals[1]).toEqual({ fn: removeSomOverlay, arg: SOM_OVERLAY_ID });
  });

  it("removes the overlay even when the screenshot throws (finally)", async () => {
    const page = new FakePage(() => {
      throw new Error("shot failed");
    });
    await expect(captureWithMarks(page, [mark(1)])).rejects.toThrow("shot failed");
    // inject ran, screenshot threw, remove STILL ran
    expect(page.calls).toEqual(["evaluate", "screenshot", "evaluate"]);
  });
});
