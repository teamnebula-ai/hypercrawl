/**
 * @hypercrawl/agent — learn.test.ts
 *
 * Phase 2 registry learning. Distill a SUCCESSFUL AgentResult transcript into a
 * reusable Template (concrete selector/action sequence keyed by host) and upsert
 * it into the existing Registry, so a repeat goal can be replayed without the LLM.
 *
 * Pure transform (deriveTemplate) + Registry write (learnFromRun), tested with a
 * fixture transcript + a temp dataDir registry.
 */

import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, Registry } from "@hypercrawl/registry";
import { TemplateSchema } from "@hypercrawl/shared";
import type { AgentResult, TranscriptStep, ToolCall, GuardDecision } from "./types.js";
import { deriveTemplate, learnFromRun } from "./learn.js";

const ALLOW: GuardDecision = { allow: true };
const FIXED = new Date("2026-03-01T12:00:00.000Z");
const now = () => FIXED;

let toolSeq = 0;
function step(
  index: number,
  calls: Array<{ call: ToolCall; guard?: GuardDecision; error?: string; text?: string }>,
): TranscriptStep {
  return {
    index,
    turn: {
      text: "",
      toolCalls: calls.map((c) => c.call),
      stopReason: "tool_use",
      usdCost: 0.001,
    },
    results: calls.map((c) => ({
      toolCall: c.call,
      guard: c.guard ?? ALLOW,
      driver: c.error ? undefined : { text: c.text ?? "ok" },
      error: c.error,
    })),
  };
}

function tc(name: ToolCall["name"], input: unknown): ToolCall {
  return { id: `t${toolSeq++}`, name, input };
}

/**
 * A successful run on example.com: navigate -> read_page -> type into a search
 * field (ref) -> click a result (role+text) -> finish.
 */
function fixtureResult(): AgentResult {
  return {
    data: { ok: true, title: "Result" },
    stoppedReason: "finished",
    finalUrl: "https://example.com/search?q=widgets",
    finalMarkdown: "# Result\n\nwidgets found",
    steps: 4,
    usdSpent: 0.004,
    transcript: [
      step(1, [
        { call: tc("navigate", { url: "https://example.com" }), text: "navigated" },
      ]),
      step(2, [{ call: tc("read_page", {}), text: "snapshot" }]),
      step(3, [
        {
          call: tc("type", {
            text: "widgets",
            ref: "e7",
            selector: "input#q",
            role: "textbox",
            submit: true,
          }),
        },
      ]),
      step(4, [
        { call: tc("click", { ref: "e12", role: "link", text: "First result" }) },
        { call: tc("finish", { data: { ok: true }, summary: "done" }) },
      ]),
    ],
  };
}

describe("deriveTemplate", () => {
  it("keys the template by the final URL's host", () => {
    const t = deriveTemplate(fixtureResult(), "find widgets", now);
    expect(t.domain).toBe("example.com");
    expect(TemplateSchema.safeParse(t).success).toBe(true);
  });

  it("uses the injected clock for deterministic timestamps", () => {
    const t = deriveTemplate(fixtureResult(), "find widgets", now);
    expect(t.created_at).toBe(FIXED.toISOString());
    expect(t.updated_at).toBe(FIXED.toISOString());
  });

  it("distills the allowed, executed action sequence in order (navigate/type/click)", () => {
    const t = deriveTemplate(fixtureResult(), "find widgets", now);
    const kinds = t.tools.map((td) => td._ghost_meta.type);
    // navigate -> read_page(extract) -> type(fill) -> click ; finish is dropped
    expect(kinds).toEqual(["navigate", "extract", "fill", "click"]);
  });

  it("captures a concrete selector for targeted actions (ref/selector/role+text)", () => {
    const t = deriveTemplate(fixtureResult(), "find widgets", now);
    const fill = t.tools.find((td) => td._ghost_meta.type === "fill");
    expect(fill).toBeDefined();
    const meta = fill!._ghost_meta;
    if (!("selectors" in meta)) throw new Error("expected selectors meta for fill tool");
    const sel = meta.selectors;
    // there must be at least one named selector set with a non-empty primary selector
    const sets = Object.values(sel);
    expect(sets.length).toBeGreaterThan(0);
    expect(sets[0]!.primary.selector.length).toBeGreaterThan(0);
  });

  it("drops the finish call (not a replayable browser action)", () => {
    const t = deriveTemplate(fixtureResult(), "find widgets", now);
    // 5 raw calls (navigate/read_page/type/click/finish) -> 4 replayable tools
    expect(t.tools).toHaveLength(4);
  });

  it("skips refused (guard-denied) and errored calls", () => {
    const r = fixtureResult();
    // poison: a denied navigate and an errored click should not appear
    r.transcript.push(
      step(5, [
        {
          call: tc("navigate", { url: "https://evil.com" }),
          guard: { allow: false, reason: "off allowlist" },
        },
      ]),
      step(6, [{ call: tc("click", { ref: "e99" }), error: "element not found" }]),
    );
    const t = deriveTemplate(r, "find widgets", now);
    // still only the 4 good replayable tools
    expect(t.tools).toHaveLength(4);
  });

  it("encodes the goal in the url_pattern key so distinct goals don't collide", () => {
    const a = deriveTemplate(fixtureResult(), "find widgets", now);
    const b = deriveTemplate(fixtureResult(), "find gadgets", now);
    expect(a.url_pattern).not.toBe(b.url_pattern);
  });

  it("throws when the run did not finish successfully", () => {
    const r = fixtureResult();
    r.stoppedReason = "max_steps";
    expect(() => deriveTemplate(r, "find widgets", now)).toThrow();
  });
});

const dir = mkdtempSync(join(tmpdir(), "hc-learn-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("learnFromRun", () => {
  it("upserts a replayable-shaped Template into the Registry, keyed by host", () => {
    const reg = new Registry(openDb(join(dir, "learn-a.db")));
    const t = learnFromRun(reg, fixtureResult(), "find widgets", now);

    const got = reg.get(t.domain, t.url_pattern);
    expect(got).not.toBeNull();
    expect(got!.domain).toBe("example.com");
    // round-trips through JSON + the frozen TemplateSchema
    expect(TemplateSchema.safeParse(got).success).toBe(true);
    // replayable: the concrete action sequence survived the registry round-trip
    expect(got!.tools.map((td) => td._ghost_meta.type)).toEqual([
      "navigate",
      "extract",
      "fill",
      "click",
    ]);
  });

  it("is found via findByDomain and re-upsert bumps the version (idempotent key)", () => {
    const reg = new Registry(openDb(join(dir, "learn-b.db")));
    const first = learnFromRun(reg, fixtureResult(), "find widgets", now);
    const later = () => new Date("2026-03-02T12:00:00.000Z");
    const second = learnFromRun(reg, fixtureResult(), "find widgets", later);

    expect(reg.findByDomain("example.com")).toHaveLength(1);
    expect(second.version).toBe(first.version + 1);
    expect(reg.get(second.domain, second.url_pattern)?.version).toBe(second.version);
  });
});
