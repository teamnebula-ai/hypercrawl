/**
 * Script runtime: executes a Script's steps over a ScriptDriver.
 *
 *  - Dry run (default): every step up to the first irreversible one runs; the
 *    irreversible step's target is resolved (so the plan is proven runnable) but
 *    not acted on, and the run stops there.
 *  - Confirm: everything runs, then the verifier checks the postconditions.
 *  - Redesign detection: when a step lands on a page with a stored F4 fingerprint
 *    (`expectPage`), the live structure is compared first. reuse -> primary
 *    locators only; heal -> the full locator fallback list, then re-verify;
 *    regenerate -> stop with `needs_reauthoring` and flag the script (no guessing).
 *    Scripts with an irreversible step must check structure before any acting
 *    step (schema), and the irreversible step refuses to run if the browser has
 *    left the last checked page since.
 *  - Idempotency: the key is checked up front and claimed atomically right before
 *    the first irreversible step, so the same key never performs it twice; a
 *    repeat returns the earlier record. A `duplicate_check` step looks for the
 *    action's effect on the page itself.
 */
import { isLinkedInDomain, reuseDecision, type ReuseResult } from "@hypercrawl/core";
import type { ElementMatch, ScriptDriver } from "./driver.js";
import type { ClaimRequest, IdempotencyRecord, IdempotencyStore } from "./idempotency.js";
import { noopPacer, type Pacer, type PacerContext } from "./pacer.js";
import { allowAllPolicy, type ActionPolicy } from "./policy.js";
import { ACTING_KINDS, ScriptSchema, validateInputs, type InputValues, type Locator, type Script, type Step, type StepKind } from "./schema.js";
import { deriveIdempotencyKey, renderTemplate, type TemplateContext } from "./template.js";
import {
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_VERIFY_TIMEOUT_MS,
  poll,
  renderLocator,
  verifyPostconditions,
  type ScriptFailure,
} from "./verify.js";

export type RunMode = "dry_run" | "confirm";

export interface ScriptFlag {
  scriptId: string;
  version: number;
  /** "healed": the run succeeded on fallbacks; refresh the stored fingerprint and locators. */
  reason: "regenerate" | "selector_missing" | "postcondition_failed" | "healed";
  stepId?: string;
  pageId?: string;
  detail: string;
}

export interface RunOptions {
  driver: ScriptDriver;
  /** Default "dry_run": nothing irreversible happens unless the caller confirms. */
  mode?: RunMode;
  /** Required in confirm mode when the script declares an idempotency key (always so with irreversible steps). */
  store?: IdempotencyStore;
  /** Idempotency scope, e.g. the tenant id. Default "default". */
  scope?: string;
  pacer?: Pacer;
  /** Caps, quiet hours, owner settings: asked right before the irreversible step in confirm mode. */
  policy?: ActionPolicy;
  /**
   * LinkedIn acting is blocked product-wide (scripts touching a LinkedIn host with an
   * irreversible step fail with policy_blocked). Only an explicit owner decision sets this.
   */
  allowLinkedInActing?: boolean;
  /** Called when the script should be re-authored or reviewed. */
  onFlag?: (flag: ScriptFlag) => void | Promise<void>;
  /**
   * Called with the live HTML of each page whose structure was checked (expectPage), so a
   * healed run can refresh that page's fingerprint (healScript in catalog.ts).
   */
  onPageChecked?: (pageId: string, html: string) => void | Promise<void>;
  verifyTimeoutMs?: number;
  pollIntervalMs?: number;
}

export interface StepRecord {
  stepId: string;
  kind: StepKind;
  status: "done" | "would_perform";
  irreversible?: boolean;
  /** Index of the locator that matched (0 = primary). */
  locatorIndex?: number;
  detail?: string;
}

export interface StructureCheck {
  pageId: string;
  url: string;
  decision: ReuseResult["decision"];
  reason: ReuseResult["reason"];
  similarity: number;
  changedRegions: string[];
}

export type DuplicateOf =
  | IdempotencyRecord
  | { status: "found_on_page"; stepId: string; text: string; result?: undefined };

