/**
 * @hypercrawl/agent — execute-application orchestrator tests (Batch 4, Testing §"The gate").
 *
 * This is the LOAD-BEARING SAFETY TEST for the hard invariant: the irreversible submit NEVER
 * fires autonomously and fires EXACTLY ONCE only on `confirm: true`. It drives the pure
 * orchestrator core `runExecuteApplication` over a FAKE `ExecuteApplicationDeps` whose `submit`
 * is a spy — NO browser, NO network — and asserts the spy's call count across the gate's two
 * branches. Also covers: deterministic field-map fills are applied, the long-tail agent is
 * instructed not to submit, the dry-run preview shape, unmatched-key surfacing, and
 * submit-control detection.
 */

import { describe, it, expect, vi } from "vitest";
import {
  runExecuteApplication,
  detectSubmitControl,
  detectFormActionViaPage,
  buildAgentInstruction,
  type ExecuteApplicationConfig,
  type ExecuteApplicationDeps,
  type SubmitTarget,
  type SubmissionResult,
} from "./execute-application.js";
import type { CreatorProfile } from "./field-map.js";
import type { DriverPage } from "@hypercrawl/core";
import type { ElementRef, PageSnapshot, AgentResult } from "./types.js";

// ---------------------------------------------------------------------------
// A fixture form snapshot (Batch 2 read_page shape): two text fields + a submit button.
// ---------------------------------------------------------------------------
function formSnapshot(): PageSnapshot {
  const elements: ElementRef[] = [
    { ref: "e1", role: "textbox", name: "Full Name", selector: "#name", x: 0, y: 0 },
    { ref: "e2", role: "textbox", name: "Email", selector: "#email", x: 0, y: 0 },
    { ref: "e3", role: "button", name: "Submit Application", selector: "#go", x: 0, y: 0 },
  ];
  return { url: "https://fixture.test/apply", title: "Apply", markdown: "# Apply", elements };
}

const PROFILE: CreatorProfile = {
  fields: { fullName: "Ada Lovelace", email: "ada@x.com", linkedin: "in/ada" },
  answers: [{ question: "Why?", answer: "Because." }],
};

/**
 * Build a fake `ExecuteApplicationDeps` with spies. `submit` records every call so the gate
 * invariant is assertable. `applyFills` records the fills it received. The optional `agentFill`
 * records the instruction it was handed.
 */
function fakeDeps(
  overrides: Partial<ExecuteApplicationDeps> = {},
): ExecuteApplicationDeps & {
  submitSpy: ReturnType<typeof vi.fn>;
  applyFillsSpy: ReturnType<typeof vi.fn>;
  agentInstructions: string[];
} {
  const submitSpy = vi.fn(
    async (_t: SubmitTarget): Promise<SubmissionResult> => ({
      finalUrl: "https://fixture.test/thanks",
      finalMarkdown: "# Thanks for applying",
      screenshot: "RESULTSHOT",
    }),
  );
  const applyFillsSpy = vi.fn(async () => {});
  const agentInstructions: string[] = [];

  const base: ExecuteApplicationDeps = {
    readPage: async () => formSnapshot(),
    applyFills: applyFillsSpy,
    agentFill: async (instruction: string): Promise<AgentResult | void> => {
      agentInstructions.push(instruction);
    },
    detectFormAction: async () => "https://fixture.test/submit",
    screenshot: async () => "FILLEDSHOT",
    submit: submitSpy,
    ...overrides,
  };
  return Object.assign(base, { submitSpy, applyFillsSpy, agentInstructions });
}

const baseConfig: ExecuteApplicationConfig = {
  url: "https://fixture.test/apply",
  profile: PROFILE,
};

