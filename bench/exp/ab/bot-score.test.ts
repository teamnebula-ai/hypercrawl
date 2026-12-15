import { describe, expect, it } from "vitest";
import { scoreBotProbe, scoreBrowserscan, scoreCreepjs, scorePixelscanBot, scorePixelscanFp, scoreSannysoft } from "./bot-score.js";

// Short invented texts in the shape the Phase 7 profiler's scorer (w2/score.py) parsed.

describe("scoreSannysoft", () => {
  it("lists the rows whose result cell is marked failed", () => {
    const rows = [
      { id: "webdriver-result", cls: "failed", t: "present (failed)", row: "WebDriver(New)" },
      { id: "chrome-result", cls: "passed", t: "present (passed)", row: "Chrome(New)" },
      { id: "", cls: "result failed", t: "", row: "PluginArray " },
      { id: "", cls: "", t: "ok", row: "" },
    ];
    expect(scoreSannysoft(rows)).toEqual(["PluginArray", "WebDriver(New)"]);
    expect(scoreSannysoft(undefined)).toEqual([]);
  });

  it("collapses line breaks inside a row label (they would break a table cell)", () => {
    expect(scoreSannysoft([{ cls: "failed", row: "User Agent\n(Old)" }])).toEqual(["User Agent (Old)"]);
  });
});

describe("scoreCreepjs", () => {
  it("reads headless, like-headless and stealth percentages and the worker UA flag", () => {
    const t = "Headless\nchromium: true\n67% like headless: x\n33% headless: y\n0% stealth: z\nWorker\nuserAgent HeadlessChrome/159";
    expect(scoreCreepjs(t)).toEqual({ headless: 33, likeHeadless: 67, stealth: 0, workerHeadlessUa: true });
  });

  it("returns nulls when the page did not finish", () => {
    expect(scoreCreepjs("Loading")).toEqual({ headless: null, likeHeadless: null, stealth: null, workerHeadlessUa: false });
  });
});

describe("scoreBrowserscan", () => {
  it("reads the verdict after 'Test Results:' and keeps the red labels", () => {
    expect(scoreBrowserscan("Bot Detection\nTest Results:\nRobot\nWebdriver", ["Webdriver"])).toEqual({ verdict: "Robot", red: ["Webdriver"] });
    expect(scoreBrowserscan("nothing", undefined)).toEqual({ verdict: null, red: [] });
  });
});

describe("scorePixelscan", () => {
  it("bot check: the sections followed by 'Detected'", () => {
    expect(scorePixelscanBot("Intro\nNavigator\nDetected\nCDP\nDetected\nScreen\nNot detected")).toEqual(["Navigator", "CDP"]);
  });

  it("fingerprint: the verdict lines", () => {
    expect(scorePixelscanFp("x\nYour Browser Fingerprint is consistent\nNo masking detected\nfoo")).toEqual([
      "Your Browser Fingerprint is consistent", "No masking detected",
    ]);
  });

  it("fingerprint: skips long help paragraphs that merely mention the words", () => {
    const faq = "How can I tell if my fingerprint is consistent across sessions using this kind of checking tool, in general?";
    expect(scorePixelscanFp(`Fingerprint is inconsistent\n${faq}\nAutomated behavior detected`)).toEqual(["Fingerprint is inconsistent", "Automated behavior detected"]);
  });
});

describe("scoreBotProbe", () => {
  it("combines one system's raw probe results into one summary row", () => {
    const s = scoreBotProbe({
      system: "agent-browser",
      pages: {
        sannysoft: { text: "", rows: [{ id: "x", cls: "failed", t: "", row: "WebDriver(New)" }] },
        creepjs: { text: "50% headless: a\n20% like headless: b\n40% stealth: c" },
        browserscan: { text: "Test Results:\nNormal", red: [] },
        "pixelscan-bot": { error: "timeout" },
      },
    });
    expect(s).toEqual({
      system: "agent-browser",
      sannysoftFails: ["WebDriver(New)"],
      creepjs: { headless: 50, likeHeadless: 20, stealth: 40, workerHeadlessUa: false },
      browserscan: { verdict: "Normal", red: [] },
      pixelscanBotDetected: null,
      pixelscanFp: null,
      errors: { "pixelscan-bot": "timeout" },
    });
  });
});