interface RunBase {
  scriptId: string;
  version: number;
  mode: RunMode;
  steps: StepRecord[];
  structure: StructureCheck[];
  /** A fallback locator was used somewhere in the run. */
  healed: boolean;
  captured: Record<string, string>;
  idempotencyKey?: string;
}

export type RunResult =
  | (RunBase & { status: "dry_run"; stoppedBefore?: string; pending: string[] })
  | (RunBase & { status: "succeeded"; resultUrl: string; verified: true })
  | (RunBase & { status: "failed"; failure: ScriptFailure; irreversiblePerformed: boolean })
  | (RunBase & { status: "needs_reauthoring"; pageId: string; decision: ReuseResult; flagged: true })
  | (RunBase & { status: "duplicate"; previous: DuplicateOf });

class StepFailure extends Error {
  constructor(readonly failure: ScriptFailure) {
    super(failure.message);
  }
}

/** Thrown when the idempotency claim finds an earlier record. */
class AlreadyDone extends Error {
  constructor(readonly previous: IdempotencyRecord) {
    super("duplicate");
  }
}

/**
 * Errors the browser driver raises BEFORE it presses anything: a pacing refusal (daily
 * cap, quiet hours: the paced driver gates before it moves), a target that does not
 * resolve, or one that would not receive the press. Only these settle a claimed
 * irreversible step as "not performed"; any other error from the press may have
 * taken effect and stays in doubt.
 */
export function notPerformed(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  // @hypercrawl/browser's PacingRefusedError (matched by its code, so no runtime import).
  if ((err as { code?: unknown }).code === "pacing_refused") return true;
  const message = String((err as { message?: unknown }).message ?? "");
  return /^(click|type): (no resolvable target\b|target is .*; nothing was pressed$)/.test(message);
}

/**
 * How closely `url` is on the script's site: the length of the longest of the script's
 * host and aliases that the url's host equals or is a subdomain of, or 0 when the url is
 * not on the site (or not http(s)). The runtime acts only where this is above 0, and a
 * catalog with several host lines of one id runs the line that scores highest.
 */
export function scriptHostMatch(script: Pick<Script, "site">, url: string | undefined): number {
  let host: string;
  try {
    const u = new URL(url ?? "");
    if (u.protocol !== "http:" && u.protocol !== "https:") return 0;
    host = u.hostname.toLowerCase();
  } catch {
    return 0;
  }
  let best = 0;
  for (const h of [script.site.host, ...script.site.hostAliases]) {
    const want = h.toLowerCase();
    if (host === want || host.endsWith(`.${want}`)) best = Math.max(best, want.length);
  }
  return best;
}

