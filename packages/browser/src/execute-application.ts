/**
 * @hypercrawl/agent — execute-application.ts (Batch 4, Architecture §Flow + §"HARD SAFETY
 * INVARIANT").
 *
 * The end-to-end "execute application" ORCHESTRATOR: open a target form (optionally with the
 * creator's authed session), fill it from a `CreatorProfile` (deterministic field-map for
 * common fields + the existing DOM/vision agent for the long tail, guided by `context`),
 * build a SUBMISSION PLAN (filled-field summary + screenshot + detected submit control/action),
 * and then — and only then — hit the GATE:
 *
 *   ‼️ HARD SAFETY INVARIANT (non-negotiable, the load-bearing element of this file):
 *   The actual, irreversible submit NEVER fires autonomously. It fires ONLY when the caller
 *   passes `confirm: true` explicitly on THIS call.
 *     - `confirm !== true`  → DRY-RUN: return the preview (plan + screenshot). The submit
 *       primitive (`deps.submit`) is NEVER invoked. There is NO env var, default, or heuristic
 *       that can flip this — the gate reads ONLY `config.confirm === true`.
 *     - `confirm === true`  → LIVE: invoke the submit primitive EXACTLY once, wait for the
 *       result, and return `{ mode: "submitted", plan, result }`.
 *   The submit primitive is a SINGLE isolatable call (`deps.submit`) so the gate test can
 *   assert it is never invoked in dry-run and invoked exactly once with confirm:true. No other
 *   code path in this module performs the submit click.
 *
 * The agent itself (DOM driver loop, vision loop) is UNCHANGED — this is a thin orchestration
 * layer on top of Batches 1–3 plus the field-map and the gate. The browser-touching glue
 * (open page on the selected backend, wrap a driver, run the agent, click the detected submit
 * control) lives behind an injectable `deps` seam so the orchestrator core is unit-testable
 * with fakes and NO browser/network — exactly how the gate test exercises the invariant.
 */

import type { StorageState, BackendId, DriverPage } from "@hypercrawl/core";
import { buildFieldMap, isBlankValue, type CreatorProfile, type FieldFill } from "./field-map.js";
import type { PageDriver, PageSnapshot, ElementRef, AgentResult } from "./types.js";

export type { CreatorProfile } from "./field-map.js";

// ---------------------------------------------------------------------------
// Public config / result types
// ---------------------------------------------------------------------------

/**
 * Caller-supplied configuration for one application run. Mirrors the spec's
 * `ExecuteApplicationConfig`. The engine selection (`backend`/`headless`/`driver`/
 * `storageState`) threads straight into Batches 1–3; `confirm` is the gate.
 */
export interface ExecuteApplicationConfig {
  /** Target application/form URL to open and fill. */
  url: string;
  /** The creator's structured profile the form is filled from. */
  profile: CreatorProfile;
  /** Per-application extra context/instructions handed to the agent for the long tail. */
  context?: string;
  /**
   * THE GATE. `dry-run` (the default, `confirm` unset/false) fills + returns a preview and
   * NEVER submits; `confirm === true` is the ONLY way a real submit fires. There is no env
   * var / heuristic override (see the module invariant).
   */
  confirm?: boolean;
  /** Engine selection from Batches 1–3. Default "playwright". */
  backend?: BackendId;
  /** Run headless. Default true. */
  headless?: boolean;
  /** Driving modality for the long-tail fill: "dom" (default) or "vision". */
  driver?: "dom" | "vision";
  /** Authed session for logged-in application portals (encrypted session store). */
  storageState?: StorageState;
  /** Bound the agent work (model turns). */
  maxSteps?: number;
  /** Bound vision-driver model spend (USD). Vision driver only. */
  maxUsd?: number;
}

/**
 * The detected submit target for the form — the control the gate would click on confirm. Both
 * fields are best-effort: `control` is the interactive element we'd click; `action` is the
 * form's `action` URL when discoverable. Either may be absent on exotic forms; an absent
 * `control` surfaces in the dry-run preview so the caller knows the submit boundary couldn't
 * be located before confirming.
 */
export interface SubmitTarget {
  /** The submit control we'd click (its ref/selector/name), if one was detected. */
  control?: { ref: string; selector?: string; name: string };
  /** The form's `action` URL, if discoverable. */
  action?: string;
}

