/**
 * Verifier: after a run, prove success from the page itself. Every postcondition
 * must hold (polled until `timeoutMs`, since a posted item can render late); the
 * result is a verified result URL or a typed failure naming the first condition
 * that did not hold.
 */
import type { ScriptDriver } from "./driver.js";
import type { InputValues, Locator, Script } from "./schema.js";
import { renderTemplate, type TemplateContext } from "./template.js";

export type FailureKind =
  | "input_invalid"
  | "script_invalid"
  | "idempotency_store_required"
  | "policy_blocked"
  | "host_mismatch"
  | "selector_missing"
  | "timeout"
  | "unexpected_page"
  | "step_error"
  | "postcondition_failed";

export interface ScriptFailure {
  kind: FailureKind;
  message: string;
  stepId?: string;
  /** Index into script.postconditions, for postcondition_failed. */
  postcondition?: number;
}

export interface VerifyContext {
  inputs: InputValues;
  captured: Record<string, string>;
  timeoutMs?: number;
  pollIntervalMs?: number;
}

export type VerifyResult =
  | { ok: true; resultUrl: string; captured: Record<string, string> }
  | { ok: false; failure: ScriptFailure };

export const DEFAULT_VERIFY_TIMEOUT_MS = 5000;
export const DEFAULT_POLL_INTERVAL_MS = 100;

export function renderLocator(l: Locator, ctx: TemplateContext): Locator {
  switch (l.by) {
    case "role":
      return { ...l, name: renderTemplate(l.name, ctx) };
    case "label":
      return { ...l, label: renderTemplate(l.label, ctx) };
    case "text":
      return { ...l, text: renderTemplate(l.text, ctx) };
    case "css":
      return { ...l, selector: renderTemplate(l.selector, ctx) };
  }
}

/**
 * Poll `attempt` until it returns non-null or the timeout passes. Time counts the
 * larger of wall time and time slept through the driver, so a fake driver with an
 * instant sleep still times out deterministically.
 */
export async function poll<T>(
  driver: ScriptDriver,
  timeoutMs: number,
  intervalMs: number,
  attempt: () => Promise<T | null>,
): Promise<T | null> {
  const start = Date.now();
  let slept = 0;
  for (;;) {
    const r = await attempt();
    if (r !== null) return r;
    if (Math.max(Date.now() - start, slept) >= timeoutMs) return null;
    await driver.sleep(intervalMs);
    slept += intervalMs;
  }
}

type Check = { ok: true } | { ok: false; index: number; message: string };

async function checkAll(script: Script, driver: ScriptDriver, ctx: TemplateContext): Promise<Check> {
  for (const [index, p] of script.postconditions.entries()) {
    if (p.kind === "url_matches") {
      const url = await driver.currentUrl();
      const m = new RegExp(p.pattern).exec(url);
      if (!m) return { ok: false, index, message: `url ${url} does not match /${p.pattern}/` };
      for (const [k, v] of Object.entries(m.groups ?? {})) if (v !== undefined) ctx.captured[k] = v;
    } else if (p.kind === "element_present") {
      const containsText = p.containsText === undefined ? undefined : renderTemplate(p.containsText, ctx);
      let found = false;
      for (const l of p.target) {
        if (await driver.query(renderLocator(l, ctx), { containsText, evidence: true })) {
          found = true;
          break;
        }
      }
      if (!found)
        return {
          ok: false,
          index,
          message: containsText === undefined ? "expected element is not on the page" : "no element on the page contains the expected text",
        };
    } else {
      const v = ctx.captured[p.key];
      if (v === undefined) return { ok: false, index, message: `nothing was captured as "${p.key}"` };
      if (p.pattern && !new RegExp(p.pattern).test(v)) return { ok: false, index, message: `captured "${p.key}" does not match /${p.pattern}/` };
    }
  }
  return { ok: true };
}

export async function verifyPostconditions(script: Script, driver: ScriptDriver, vctx: VerifyContext): Promise<VerifyResult> {
  const ctx: TemplateContext = { inputs: vctx.inputs, captured: { ...vctx.captured } };
  let last = { ok: true } as Check;
  const passed = await poll(driver, vctx.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS, vctx.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS, async () => {
    last = await checkAll(script, driver, ctx);
    return last.ok ? true : null;
  });
  if (!passed) {
    const f = last as Extract<Check, { ok: false }>;
    return { ok: false, failure: { kind: "postcondition_failed", postcondition: f.index, message: f.message } };
  }
  let resultUrl: string;
  try {
    resultUrl = script.result?.url ? renderTemplate(script.result.url, ctx) : await driver.currentUrl();
  } catch (err) {
    return { ok: false, failure: { kind: "postcondition_failed", message: `result url: ${(err as Error).message}` } };
  }
  return { ok: true, resultUrl, captured: ctx.captured };
}
