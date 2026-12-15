import { describe, expect, it } from "vitest";
import { renderAbReport, type ActionRow, type ReadRow, type ResourceRow } from "./report.js";
import type { BotSummary } from "./bot-score.js";

function reads(): ReadRow[] {
  const out: ReadRow[] = [];
  for (let i = 0; i < 6; i++) {
    const base = { pageId: `spa-${i}`, host: `h${i}.example.test`, stratum: "spa", cold: i === 0, first: i % 2 === 0 ? "hypercrawl" : "agent-browser" } as const;
    out.push({ ...base, system: "hypercrawl", form: "markdown", ms: 2000 + i * 100, chars: 4000, tokens: 1000, needle: i < 4, keys: i < 3 });
    out.push({ ...base, system: "agent-browser", form: "snapshot", ms: 1500 + i * 100, chars: 20000, tokens: 5000, needle: i < 5, keys: false, openMs: 1400 });
    out.push({ ...base, system: "agent-browser", form: "snapshot-i", ms: 1450, chars: 6000, tokens: 1500, needle: i < 1, keys: false, openMs: 1400 });
  }
  out.push({ pageId: "spa-9", host: "h9.example.test", stratum: "spa", cold: false, first: "hypercrawl", system: "hypercrawl", form: "markdown", ms: 900, chars: 0, tokens: 0, needle: false, keys: false, error: "BLOCKED: challenge" });
  return out;
}

function actions(): ActionRow[] {
  const ids = ["act.x.post.v1", "act.form.contact.v1", "act.x.post.major"];
  return ids.flatMap((taskId, i) => [
    { system: "hypercrawl-off", taskId, success: true, ms: 3000 + i, commands: 5, tokens: 300, why: "ok" },
    { system: "hypercrawl-auto", taskId, success: true, ms: 9000 + i, commands: 5, tokens: 300, why: "ok" },
    { system: "agent-browser", taskId, success: i !== 1, ms: 2000 + i, commands: 11, tokens: 900, why: i === 1 ? "receipts 0" : "ok" },
  ]);
}

const bot: BotSummary[] = [
  { system: "hypercrawl", sannysoftFails: [], creepjs: { headless: 0, likeHeadless: 38, stealth: 0, workerHeadlessUa: false }, browserscan: { verdict: "Normal", red: [] }, pixelscanBotDetected: ["CDP"], pixelscanFp: ["consistent"], errors: {} },
  { system: "agent-browser", sannysoftFails: ["WebDriver(New)"], creepjs: { headless: 67, likeHeadless: 56, stealth: 60, workerHeadlessUa: true }, browserscan: { verdict: "Robot", red: ["Webdriver"] }, pixelscanBotDetected: null, pixelscanFp: null, errors: { "pixelscan-bot": "timeout" } },
];

const resources: ResourceRow[] = [
  { system: "hypercrawl", rep: 0, launchMs: 900, peakRssMb: 600 },
  { system: "hypercrawl", rep: 1, launchMs: 950, peakRssMb: 610 },
  { system: "agent-browser", rep: 0, launchMs: 1200, peakRssMb: 800 },
  { system: "agent-browser", rep: 1, launchMs: 1100, peakRssMb: 790 },
];

describe("renderAbReport", () => {
  const md = renderAbReport({ reads: reads(), actions: actions(), bot, resources, meta: { agentBrowserVersion: "agent-browser 9.9.9", head: "abc123", at: "2026-12-14" }, notes: ["a note"] });

  it("has a section per measurement", () => {
    for (const h of ["## Reads", "## Actions", "## Bot detection", "## Resources", "## Fairness and gaps"]) expect(md).toContain(h);
    expect(md).toContain("agent-browser 9.9.9");
  });

  it("reports each output form separately, with n, needle-returned and token medians with CIs", () => {
    expect(md).toMatch(/\| hypercrawl \| markdown \| 7 \|/);
    expect(md).toMatch(/\| agent-browser \| snapshot \| 6 \|/);
    expect(md).toMatch(/\| agent-browser \| snapshot-i \| 6 \|/);
    expect(md).toContain("4/7");
    expect(md).toMatch(/1000 \[\d+, \d+\]/);
  });

  it("gives paired differences HyperCrawl minus agent-browser per agent-browser form", () => {
    expect(md).toMatch(/hypercrawl markdown − agent-browser snapshot \| 6 \|/);
    expect(md).toMatch(/hypercrawl markdown − agent-browser snapshot-i \| 6 \|/);
  });

  it("splits cold first page from warm pages and counts errors", () => {
    expect(md).toMatch(/cold first page/i);
    expect(md).toContain("BLOCKED: challenge");
  });

  it("tabulates actions per system, per task, and paired against agent-browser", () => {
    expect(md).toMatch(/\| hypercrawl-off \| 3\/3 /);
    expect(md).toMatch(/\| agent-browser \| 2\/3 /);
    expect(md).toContain("act.form.contact.v1");
    expect(md).toMatch(/hypercrawl-off − agent-browser/);
  });

  it("tabulates bot detection and resources, and keeps the notes", () => {
    expect(md).toContain("WebDriver(New)");
    expect(md).toContain("67 / 56 / 60");
    expect(md).toContain("Robot");
    expect(md).toContain("timeout");
    expect(md).toMatch(/\| hypercrawl \| 2 \| 925 /);
    expect(md).toContain("- a note");
  });

  it("pairs each further HyperCrawl form against HyperCrawl markdown, with read keys", () => {
    const rows = reads().concat(reads().filter((r) => r.system === "hypercrawl").map((r) => ({ ...r, form: "snapshot", tokens: 400, chars: 1600, keys: r.keys === null ? null : !r.keys })));
    const md2 = renderAbReport({ reads: rows, actions: [], bot: [], resources: [], meta: {}, notes: [] });
    expect(md2).toMatch(/\| hypercrawl \| snapshot \| 7 \|/);
    expect(md2).toMatch(/hypercrawl snapshot − agent-browser snapshot-i \| 6 \|/);
    expect(md2).toContain("### Paired differences between HyperCrawl forms");
    expect(md2).toMatch(/hypercrawl snapshot − hypercrawl markdown \| 6 \| -?\d+ \[[-\d]+, [-\d]+\] \| -600 \[-600, -600\] \| [-\d.]+ \[[-\d.]+, [-\d.]+\] \(7\) \| [-\d.]+ \[[-\d.]+, [-\d.]+\] \(7\) \|/);
  });
});