function hostAllowed(script: Script, url: string): boolean {
  return scriptHostMatch(script, url) > 0;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export async function runScript(script: Script, rawInputs: Record<string, unknown>, opts: RunOptions): Promise<RunResult> {
  const { driver } = opts;
  const mode: RunMode = opts.mode ?? "dry_run";
  const pacer = opts.pacer ?? noopPacer;
  const scope = opts.scope ?? "default";
  const interval = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const base: RunBase = { scriptId: script.id, version: script.version, mode, steps: [], structure: [], healed: false, captured: {} };

  const flag = async (f: Omit<ScriptFlag, "scriptId" | "version">) => {
    await opts.onFlag?.({ scriptId: script.id, version: script.version, ...f });
  };

  // The safety rules live in the schema; a hand-built or mutated object must not bypass them.
  const valid = ScriptSchema.safeParse(script);
  if (!valid.success) {
    const message = valid.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    return { ...base, status: "failed", irreversiblePerformed: false, failure: { kind: "script_invalid", message } };
  }
  script = valid.data;

  const checked = validateInputs(script, rawInputs);
  if (!checked.ok) {
    return { ...base, status: "failed", irreversiblePerformed: false, failure: { kind: "input_invalid", message: checked.issues.join("; ") } };
  }
  const inputs: InputValues = checked.inputs;

  const hasIrreversible = script.steps.some((s) => "irreversible" in s && s.irreversible);
  if (hasIrreversible && !opts.allowLinkedInActing && [script.site.host, ...script.site.hostAliases].some(isLinkedInDomain)) {
    return {
      ...base,
      status: "failed",
      irreversiblePerformed: false,
      failure: { kind: "policy_blocked", message: "acting on LinkedIn is blocked; lifting it needs an explicit owner decision (allowLinkedInActing)" },
    };
  }
  const ctx: TemplateContext = { inputs, captured: base.captured };

  // Idempotency is never silently off: a confirm run of a script that declares a key needs a store.
  if (mode === "confirm" && script.idempotency && !opts.store) {
    return {
      ...base,
      status: "failed",
      irreversiblePerformed: false,
      failure: { kind: "idempotency_store_required", message: `script ${script.id} declares an idempotency key; confirm mode needs an IdempotencyStore` },
    };
  }
  if (script.idempotency) base.idempotencyKey = deriveIdempotencyKey(script, inputs, scope);
  const key = base.idempotencyKey;
  if (key && opts.store) {
    const existing = await opts.store.get(scope, key);
    if (existing) return { ...base, status: "duplicate", previous: existing };
  }

  /** "unchecked": no fingerprint seen yet (fallbacks allowed); "reuse": primary only; "heal": fallbacks. */
  let structureMode: "unchecked" | "reuse" | "heal" = "unchecked";
  /** The page whose structure was compared last; the irreversible step must still be on it. */
  let checkedPage: { id: string; urlPattern: string } | undefined;
  let claimed = false;
  let irreversiblePerformed = false;

  const resolve = async (step: Step & { target: Locator[] }, containsText?: string): Promise<{ match: ElementMatch; index: number }> => {
    const list = structureMode === "reuse" ? step.target.slice(0, 1) : step.target;
    const found = await poll(driver, step.timeoutMs, interval, async () => {
      for (const [index, l] of list.entries()) {
        const match = await driver.query(renderLocator(l, ctx), containsText === undefined ? {} : { containsText });
        if (match) return { match, index };
      }
      return null;
    });
    if (!found) {
      const tried = list.length < step.target.length ? "primary locator (structure unchanged, so fallbacks are not used)" : `${list.length} locator(s)`;
      throw new StepFailure({ kind: "selector_missing", stepId: step.id, message: `step "${step.id}": no element matched the ${tried}` });
    }
    if (found.index > 0) base.healed = true;
    return found;
  };

  const settle = async (status: "succeeded" | "unverified" | "in_doubt", result: unknown) => {
    if (claimed && key && opts.store) await opts.store.settle(scope, key, status, result);
  };

  /**
   * Called by an acting step after its target resolved and right before it acts.
   * For an irreversible step this is where the key is claimed; from here on the
   * action is assumed to have possibly happened, unless the press itself fails with
   * an error known to come before anything is pressed (notPerformed), which releases the claim.
   */
  let acting = false;
  /** The policy that admitted the claim and its request, so a release can give the cap slot back. */
  let admittedPolicy: ActionPolicy | undefined;
  let admittedReq: ClaimRequest | undefined;
  const gate = async (step: Step, irreversible: boolean) => {
    if (irreversible && !claimed) {
      const url = await driver.currentUrl();
      const policy = opts.policy ?? allowAllPolicy;
      const ctx = {
        scriptId: script.id,
        scriptVersion: script.version,
        intent: script.intent,
        scope,
        stepId: step.id,
        host: hostOf(url),
        url,
      };
      const refused = (reason: string) =>
        new StepFailure({ kind: "policy_blocked", stepId: step.id, message: `step "${step.id}": refused by the action policy: ${reason}` });
      if (key && opts.store && policy.admit) {
        // Check and claim as one step, so concurrent runs cannot all pass a cap or gap.
        const store = opts.store;
        const req = { scope, key, scriptId: script.id, scriptVersion: script.version };
        const admitted = await policy.admit(ctx, req, () => store.claim(req));
        if (!admitted.allow) throw refused(admitted.reason);
        if (!admitted.claim.claimed) throw new AlreadyDone(admitted.claim.existing);
        claimed = true;
        admittedPolicy = policy;
        admittedReq = req;
      } else {
        const decision = await policy.beforeIrreversible(ctx);
        if (!decision.allow) throw refused(decision.reason);
        if (key && opts.store) {
          const c = await opts.store.claim({ scope, key, scriptId: script.id, scriptVersion: script.version });
          if (!c.claimed) throw new AlreadyDone(c.existing);
          claimed = true;
        }
      }
    }
    acting = irreversible;
  };

  /** Acting (and landing after a navigation) only ever happens on the script's own site. */
  const onSite = async (step: Step) => {
    const url = await driver.currentUrl();
    if (!hostAllowed(script, url))
      throw new StepFailure({ kind: "host_mismatch", stepId: step.id, message: `step "${step.id}": the browser is on ${url}, outside ${script.site.host}` });
  };

  const pacerCtx = (step: Step): PacerContext => ({
    stepId: step.id,
    kind: step.kind,
    irreversible: "irreversible" in step ? step.irreversible : false,
    driver,
  });

  for (const [i, step] of script.steps.entries()) {
    const irreversible = "irreversible" in step && step.irreversible;
    const record: StepRecord = { stepId: step.id, kind: step.kind, status: "done", ...(irreversible ? { irreversible: true } : {}) };
    try {
      if (ACTING_KINDS.has(step.kind)) await onSite(step);
      if (irreversible) {
        const url = await driver.currentUrl();
        if (!checkedPage || !new RegExp(checkedPage.urlPattern).test(url))
          throw new StepFailure({
            kind: "unexpected_page",
            stepId: step.id,
            message: checkedPage
              ? `step "${step.id}": the browser left page "${checkedPage.id}" after its structure was checked (now ${url})`
              : `step "${step.id}": no page structure was checked before this irreversible step`,
          });
      }
      if (irreversible && mode === "dry_run") {
        const { index } = await resolve(step as Step & { target: Locator[] });
        base.steps.push({ ...record, status: "would_perform", locatorIndex: index });
        return { ...base, status: "dry_run", stoppedBefore: step.id, pending: script.steps.slice(i).map((s) => s.id) };
      }

      switch (step.kind) {
        case "navigate": {
          const url = renderTemplate(step.url, ctx);
          if (!hostAllowed(script, url))
            throw new StepFailure({ kind: "host_mismatch", stepId: step.id, message: `step "${step.id}": ${url} is outside ${script.site.host}` });
          await driver.goto(url, { timeoutMs: step.timeoutMs });
          await onSite(step); // a redirect may have landed somewhere else
          break;
        }
        case "wait_for": {
          if (step.ms !== undefined) {
            await driver.sleep(step.ms);
          } else if (step.urlPattern !== undefined) {
            const re = new RegExp(step.urlPattern);
            const ok = await poll(driver, step.timeoutMs, interval, async () => (re.test(await driver.currentUrl()) ? true : null));
            if (!ok)
              throw new StepFailure({ kind: "timeout", stepId: step.id, message: `step "${step.id}": url never matched /${step.urlPattern}/ (now ${await driver.currentUrl()})` });
          } else {
            record.locatorIndex = (await resolve(step as Step & { target: Locator[] })).index;
          }
          break;
        }
        case "click": {
          const { match, index } = await resolve(step);
          record.locatorIndex = index;
          await pacer.beforeAction(pacerCtx(step));
          await gate(step, irreversible);
          if (!(await pacer.moveAndClick({ ...pacerCtx(step), handle: match.handle }))) {
            // An irreversible press is a commit: the act driver paces it at least careful.
            if (irreversible) await driver.click(match.handle, { commit: true });
            else await driver.click(match.handle);
          }
          break;
        }
        case "type": {
          const { match, index } = await resolve(step);
          record.locatorIndex = index;
          const text = renderTemplate(step.text, ctx);
          await pacer.beforeAction(pacerCtx(step));
          await gate(step, irreversible);
          const typed = await pacer.typeText({ ...pacerCtx(step), handle: match.handle, text, clear: step.clear, submit: step.submit });
          if (!typed) await driver.fill(match.handle, text, { clear: step.clear, submit: step.submit, ...(irreversible ? { commit: true } : {}) });
          break;
        }
        case "select": {
          const { match, index } = await resolve(step);
          record.locatorIndex = index;
          await pacer.beforeAction(pacerCtx(step));
          await gate(step, irreversible);
          await driver.select(match.handle, renderTemplate(step.value, ctx));
          break;
        }
        case "upload": {
          const { match, index } = await resolve(step);
          record.locatorIndex = index;
          await pacer.beforeAction(pacerCtx(step));
          await gate(step, irreversible);
          await driver.upload(match.handle, step.files.map((f) => renderTemplate(f, ctx)));
          break;
        }
        case "scroll":
          await driver.scroll(step.direction, step.amount);
          break;
        case "assert": {
          if (step.urlPattern !== undefined) {
            const re = new RegExp(step.urlPattern);
            const ok = await poll(driver, step.timeoutMs, interval, async () => (re.test(await driver.currentUrl()) ? true : null));
            if (!ok) throw new StepFailure({ kind: "step_error", stepId: step.id, message: `assert "${step.id}": url does not match /${step.urlPattern}/` });
          }
          if (step.target) {
            const containsText = step.containsText === undefined ? undefined : renderTemplate(step.containsText, ctx);
            record.locatorIndex = (await resolve(step as Step & { target: Locator[] }, containsText)).index;
          }
          break;
        }
        case "extract": {
          const { match, index } = await resolve(step);
          record.locatorIndex = index;
          const value = step.attribute ? await driver.attribute(match.handle, step.attribute) : match.text;
          if (value === null)
            throw new StepFailure({ kind: "step_error", stepId: step.id, message: `extract "${step.id}": attribute ${step.attribute} is absent` });
          base.captured[step.as] = value;
          break;
        }
        case "capture_url": {
          const url = await driver.currentUrl();
          base.captured[step.as] = url;
          if (step.pattern) {
            const m = new RegExp(step.pattern).exec(url);
            if (!m) throw new StepFailure({ kind: "step_error", stepId: step.id, message: `capture_url "${step.id}": ${url} does not match /${step.pattern}/` });
            for (const [k, v] of Object.entries(m.groups ?? {})) if (v !== undefined) base.captured[k] = v;
          }
          break;
        }
        case "duplicate_check": {
          // Every locator is consulted regardless of structure mode: a false "not a duplicate" is the costly error.
          const containsText = step.containsText === undefined ? undefined : renderTemplate(step.containsText, ctx);
          for (const l of step.target) {
            const m = await driver.query(
              renderLocator(l, ctx),
              containsText === undefined ? { evidence: true } : { containsText, evidence: true, exactText: step.exact },
            );
            if (m) {
              base.steps.push({ ...record, detail: "the action's effect is already on the page" });
              return { ...base, status: "duplicate", previous: { status: "found_on_page", stepId: step.id, text: m.text } };
            }
          }
          break;
        }
      }
      acting = false;
      if (irreversible) irreversiblePerformed = true;
      base.steps.push(record);

      if (step.expectPage !== undefined) {
        const page = script.pages.find((p) => p.id === step.expectPage)!;
        const url = await driver.currentUrl();
        if (!new RegExp(page.urlPattern).test(url) && !irreversiblePerformed)
          throw new StepFailure({ kind: "unexpected_page", stepId: step.id, message: `step "${step.id}": expected page "${page.id}" but the browser is on ${url}` });
        const html = await driver.html();
        await opts.onPageChecked?.(page.id, html);
        const decision = reuseDecision(page.fingerprint, html, page.dependsOn);
        base.structure.push({
          pageId: page.id,
          url,
          decision: decision.decision,
          reason: decision.reason,
          similarity: decision.similarity,
          changedRegions: decision.changedRegions,
        });
        // After the irreversible step the outcome is judged by the verifier, never by aborting.
        if (!irreversiblePerformed) {
          checkedPage = { id: page.id, urlPattern: page.urlPattern };
          if (decision.decision === "regenerate") {
            await flag({ reason: "regenerate", pageId: page.id, stepId: step.id, detail: `page "${page.id}" structure changed too much (similarity ${decision.similarity.toFixed(2)})` });
            return { ...base, status: "needs_reauthoring", pageId: page.id, decision, flagged: true };
          }
          if (decision.decision === "heal") structureMode = "heal";
          else if (structureMode !== "heal") structureMode = "reuse";
        }
      }
    } catch (err) {
      if (err instanceof AlreadyDone) return { ...base, status: "duplicate", previous: err.previous };
      const failure: ScriptFailure =
        err instanceof StepFailure ? err.failure : { kind: "step_error", stepId: step.id, message: `step "${step.id}": ${(err as Error).message}` };
      if (acting && notPerformed(err) && !irreversiblePerformed) {
        // Refused or unresolved before anything irreversible was pressed: release the claim (and
        // the policy's cap slot) so a retry can run.
        if (claimed && key && opts.store) {
          await opts.store.release(scope, key);
          await admittedPolicy?.release?.(admittedReq!);
        }
        claimed = false;
      } else if (acting && !notPerformed(err)) {
        // The irreversible action itself threw: it may have taken effect.
        await settle("in_doubt", { failure });
        irreversiblePerformed = true;
      } else if (irreversiblePerformed) {
        // Includes a later press refused after an earlier irreversible press ran: the action may
        // be half done, so the claim and the cap slot are kept.
        await settle("unverified", { failure });
      }
      if (failure.kind === "selector_missing") await flag({ reason: "selector_missing", stepId: step.id, detail: failure.message });
      return { ...base, status: "failed", failure, irreversiblePerformed };
    }
  }

  let resultUrl: string;
  // Reaching here in a dry run means the script has no irreversible step: nothing was held
  // back, so the dry run is the real run and is verified like one.

  // Verification and the final settle can throw too (a page crash, a refused evaluate, a
  // template naming a capture that never happened). After the irreversible step that must
  // still settle the receipt and return a result, never escape with the receipt pending.
  try {
    const v = await verifyPostconditions(script, driver, {
      inputs,
      captured: base.captured,
      timeoutMs: opts.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS,
      pollIntervalMs: interval,
    });
    if (!v.ok) {
      // An action that did not verify is friction: under HYPERCRAWL_HUMANIZE=auto the act
      // driver paces this host safe for the rest of the session.
      driver.noteFriction?.("unverified");
      await settle("unverified", { failure: v.failure });
      await flag({ reason: "postcondition_failed", detail: v.failure.message });
      return { ...base, status: "failed", failure: v.failure, irreversiblePerformed };
    }
    Object.assign(base.captured, v.captured);
    await settle("succeeded", { resultUrl: v.resultUrl, captured: base.captured });
    resultUrl = v.resultUrl;
  } catch (err) {
    const failure: ScriptFailure = { kind: "postcondition_failed", message: `verifying the result threw: ${(err as Error).message}` };
    try {
      await settle("unverified", { failure });
    } catch {
      // The claim stays pending, which still blocks a repeat.
    }
    try {
      await flag({ reason: "postcondition_failed", detail: failure.message });
    } catch {
      // A failing flag hook must not hide the outcome.
    }
    return { ...base, status: "failed", failure, irreversiblePerformed };
  }
  const healedPage = base.structure.find((c) => c.decision === "heal");
  if (healedPage || base.healed)
    await flag({
      reason: "healed",
      ...(healedPage ? { pageId: healedPage.pageId } : {}),
      detail: healedPage ? `page "${healedPage.pageId}" changed (regions ${healedPage.changedRegions.join(", ") || "-"}); refresh its fingerprint` : "a fallback locator was used",
    });
  return { ...base, status: "succeeded", resultUrl, verified: true };
}
