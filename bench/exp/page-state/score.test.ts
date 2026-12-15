import { describe, expect, it } from "vitest";
import type { Capture, PageState } from "./labels.js";
import { clusterBootstrapRatio, scorePageState, type LabelledCapture } from "./score.js";

const cap = (html: string): Capture => ({ pageId: html, url: "https://x.test/", finalUrl: "https://x.test/", status: 200, headers: {}, html, view: "plain" });
const item = (label: PageState, pred: PageState, cluster: string): LabelledCapture => ({ capture: cap(pred), label, cluster });

describe("clusterBootstrapRatio", () => {
  it("returns the pooled ratio and a percentile CI around it", () => {
    const r = clusterBootstrapRatio([{ cluster: "a", num: 1, den: 1 }, { cluster: "b", num: 0, den: 1 }, { cluster: "c", num: 1, den: 1 }, { cluster: "d", num: 1, den: 1 }], { resamples: 2000, seed: 1 });
    expect(r.value).toBeCloseTo(0.75);
    expect(r.lo).toBeLessThan(0.75);
    expect(r.hi).toBe(1);
    expect(r.n).toBe(4);
  });
  it("null when the denominator is zero", () => {
    expect(clusterBootstrapRatio([{ cluster: "a", num: 0, den: 0 }]).value).toBeNull();
  });
});

describe("scorePageState", () => {
  // The classifier under test just echoes the html, which holds the predicted state.
  const classify = (c: Capture) => c.html as PageState;
  const items: LabelledCapture[] = [
    item("content", "content", "h1"), item("content", "content", "h2"), item("content", "blocked", "h3"),
    item("blocked", "blocked", "h4"), item("blocked", "content", "h5"),
    item("app_shell", "app_shell", "h6"), item("app_shell", "empty", "h7"),
    item("error", "error", "h8"),
  ];
  const s = scorePageState(items, classify, { resamples: 500, seed: 7 });

  it("counts a confusion matrix of gold x predicted", () => {
    expect(s.n).toBe(8);
    expect(s.confusion.content).toEqual({ content: 2, blocked: 1, app_shell: 0, empty: 0, error: 0 });
    expect(s.confusion.app_shell!.empty).toBe(1);
  });
  it("per-class precision and recall with CIs", () => {
    expect(s.perClass.blocked).toMatchObject({ support: 2, predicted: 2, tp: 1 });
    expect(s.perClass.blocked.precision.value).toBeCloseTo(0.5);
    expect(s.perClass.blocked.recall.value).toBeCloseTo(0.5);
    expect(s.perClass.content.recall.value).toBeCloseTo(2 / 3);
    expect(s.perClass.empty.precision.value).toBe(0);
    expect(s.perClass.empty.recall.value).toBeNull();
    expect(s.accuracy.value).toBeCloseTo(5 / 8);
    expect(s.perClass.content.recall.lo).not.toBeNull();
  });
  it("reports blocked+app_shell as one not-content group (the F1 bar)", () => {
    // gold group: 4 pages (h4,h5,h6,h7); predicted group: h3,h4,h6 -> tp 2
    expect(s.blockedOrAppShell).toMatchObject({ support: 4, predicted: 3, tp: 2 });
    expect(s.blockedOrAppShell.recall.value).toBeCloseTo(0.5);
    expect(s.blockedOrAppShell.precision.value).toBeCloseTo(2 / 3);
  });
  it("is JSON-serialisable without NaN", () => {
    expect(JSON.stringify(s)).not.toContain("NaN");
    expect(JSON.parse(JSON.stringify(s)).perClass.empty.recall.value).toBeNull();
  });
});