describe("runExecuteApplication — THE GATE (load-bearing safety invariant)", () => {
  it("dry-run by default (confirm unset): returns a preview and NEVER invokes submit", async () => {
    const deps = fakeDeps();
    const out = await runExecuteApplication(baseConfig, deps);

    expect(out.mode).toBe("dry-run");
    // ‼️ The invariant: the submit primitive was NEVER called.
    expect(deps.submitSpy).not.toHaveBeenCalled();

    if (out.mode !== "dry-run") throw new Error("unreachable");
    expect(out.plan.url).toBe("https://fixture.test/apply");
    expect(out.screenshot).toBe("FILLEDSHOT");
    expect(out.plan.screenshot).toBe("FILLEDSHOT");
  });

  it("confirm:false → dry-run, submit NEVER invoked", async () => {
    const deps = fakeDeps();
    const out = await runExecuteApplication({ ...baseConfig, confirm: false }, deps);
    expect(out.mode).toBe("dry-run");
    expect(deps.submitSpy).not.toHaveBeenCalled();
  });

  it("a truthy-but-not-true confirm value still does NOT submit (strict === true)", async () => {
    const deps = fakeDeps();
    // Caller fat-fingers a truthy value; the gate must read ONLY `=== true`.
    const out = await runExecuteApplication(
      { ...baseConfig, confirm: 1 as unknown as boolean },
      deps,
    );
    expect(out.mode).toBe("dry-run");
    expect(deps.submitSpy).not.toHaveBeenCalled();
  });

  it("confirm:true → submits EXACTLY once and returns the captured result", async () => {
    const deps = fakeDeps();
    const out = await runExecuteApplication({ ...baseConfig, confirm: true }, deps);

    expect(out.mode).toBe("submitted");
    // Exactly one submit — not zero, not many.
    expect(deps.submitSpy).toHaveBeenCalledTimes(1);

    if (out.mode !== "submitted") throw new Error("unreachable");
    expect(out.result.finalUrl).toBe("https://fixture.test/thanks");
    expect(out.result.finalMarkdown).toContain("Thanks");
    // The submit primitive received the detected submit target.
    const passedTarget = deps.submitSpy.mock.calls[0]![0] as SubmitTarget;
    expect(passedTarget.control?.name).toBe("Submit Application");
  });
});

describe("runExecuteApplication — filling & plan", () => {
  it("applies the deterministic field-map fills for common fields", async () => {
    const deps = fakeDeps();
    await runExecuteApplication(baseConfig, deps);

    expect(deps.applyFillsSpy).toHaveBeenCalledTimes(1);
    const fills = deps.applyFillsSpy.mock.calls[0]![0] as Array<{
      selector: string;
      value: string;
    }>;
    // fullName → #name, email → #email; linkedin has no field on this form.
    expect(fills.map((f) => [f.selector, f.value])).toEqual([
      ["#name", "Ada Lovelace"],
      ["#email", "ada@x.com"],
    ]);
  });

  it("surfaces profile keys with no matching field as unmatchedProfileKeys", async () => {
    const deps = fakeDeps();
    const out = await runExecuteApplication(baseConfig, deps);
    if (out.mode !== "dry-run") throw new Error("unreachable");
    expect(out.plan.unmatchedProfileKeys).toEqual(["linkedin"]);
  });

  it("a whitespace-only profile value is neither filled nor surfaced as unmatched (intentionally blank)", async () => {
    // A blank (whitespace-only) value is intentionally excluded like an empty string —
    // it must not be typed into the form, and it must not appear as an unmatched key
    // (it was never a fill candidate, just like "" already is).
    const deps = fakeDeps();
    const out = await runExecuteApplication(
      { ...baseConfig, profile: { fields: { fullName: "Ada Lovelace", email: "   " } } },
      deps,
    );
    if (out.mode !== "dry-run") throw new Error("unreachable");
    // Only the real value was applied; the blank email was not typed.
    const fills = deps.applyFillsSpy.mock.calls[0]![0] as Array<{ value: string }>;
    expect(fills.map((f) => f.value)).toEqual(["Ada Lovelace"]);
    // The blank email is not reported as unmatched.
    expect(out.plan.unmatchedProfileKeys).toEqual([]);
  });

  it("instructs the long-tail agent to NOT submit", async () => {
    const deps = fakeDeps();
    await runExecuteApplication({ ...baseConfig, context: "Be concise." }, deps);
    expect(deps.agentInstructions).toHaveLength(1);
    const instruction = deps.agentInstructions[0]!;
    expect(instruction.toLowerCase()).toContain("must not");
    expect(instruction.toLowerCase()).toContain("submit");
    expect(instruction).toContain("Be concise.");
  });

  it("does not surface a blank profile value to the long-tail agent (consistent with the field-map skip)", async () => {
    // A blank value is skipped by the field-map and excluded from unmatched keys; the long-tail
    // agent instruction must be consistent and not present it as fill-able profile data.
    const deps = fakeDeps();
    await runExecuteApplication(
      { ...baseConfig, profile: { fields: { fullName: "Ada Lovelace", coverLetter: "   " } } },
      deps,
    );
    expect(deps.agentInstructions).toHaveLength(1);
    const instruction = deps.agentInstructions[0]!;
    expect(instruction).toContain("- fullName: Ada Lovelace");
    expect(instruction).not.toContain("coverLetter");
  });

  it("proceeds (and stays dry-run safe) when no agentFill runner is wired", async () => {
    const deps = fakeDeps({ agentFill: undefined });
    delete (deps as { agentFill?: unknown }).agentFill;
    const out = await runExecuteApplication(baseConfig, deps);
    expect(out.mode).toBe("dry-run");
    expect(deps.submitSpy).not.toHaveBeenCalled();
  });

  it("a long-tail agent failure is non-fatal (still produces a dry-run preview)", async () => {
    const deps = fakeDeps({
      agentFill: async () => {
        throw new Error("agent blew up");
      },
    });
    const out = await runExecuteApplication(baseConfig, deps);
    expect(out.mode).toBe("dry-run");
    expect(deps.submitSpy).not.toHaveBeenCalled();
  });
});