/**
 * The submission plan: what WOULD be (dry-run) or WAS (submitted) sent. Returned in both modes
 * so the caller can review exactly what the run did before/after confirming.
 */
export interface SubmissionPlan {
  /** The page URL the form was filled on. */
  url: string;
  /** The deterministic field-map fills that were applied (common fields). */
  filledFields: FieldFill[];
  /**
   * Profile keys that did NOT match any field on the page (left unfilled). Surfaced so the
   * caller can resolve a missing required field before confirming, per the spec's risk note.
   */
  unmatchedProfileKeys: string[];
  /** The detected submit control + form action. */
  submitTarget: SubmitTarget;
  /** A base64 PNG (no data: prefix) of the filled form, for the caller to eyeball. */
  screenshot: string;
}

/** The captured outcome of a real submission (confirm:true path only). */
export interface SubmissionResult {
  /** The page URL after the submit settled (post-navigation / confirmation page). */
  finalUrl: string;
  /** Markdown of the result page (confirmation text, etc.), via the driver's read_page. */
  finalMarkdown: string;
  /** A base64 PNG of the result page. */
  screenshot: string;
}

/** Dry-run outcome: the preview, no submission performed. */
export interface DryRunOutcome {
  mode: "dry-run";
  /** Model USD the long-tail agent spent (0 without one); feeds the daily spend ledger. */
  usdSpent?: number;
  plan: SubmissionPlan;
  /** The filled-form screenshot, also surfaced top-level for convenience (== plan.screenshot). */
  screenshot: string;
}

/** Submitted outcome: the plan plus the captured result of the real submission. */
export interface SubmittedOutcome {
  mode: "submitted";
  /** Model USD the long-tail agent spent (0 without one); feeds the daily spend ledger. */
  usdSpent?: number;
  plan: SubmissionPlan;
  result: SubmissionResult;
}

export type ExecuteApplicationResult = DryRunOutcome | SubmittedOutcome;

// ---------------------------------------------------------------------------
// Injectable orchestration seam (DI — no globals; the core is pure over it)
// ---------------------------------------------------------------------------

/**
 * The browser-touching surface the orchestrator core drives. The REAL implementation (built
 * by `executeApplication` below from `withDrivablePage` + a driver) opens a page on the
 * selected backend, fills via the agent, detects the submit control, and (only when the gate
 * permits) clicks it. Tests inject a fake to exercise the gate with no browser/network.
 *
 * CRUCIAL: `submit` is the SINGLE isolatable primitive that performs the irreversible click.
 * The gate calls it iff `confirm === true`; the gate test asserts call-count 0 in dry-run and
 * 1 with confirm. Nothing else here clicks submit.
 */
export interface ExecuteApplicationDeps {
  /**
   * Read the current page's interactive-element snapshot (Batch 2 `read_page`). Used by the
   * deterministic field-map and by submit-target detection.
   */
  readPage(): Promise<PageSnapshot>;
  /** Apply the deterministic field-map fills (type each value into its selector). */
  applyFills(fills: FieldFill[]): Promise<void>;
  /**
   * Run the existing agent over the page for the LONG TAIL (non-standard questions the
   * field-map didn't cover), guided by the assembled instruction text. Optional: when absent
   * (or it returns nothing useful) the run proceeds with just the deterministic fills. The
   * agent is the Batch 2 DOM loop or the Batch 3 vision loop, selected by the caller.
   */
  agentFill?: (instruction: string) => Promise<AgentResult | void>;
  /** Detect the form's `action` URL on the current page (best-effort). */
  detectFormAction(): Promise<string | undefined>;
  /** Screenshot the current page (base64 PNG, no data: prefix). */
  screenshot(): Promise<string>;
  /**
   * THE submit primitive — the ONLY call that performs the irreversible submit. Clicks the
   * detected submit control, waits for the result to settle, and returns the captured result
   * page. Invoked by the gate ONLY when `confirm === true`. A single isolatable call so the
   * gate test can assert it is never invoked in dry-run.
   */
  submit(target: SubmitTarget): Promise<SubmissionResult>;
}

// ---------------------------------------------------------------------------
// Pure helpers (submit-target detection, instruction assembly) — no browser
// ---------------------------------------------------------------------------

