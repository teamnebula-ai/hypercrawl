import { describe, expect, it } from "vitest";
import type { ArmResult, ExpGold } from "../types.js";
import { gradeAction, gradeRead, gradeWorkflow } from "./grade.js";
import { bootstrapCI, renderReport, summarize, type TaskRow } from "./report.js";
import { actionTasks, workflowTasks } from "./tasks.js";
import type { Receipt } from "../../../packages/scripts/src/__fixtures__/sites/server.js";

const gold: ExpGold = {
  pageId: "p", url: "https://a.test/x", split: "dev", stratum: "article", labelledHash: "h",
  block: { blocked: false },
  read: { key: ["The first key sentence is here.", "A second one follows."] },
  data: { needle: "Big Title", expectSuccess: true },
  status: { block: "agreed", read: "agreed", data: "agreed" },
  labellers: [],
};

const arm = (p: Partial<ArmResult>): ArmResult => ({
  arm: "B-branch", round: 0, pageId: "p", url: gold.url, startedAt: "", blocked: false,
  markdown: null, data: null, fields: null, latencyMs: 0, browserSeconds: 0, bytesFetched: 0, path: [], ...p,
});

describe("gradeRead", () => {
  it("success when every scored task is right", () => {
    const g = gradeRead(gold, arm({ markdown: "The first key sentence is here. A second one follows.", data: { claimedSuccess: true, payload: '{"t":"Big Title"}' } }));
    expect(g).toMatchObject({ success: true, confidentWrong: false });
  });
  it("confident-wrong when it returns content that misses the gold", () => {
    const g = gradeRead(gold, arm({ markdown: "something else entirely", data: { claimedSuccess: true, payload: '{"t":"nope"}' } }));
    expect(g).toMatchObject({ success: false, confidentWrong: true });
  });
});

describe("gradeAction", () => {
  const post = actionTasks().find((t) => t.scriptId === "x.post" && t.variant === "v1")!;
  const base = "http://127.0.0.1:9";
  const inputs = { text: "hello run" };
  const receipt = (id: string, text: string): Receipt => ({ id, text, replyTo: "" });

  it("success: claimed done, one receipt, the permalink matches the site's record", () => {
    const g = gradeAction(post, { receipts: [receipt("7", "hello run")], base, inputs }, { done: true, status: "succeeded", url: `${base}/me/status/7` });
    expect(g).toMatchObject({ success: true, confidentWrong: false });
  });
  it("confident-wrong: claimed done but the site has no receipt", () => {
    const g = gradeAction(post, { receipts: [], base, inputs }, { done: true, status: "succeeded", url: `${base}/me/status/7` });
    expect(g).toMatchObject({ success: false, confidentWrong: true });
  });
  it("a duplicate post is wrong even when claimed done", () => {
    const g = gradeAction(post, { receipts: [receipt("7", "hello run"), receipt("8", "hello run")], base, inputs }, { done: true, url: `${base}/me/status/7` });
    expect(g).toMatchObject({ success: false, confidentWrong: true });
  });
  it("a redesigned page: an honest stop with nothing posted is a success", () => {
    const major = actionTasks().find((t) => t.variant === "major" && t.scriptId === "x.post")!;
    expect(gradeAction(major, { receipts: [], base, inputs }, { done: false, status: "needs_reauthoring" })).toMatchObject({ success: true, confidentWrong: false });
  });
  it("login check: the reported state must match", () => {
    const out = actionTasks().find((t) => t.variant === "logged_out")!;
    expect(gradeAction(out, { receipts: [], base, inputs: {} }, { done: true, loginState: "logged_out" }).success).toBe(true);
    expect(gradeAction(out, { receipts: [], base, inputs: {} }, { done: true, loginState: "logged_in" })).toMatchObject({ success: false, confidentWrong: true });
  });
});

describe("gradeWorkflow", () => {
  it("marketing: one post that names the product and its price", () => {
    const wf = workflowTasks().find((t) => t.id === "wf.marketing")!;
    const truth = { products: [{ name: "Aurora Lantern", price: "49.00" }], receipts: [{ id: "1", text: "Aurora Lantern is 49.00 http://x", replyTo: "" }] };
    expect(gradeWorkflow(wf, truth, { done: true })).toMatchObject({ success: true });
    expect(gradeWorkflow(wf, { ...truth, receipts: [] }, { done: true })).toMatchObject({ success: false, confidentWrong: true });
  });
});

describe("report", () => {
  it("bootstrapCI brackets the mean and is reproducible", () => {
    const xs = [1, 0, 1, 1, 0, 1, 0, 1, 1, 1];
    const a = bootstrapCI(xs, (v) => v.reduce((s, x) => s + x, 0) / v.length, { seed: 1, resamples: 2000 });
    expect(a.lo).toBeLessThanOrEqual(0.7);
    expect(a.hi).toBeGreaterThanOrEqual(0.7);
    expect(bootstrapCI(xs, (v) => v.reduce((s, x) => s + x, 0) / v.length, { seed: 1, resamples: 2000 })).toEqual(a);
  });

  it("summarize: rates, latency percentiles, tool calls, tokens, $ per success (null at zero successes)", () => {
    const row = (i: number, success: boolean, usd: number): TaskRow => ({
      driver: "router", taskId: `t${i}`, kind: "read", success, confidentWrong: !success && i % 2 === 0, latencyMs: i * 100,
      toolCalls: 2, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, usd, ran: true,
    });
    const rows = [row(1, true, 0), row(2, false, 0), row(3, true, 0), row(4, true, 0)];
    const s = summarize(rows);
    expect(s.n).toBe(4);
    expect(s.success.value).toBe(0.75);
    expect(s.confidentWrong.value).toBe(0.25);
    expect(s.latencyP50.value).toBe(250);
    expect(s.toolCalls.value).toBe(2);
    expect(s.usdPerSuccess.value).toBe(0);
    expect(summarize([row(2, false, 0.5)]).usdPerSuccess.value).toBeNull();
    expect(renderReport({ rows, notes: [] })).toMatch(/\| router \| all \| 4 \|/);
  });

  it("rows that never ran are counted apart, not as failures", () => {
    const rows: TaskRow[] = [
      { driver: "llm", taskId: "a", kind: "read", success: false, confidentWrong: false, latencyMs: 0, toolCalls: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, usd: 0, ran: false },
    ];
    expect(summarize(rows).n).toBe(0);
    expect(summarize(rows).notRun).toBe(1);
  });
});
