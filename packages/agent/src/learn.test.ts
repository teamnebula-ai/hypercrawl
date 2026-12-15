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

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Registry } from "@hypercrawl/registry";
import {
  startRegistryTestDb,
  stopRegistryTestDb,
  hasContainerRuntime,
  type RegistryTestEnv,
} from "@hypercrawl/registry/test-helpers";
import { TemplateSchema } from "@hypercrawl/shared";
import type { AgentResult, TranscriptStep, ToolCall, GuardDecision } from "@hypercrawl/browser";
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

  it("never bakes a role-only type's typed VALUE into a name= locator (it's the value, not the field name)", () => {
    // The common "type the search term into the textbox" shape: the model targets
    // by role only (no ref/selector). `text` is the value being ENTERED, not the
    // textbox's accessible name, so the learned selector must be a plain `role=`
    // locator — `role=textbox[name="widgets"]` would look for a textbox literally
    // NAMED "widgets" and never replay.
    const r: AgentResult = {
      data: { ok: true },
      stoppedReason: "finished",
      finalUrl: "https://example.com/search?q=widgets",
      finalMarkdown: "ok",
      steps: 2,
      usdSpent: 0.001,
      transcript: [
        step(1, [{ call: tc("navigate", { url: "https://example.com" }), text: "navigated" }]),
        step(2, [{ call: tc("type", { text: "widgets", role: "textbox", submit: true }) }]),
      ],
    };
    const t = deriveTemplate(r, "find widgets", now);
    const fill = t.tools.find((td) => td._ghost_meta.type === "fill")!;
    const meta = fill._ghost_meta;
    if (!("selectors" in meta)) throw new Error("expected selectors meta for fill tool");
    const set = Object.values(meta.selectors)[0]!;
    expect(set.primary.selector).toBe("role=textbox");
    // the typed value must not leak into ANY learned selector for this field
    const all = [set.primary, ...set.fallbacks].map((s) => s.selector);
    expect(all.some((s) => s.includes("widgets"))).toBe(false);
  });

  it("keeps the typed value out of fill FALLBACKS too (ref primary, plain role fallback)", () => {
    // The fixture's type carries selector + ref + role + text. The explicit CSS
    // selector wins as primary, but the role/text fallback must still be a plain
    // `role=textbox` — not `role=textbox[name="widgets"]`.
    const t = deriveTemplate(fixtureResult(), "find widgets", now);
    const fill = t.tools.find((td) => td._ghost_meta.type === "fill")!;
    const meta = fill._ghost_meta;
    if (!("selectors" in meta)) throw new Error("expected selectors meta for fill tool");
    const set = Object.values(meta.selectors)[0]!;
    const all = [set.primary, ...set.fallbacks].map((s) => s.selector);
    expect(all).toContain("role=textbox");
    expect(all.some((s) => s.includes('name="widgets"'))).toBe(false);
  });

  it("still uses role+text as a name locator for CLICK (where text IS a locator)", () => {
    // Click is unaffected: for a click, role+text is a legitimate accessible-name
    // locator and must be preserved.
    const t = deriveTemplate(fixtureResult(), "find widgets", now);
    const click = t.tools.find((td) => td._ghost_meta.type === "click")!;
    const meta = click._ghost_meta;
    if (!("selectors" in meta)) throw new Error("expected selectors meta for click tool");
    const all = Object.values(meta.selectors).flatMap((s) => [s.primary, ...s.fallbacks].map((x) => x.selector));
    expect(all).toContain('role=link[name="First result"]');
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

  it("slugifies a long punctuation-heavy goal in one pass", () => {
    const template = deriveTemplate(
      fixtureResult(),
      `${"-".repeat(100_000)}find widgets${"-".repeat(100_000)}`,
      now
    );
    expect(template.url_pattern).toContain("find-widgets");
  });

  it("throws when the run did not finish successfully", () => {
    const r = fixtureResult();
    r.stoppedReason = "max_steps";
    expect(() => deriveTemplate(r, "find widgets", now)).toThrow();
  });
});

// Each test uses its own tenant so findByDomain row counts are unambiguous.
// learnFromRun writes to Postgres (testcontainers); skip where no container
// runtime is reachable. deriveTemplate above is a pure transform and still runs.
const RUN = hasContainerRuntime();
let env: RegistryTestEnv;
let reg: Registry;

if (RUN) {
  beforeAll(async () => {
    env = await startRegistryTestDb(["learn-a", "learn-b"]);
    reg = new Registry(env.db);
  }, 180_000);

  afterAll(async () => {
    await stopRegistryTestDb(env);
  });
}

describe.skipIf(!RUN)("learnFromRun", () => {
  it("upserts a replayable-shaped Template into the Registry, keyed by host", async () => {
    const t = await learnFromRun(reg, "learn-a", fixtureResult(), "find widgets", now);

    const got = await reg.get("learn-a", t.domain, t.url_pattern);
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

  it("is found via findByDomain and re-upsert bumps the version (idempotent key)", async () => {
    const first = await learnFromRun(reg, "learn-b", fixtureResult(), "find widgets", now);
    const later = () => new Date("2026-03-02T12:00:00.000Z");
    const second = await learnFromRun(reg, "learn-b", fixtureResult(), "find widgets", later);

    // both learns share the same host+goal key -> one row, version bumped.
    expect(await reg.findByDomain("learn-b", "example.com")).toHaveLength(1);
    expect(second.version).toBe(first.version + 1);
    expect((await reg.get("learn-b", second.domain, second.url_pattern))?.version).toBe(second.version);
  });
});