/** Submit-ish accessible-name tokens, in rough priority order (most specific first). */
const SUBMIT_NAME_HINTS = [
  "submit application",
  "submit",
  "apply now",
  "apply",
  "send application",
  "send",
  "finish",
  "continue",
];

/** Escape a string for safe literal use inside a RegExp. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Whole-word(/phrase) hint match: the hint must appear as a complete word or phrase in the
 * accessible name, not as a substring glued inside a longer word. This is what distinguishes a
 * real "Send"/"Apply" submit from an unrelated "Resend code"/"Reapply" control — a naive
 * `includes` substring match treated "re<send>"/"re<apply>" as a submit hit and would click the
 * wrong (often irreversible) button on confirm:true. Hints may be multi-word ("submit
 * application"); `\b` anchors both ends of the whole phrase so it still matches inside a longer
 * name ("Submit Application Now"), just not inside a longer word.
 */
function nameHasHint(name: string, hint: string): boolean {
  return new RegExp(`\\b${escapeRegExp(hint)}\\b`).test(name);
}

/**
 * Detect the submit control on a snapshot, PURELY (no browser). Strategy:
 *   1. Prefer a `button`-role element whose normalized accessible name contains a submit-ish
 *      hint (most-specific hint first: "submit application" beats a bare "submit" beats
 *      "apply" …). This avoids picking a "Cancel"/"Back"/"Save draft" button.
 *   2. Fall back to the FIRST button-role element if no name hint matched (a single-button
 *      form is almost always its submit).
 *   3. Return `undefined` when no button exists at all — the caller surfaces "no submit
 *      control detected" in the preview (and a confirm:true run refuses rather than guessing).
 * Exported for direct unit testing.
 */
export function detectSubmitControl(snapshot: ElementRef[]): SubmitTarget["control"] | undefined {
  const buttons = snapshot.filter((el) => el.role === "button");
  if (buttons.length === 0) return undefined;

  const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, " ").trim();

  for (const hint of SUBMIT_NAME_HINTS) {
    const hit = buttons.find((b) => nameHasHint(norm(b.name), hint));
    if (hit) {
      return {
        ref: hit.ref,
        ...(hit.selector !== undefined ? { selector: hit.selector } : {}),
        name: hit.name,
      };
    }
  }
  // No name hint matched: a single-button form's button is its submit. With multiple unlabelled
  // buttons we still take the first (DOM order), which is the conventional primary action; the
  // caller reviews the chosen control in the dry-run preview before confirming.
  const first = buttons[0]!;
  return {
    ref: first.ref,
    ...(first.selector !== undefined ? { selector: first.selector } : {}),
    name: first.name,
  };
}

/**
 * Assemble the natural-language instruction the agent gets for the LONG TAIL. It tells the
 * agent: the common fields are already filled (so it doesn't re-fill them), what context the
 * caller supplied, the remaining profile data + free-form answers it may draw on, and the hard
 * rule that it must NOT submit the form (the gate owns submission). Pure string assembly.
 */