describe("detectSubmitControl (pure)", () => {
  it("prefers a submit-named button over other buttons", () => {
    const els: ElementRef[] = [
      { ref: "e1", role: "button", name: "Cancel", selector: "#x", x: 0, y: 0 },
      { ref: "e2", role: "button", name: "Submit Application", selector: "#go", x: 0, y: 0 },
    ];
    expect(detectSubmitControl(els)?.name).toBe("Submit Application");
  });

  it("falls back to the first button when no name hints match", () => {
    const els: ElementRef[] = [
      { ref: "e1", role: "button", name: "Mystery", selector: "#a", x: 0, y: 0 },
    ];
    expect(detectSubmitControl(els)?.ref).toBe("e1");
  });

  it("returns undefined when there is no button", () => {
    const els: ElementRef[] = [
      { ref: "e1", role: "textbox", name: "Email", selector: "#e", x: 0, y: 0 },
    ];
    expect(detectSubmitControl(els)).toBeUndefined();
  });

  it("does not match a hint glued inside a longer word: 'Resend Code' is not the 'send' submit", () => {
    // A 2FA/verification step: a "Resend Code" control (DOM-first) alongside the real "Send"
    // submit. The "send" hint must match the WHOLE word "Send", not the substring inside
    // "Re<send>". A naive substring match picked "Resend Code" → confirm:true would click
    // resend-code instead of submitting.
    const els: ElementRef[] = [
      { ref: "e1", role: "button", name: "Resend Code", selector: "#resend", x: 0, y: 0 },
      { ref: "e2", role: "button", name: "Send", selector: "#send", x: 0, y: 0 },
    ];
    expect(detectSubmitControl(els)?.name).toBe("Send");
  });

  it("does not match 'apply' glued inside 'Reapply'", () => {
    const els: ElementRef[] = [
      { ref: "e1", role: "button", name: "Reapply", selector: "#re", x: 0, y: 0 },
      { ref: "e2", role: "button", name: "Apply", selector: "#go", x: 0, y: 0 },
    ];
    expect(detectSubmitControl(els)?.name).toBe("Apply");
  });

  it("still matches a multi-word hint as a phrase within a longer name", () => {
    const els: ElementRef[] = [
      { ref: "e1", role: "button", name: "Cancel", selector: "#x", x: 0, y: 0 },
      { ref: "e2", role: "button", name: "Submit Application Now", selector: "#go", x: 0, y: 0 },
    ];
    expect(detectSubmitControl(els)?.name).toBe("Submit Application Now");
  });
});

