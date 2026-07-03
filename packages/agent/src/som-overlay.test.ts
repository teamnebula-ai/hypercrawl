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
  buildSomOverlayScript,
  removeSomOverlayScript,
  captureWithMarks,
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

describe("buildSomOverlayScript", () => {
  it("builds the overlay via createElement + textContent (never innerHTML)", () => {
    const s = buildSomOverlayScript([mark(1)]);
    expect(s).toContain("createElement('div')");
    expect(s).toContain("textContent = String(m.mark)");
    expect(s).toContain(`id = ${JSON.stringify(SOM_OVERLAY_ID)}`);
    expect(s).toContain("box.title = m.label"); // accessible name via a property, not markup
    expect(s).not.toContain("innerHTML");
  });

  it("embeds each mark's number, position, size, and label as JSON data", () => {
    const s = buildSomOverlayScript([
      mark(2, { box: { left: 5, top: 6, width: 7, height: 8 }, label: "link: Home" }),
    ]);
    expect(s).toContain('"mark":2');
    expect(s).toContain('"left":5');
    expect(s).toContain('"width":7');
    expect(s).toContain('"label":"link: Home"');
  });

  it("still builds a (empty) container for zero marks", () => {
    const s = buildSomOverlayScript([]);
    expect(s).toContain("const marks = [];");
    expect(s).toContain(JSON.stringify(SOM_OVERLAY_ID));
  });
});

describe("removeSomOverlayScript", () => {
  it("removes the overlay by its stable id", () => {
    const s = removeSomOverlayScript();
    expect(s).toContain("getElementById");
    expect(s).toContain(JSON.stringify(SOM_OVERLAY_ID));
    expect(s).toContain("el.remove()");
  });
});

class FakePage implements OverlayPage {
  public calls: string[] = [];
  public evals: string[] = [];
  constructor(private readonly onShot: () => Buffer = () => Buffer.from("PNG")) {}
  async evaluate(fn: string): Promise<unknown> {
    this.calls.push("evaluate");
    this.evals.push(fn);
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
    expect(page.evals[0]).toContain("appendChild"); // the inject script
    expect(page.evals[1]).toContain("getElementById"); // the remove script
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