export function buildAgentInstruction(
  profile: CreatorProfile,
  context: string | undefined,
  alreadyFilled: FieldFill[],
): string {
  const lines: string[] = [];
  lines.push(
    "You are filling out an application form on the creator's behalf. The common identity " +
      "fields below have ALREADY been filled deterministically — do NOT re-enter them. Fill " +
      "any REMAINING visible fields and free-form questions using the profile data and answers " +
      "provided. Do everything EXCEPT submitting: you MUST NOT click submit / apply / send — " +
      "submission is handled separately after review.",
  );
  if (context && context.trim()) {
    lines.push(`\nApplication context / instructions:\n${context.trim()}`);
  }
  if (alreadyFilled.length) {
    lines.push(
      `\nAlready filled (do not touch): ${alreadyFilled
        .map((f) => `${f.fieldName}`)
        .join(", ")}.`,
    );
  }
  // Blank values (empty OR whitespace-only) are NOT profile data to fill — buildFieldMap skips
  // them and the unmatched-key preview excludes them via the same predicate. Surfacing a blank
  // here (as "- key: " with no value) would mislead the long-tail agent into treating it as
  // fill-able data and typing a blank over a field, exactly what the module contract forbids.
  const fieldEntries = Object.entries(profile.fields).filter(([, v]) => !isBlankValue(v));
  if (fieldEntries.length) {
    lines.push(
      `\nProfile fields:\n${fieldEntries.map(([k, v]) => `- ${k}: ${v}`).join("\n")}`,
    );
  }
  if (profile.answers && profile.answers.length) {
    lines.push(
      `\nPrepared answers for non-standard questions:\n${profile.answers
        .map((a) => `- Q: ${a.question}\n  A: ${a.answer}`)
        .join("\n")}`,
    );
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// The orchestrator core (pure over `deps` — the gate lives here)
// ---------------------------------------------------------------------------

/**
 * The orchestration core, pure over the injected `deps` (no browser/network of its own). This
 * is where the field-map runs, the agent fills the long tail, the plan is built, and — the
 * load-bearing part — THE GATE decides whether to call `deps.submit`. Separated from the
 * browser-wiring `executeApplication` so the gate test drives it with fakes.
 *
 * Flow:
 *   1. read_page → snapshot.
 *   2. Deterministic field-map fills for common fields; apply them. Compute unmatched keys.
 *   3. Long-tail agent fill (if a runner is injected), guided by context + remaining profile.
 *   4. Re-read the page, detect the submit control + form action, screenshot → SubmissionPlan.
 *   5. GATE: confirm !== true → return dry-run preview (submit NEVER called); confirm === true
 *      → call deps.submit EXACTLY once and return the submitted outcome.
 */
/** USD an agent run (or the error it threw) reports, else 0. */
function spentBy(value: unknown): number {
  const usd = (value as { usdSpent?: unknown } | null | undefined)?.usdSpent;
  return typeof usd === "number" && Number.isFinite(usd) && usd > 0 ? usd : 0;
}

export async function runExecuteApplication(
  config: ExecuteApplicationConfig,
  deps: ExecuteApplicationDeps,
): Promise<ExecuteApplicationResult> {
  // 1. Snapshot the empty form.
  const snapshot = await deps.readPage();

  // 2. Deterministic field-map over the common fields, then apply.
  const filledFields = buildFieldMap(snapshot.elements, config.profile);
  if (filledFields.length) {
    await deps.applyFills(filledFields);
  }
  // Profile keys that produced no fill (blank values — empty OR whitespace-only — are
  // intentionally excluded: they were never candidates to fill in the first place, so
  // they must not be surfaced as "unmatched" either. Same predicate buildFieldMap skips on.)
  const filledKeys = new Set(filledFields.map((f) => f.profileKey));
  const unmatchedProfileKeys = Object.entries(config.profile.fields)
    .filter(([k, v]) => !isBlankValue(v) && !filledKeys.has(k))
    .map(([k]) => k);

  // 3. Long-tail fill via the existing agent (when a runner is wired). The agent is told NOT
  //    to submit — the gate owns submission. A failure here is non-fatal: we still produce a
  //    plan from whatever got filled (the dry-run preview surfaces the state for review).
  let usdSpent = 0;
  if (deps.agentFill) {
    const instruction = buildAgentInstruction(config.profile, config.context, filledFields);
    try {
      const run = await deps.agentFill(instruction);
      usdSpent = spentBy(run);
    } catch (error) {
      // Non-fatal: proceed to build the plan from the current page state. Spend the
      // agent reported before failing is still spend.
      usdSpent = spentBy(error);
    }
  }

  // 4. Re-read after filling so the plan reflects the populated form, detect the submit target
  //    and form action, and screenshot the filled form.
  const afterFill = await deps.readPage();
  const control = detectSubmitControl(afterFill.elements);
  const action = await deps.detectFormAction();
  const submitTarget: SubmitTarget = {
    ...(control !== undefined ? { control } : {}),
    ...(action !== undefined ? { action } : {}),
  };
  const screenshot = await deps.screenshot();

  const plan: SubmissionPlan = {
    url: config.url,
    filledFields,
    unmatchedProfileKeys,
    submitTarget,
    screenshot,
  };

  // 5. ‼️ THE GATE. The ONLY branch that performs the irreversible submit. It reads ONLY
  //    `config.confirm === true` — never an env var, default, or heuristic. A non-true confirm
  //    (unset / false / any truthy-but-not-true value) takes the dry-run path and the submit
  //    primitive is NEVER invoked.
  if (config.confirm !== true) {
    return { mode: "dry-run", plan, screenshot, usdSpent };
  }

  // confirm === true: invoke the single submit primitive EXACTLY once and capture the result.
  const result = await deps.submit(submitTarget);
  return { mode: "submitted", plan, result, usdSpent };
}

// ---------------------------------------------------------------------------
// The real, browser-wiring entrypoint
// ---------------------------------------------------------------------------

/**
 * Collaborators the REAL `executeApplication` needs to open a page + drive it. Injectable so
 * the (browser-touching) production path can be swapped wholesale in a higher-level test if
 * needed, while the default wires Batches 1–3. Kept minimal: an opener that returns a live
 * `PageDriver` + a teardown, and optional agent runners for the long tail.
 *
 * NOTE: the gate itself lives in `runExecuteApplication` and is exercised by the gate test
 * over fake `ExecuteApplicationDeps` — this struct is the browser-opening seam ABOVE that.
 */
export interface ExecuteApplicationRuntime {
  /**
   * Open the target page on the selected engine and return a live `PageDriver` (Batch 2/3
   * driver over the chosen backend) plus a `close()` that tears down the page/browser. Must
   * navigate to `config.url` before returning (the driver is then positioned on the form).
   *
   * Optionally return `detectFormAction` — a best-effort detector for the form's `action` URL,
   * built where the opener still has access to the backend-neutral `DriverPage` (which exposes
   * `evaluate`, unlike the action-only `PageDriver`). When provided it is wired into the deps so
   * the submission plan can surface the form action; when omitted the plan's `submitTarget.action`
   * is simply absent (the spec marks it best-effort, and the submit primitive never uses it).
   */
  open(config: ExecuteApplicationConfig): Promise<{
    driver: PageDriver;
    close: () => Promise<void>;
    detectFormAction?: () => Promise<string | undefined>;
  }>;
  /**
   * Build the long-tail agent runner over the open driver, given the config (so it can pick
   * the DOM vs vision loop and honor maxSteps/maxUsd). Optional — when omitted, only the
   * deterministic field-map fills are applied (still a valid run; the preview shows what was
   * filled). Returns `undefined` to skip the agent step.
   */
  buildAgentFill?: (
    config: ExecuteApplicationConfig,
    driver: PageDriver,
  ) => ((instruction: string) => Promise<AgentResult | void>) | undefined;
}

/**
 * Detect a form's `action` URL on the current page via a string-bodied evaluate over a
 * backend-neutral `DriverPage` (works identically on Playwright and Puppeteer adapters, both of
 * which implement `DriverPage.evaluate`). Returns the FIRST `<form>`'s resolved `action` URL
 * (the browser resolves it to an absolute URL on the property), or undefined when there's no
 * form or no action. Best-effort: any failure → undefined (the action is a nice-to-have in the
 * preview; it never gates or drives the actual submit).
 *
 * Exported so the production runtime (and the smoke test) can wire it onto the open `DriverPage`
 * and pass the resulting closure through `runtime.open(...).detectFormAction`.
 */
export async function detectFormActionViaPage(page: DriverPage): Promise<string | undefined> {
  try {
    // `form.action` reflects to the resolved absolute URL when an action attribute is present.
    // A form with no action attribute reflects the document URL in some engines, so guard on the
    // attribute's presence and return undefined otherwise (don't surface a misleading action).
    const action = await page.evaluate<string | null>(
      "(() => { const f = document.querySelector('form'); " +
        "if (!f || !f.hasAttribute('action')) return null; return f.action || null; })()",
    );
    return action ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Apply the field-map fills through a live `PageDriver`: type each value into its selector with
 * the driver's `type` (clear-then-fill), one field at a time in the given (DOM) order. A single
 * field's failure is swallowed so one bad selector doesn't abort the whole fill — the field
 * simply stays empty and shows as filled-but-unverified in the preview screenshot.
 */
async function applyFillsVia(driver: PageDriver, fills: FieldFill[]): Promise<void> {
  for (const fill of fills) {
    try {
      await driver.type({ selector: fill.selector, text: fill.value, clear: true });
    } catch {
      // Non-fatal: leave this field unfilled; the screenshot/preview reflects reality.
    }
  }
}

/**
 * The single submit primitive's real implementation: click the detected submit control through
 * the driver, let any in-browser challenge settle, then read the result page back. This is the
 * ONLY production code that performs the irreversible submit, and it is only ever reached from
 * the gate's `confirm === true` branch in `runExecuteApplication`.
 */
async function submitVia(driver: PageDriver, target: SubmitTarget): Promise<SubmissionResult> {
  const control = target.control;
  if (!control) {
    // No submit control was detected — refuse rather than guess. (The gate only reaches here on
    // confirm:true; a missing control means we can't safely submit, so we surface it loudly.)
    throw new Error(
      "executeApplication: confirm:true but no submit control was detected on the form",
    );
  }
  // Click by ref→selector (the driver resolves ref via the last read_page snapshot; selector is
  // the robust fallback). This is the irreversible action.
  await driver.click({
    ref: control.ref,
    ...(control.selector !== undefined ? { selector: control.selector } : {}),
  });
  // Let the submit's result settle: a submit usually triggers a navigation/XHR + a
  // confirmation render. The driver's click does NOT auto-wait for that, so give the page a
  // brief settle window before reading the result back. A fixed short sleep is intentionally
  // backend-agnostic (the PageDriver action surface exposes no waitForNavigation) and bounded —
  // the result read is best-effort regardless.
  await new Promise<void>((resolve) => setTimeout(resolve, 1500));
  // Capture the result page: best-effort read_page for url+markdown, plus a screenshot.
  let finalUrl = "";
  let finalMarkdown = "";
  try {
    const snap = await driver.readPage();
    finalUrl = snap.url;
    finalMarkdown = snap.markdown;
  } catch {
    try {
      finalUrl = driver.currentUrl();
    } catch {
      finalUrl = "";
    }
  }
  let screenshot = "";
  try {
    screenshot = await driver.screenshot();
  } catch {
    screenshot = "";
  }
  return { finalUrl, finalMarkdown, screenshot };
}

/**
 * Build the `ExecuteApplicationDeps` over a live `PageDriver` (+ optional long-tail agent
 * runner + a page-level form-action detector). Exported so the real entrypoint and any
 * higher-level test that already has a driver can share the exact same wiring — and so the
 * gate-bearing `runExecuteApplication` always receives a `submit` that is this one isolatable
 * primitive.
 */
export function driverDeps(
  driver: PageDriver,
  opts: {
    agentFill?: (instruction: string) => Promise<AgentResult | void>;
    detectFormAction?: () => Promise<string | undefined>;
  } = {},
): ExecuteApplicationDeps {
  return {
    readPage: () => driver.readPage(),
    applyFills: (fills) => applyFillsVia(driver, fills),
    ...(opts.agentFill ? { agentFill: opts.agentFill } : {}),
    // When the opener supplied a page-level form-action detector, use it; otherwise the action is
    // simply unknown (best-effort per spec — the `PageDriver` action surface has no `evaluate`,
    // so the orchestrator cannot detect it on its own). Returning undefined is honest, not dead.
    detectFormAction: opts.detectFormAction ?? (async () => undefined),
    screenshot: () => driver.screenshot(),
    submit: (target) => submitVia(driver, target),
  };
}

/**
 * Open the target form on the selected engine, fill it from the profile (deterministic
 * field-map + the agent for the long tail), build the submission plan, and run the GATE: a
 * dry-run preview by default; a real submission only on `confirm: true`. Always closes the page.
 *
 * The browser opening + driver wiring is injected via `runtime` (default-wired by the caller /
 * MCP layer from `withDrivablePage` + a backend-appropriate driver). The gate + plan-building
 * live in the pure `runExecuteApplication`; this function is the lifecycle wrapper that owns the
 * page (open → run core → ALWAYS close).
 */
export async function executeApplication(
  config: ExecuteApplicationConfig,
  runtime: ExecuteApplicationRuntime,
): Promise<ExecuteApplicationResult> {
  const { driver, close, detectFormAction } = await runtime.open(config);
  try {
    const agentFill = runtime.buildAgentFill?.(config, driver);
    const deps = driverDeps(driver, {
      ...(agentFill ? { agentFill } : {}),
      ...(detectFormAction ? { detectFormAction } : {}),
    });
    return await runExecuteApplication(config, deps);
  } finally {
    // Always release the page/browser, in dry-run and submitted paths alike.
    await close();
  }
}