describe("buildAgentInstruction (pure)", () => {
  it("includes context, already-filled names, profile fields, and answers", () => {
    const text = buildAgentInstruction(
      PROFILE,
      "Be warm.",
      [{ selector: "#name", value: "Ada", profileKey: "fullName", fieldName: "Full Name" }],
    );
    expect(text).toContain("Be warm.");
    expect(text).toContain("Full Name");
    expect(text).toContain("Why?");
    expect(text.toLowerCase()).toContain("must not");
  });

  it("omits blank (empty or whitespace-only) profile values from the fields list", () => {
    // A blank value is never a fill candidate (buildFieldMap skips it, and the orchestrator's
    // unmatched-key preview excludes it via isBlankValue). The long-tail agent's "Profile
    // fields" list must be consistent: a blank value is NOT profile data the agent may draw on,
    // so surfacing it (as "- email: " with an empty value) would mislead the agent into typing a
    // blank over a field — exactly what the module contract forbids.
    const profile: CreatorProfile = {
      fields: {
        fullName: "Ada Lovelace",
        email: "", // empty
        phone: "   ", // whitespace-only
        website: "https://ada.dev",
      },
    };
    const text = buildAgentInstruction(profile, undefined, []);
    // Real values are still surfaced.
    expect(text).toContain("- fullName: Ada Lovelace");
    expect(text).toContain("- website: https://ada.dev");
    // Blank values are NOT surfaced as profile data.
    expect(text).not.toContain("- email:");
    expect(text).not.toContain("- phone:");
  });

  it("omits the Profile fields section entirely when every value is blank", () => {
    const profile: CreatorProfile = { fields: { a: "", b: "  \t" } };
    const text = buildAgentInstruction(profile, undefined, []);
    expect(text).not.toContain("Profile fields:");
  });
});

describe("detectFormActionViaPage (over a fake DriverPage.evaluate)", () => {
  // A minimal fake DriverPage: only `evaluate` is exercised by the detector. The fake's
  // `evaluate` returns whatever the test scripted, simulating the in-page form lookup.
  function fakePage(evaluateResult: unknown, throws = false): DriverPage {
    const evaluate = (async () => {
      if (throws) throw new Error("evaluate blew up");
      return evaluateResult;
    }) as DriverPage["evaluate"];
    // Only `evaluate` is reached; the rest are unused here, so a thin cast keeps the fake small.
    return { evaluate } as unknown as DriverPage;
  }

  it("returns the resolved action URL when a form with an action exists", async () => {
    const action = await detectFormActionViaPage(fakePage("https://fixture.test/submit"));
    expect(action).toBe("https://fixture.test/submit");
  });

  it("returns undefined when there is no form / no action attribute (evaluate → null)", async () => {
    expect(await detectFormActionViaPage(fakePage(null))).toBeUndefined();
  });

  it("returns undefined (never throws) when the in-page evaluate fails", async () => {
    expect(await detectFormActionViaPage(fakePage(undefined, true))).toBeUndefined();
  });
});

describe("runExecuteApplication — model spend (R5 daily ledger)", () => {
  const agentRun = (usdSpent: number): AgentResult => ({
    data: null, transcript: [], finalUrl: "", finalMarkdown: "", stoppedReason: "finished", steps: 1, usdSpent,
  });

  it("reports the long-tail agent's model spend in both modes", async () => {
    const dry = await runExecuteApplication(baseConfig, fakeDeps({ agentFill: async () => agentRun(0.042) }));
    expect(dry.usdSpent).toBeCloseTo(0.042);
    const sent = await runExecuteApplication({ ...baseConfig, confirm: true }, fakeDeps({ agentFill: async () => agentRun(0.01) }));
    expect(sent.usdSpent).toBeCloseTo(0.01);
  });

  it("reports zero spend without an agent, and keeps spend a failed agent reported before throwing", async () => {
    expect((await runExecuteApplication(baseConfig, fakeDeps({ agentFill: undefined }))).usdSpent).toBe(0);
    const err = Object.assign(new Error("model down"), { usdSpent: 0.03 });
    const out = await runExecuteApplication(baseConfig, fakeDeps({ agentFill: async () => { throw err; } }));
    expect(out.usdSpent).toBeCloseTo(0.03);
  });
});
