/**
 * @hypercrawl/browser — ref steps (HYPERCRAWL_SNAPSHOT, experimental).
 *
 * An LLM drives an open session one step at a time: `snapshot()` returns compact snapshot
 * text with `@eN` refs and a snapshotId; `step()` runs one click / fill / select / press /
 * scroll / wait / navigate and returns what changed (URL, a line diff, a new snapshotId).
 * Every action goes through the session's PageDriver, so the per-action pacing decision,
 * daily caps, quiet hours and friction memory apply exactly as they do to scripted steps.
 *
 * Rules, checked in this order, and never guessed around:
 *  - A step names the snapshot its ref came from. Only the latest snapshot of this stepper
 *    is current; an older one is `stale_ref`. So is a ref after the page navigated, or whose
 *    element was removed or changed role/name. Playwright keeps an element's ref while its
 *    role and name hold, so refs of unchanged elements carry into each step's new snapshot.
 *  - role+name targeting matches the snapshot's elements (case-insensitive, whole name);
 *    several matches are `ambiguous_target` (with the candidates), none is `not_found`.
 *  - A hidden or disabled target, or one a press at its centre would not reach after
 *    scrolling (covered, outside the viewport), is `not_actionable` with the reason.
 *  - An irreversible step (isIrreversibleTarget: a button or menu item named for a commit
 *    verb, a link named only for one or for a delete, or a form submit control outside a
 *    search form; or Enter inside such a form) needs `confirm: true`, else
 *    `needs_confirmation` naming the element. Nothing is pressed.
 */
import { createHash } from "node:crypto";
import { PacingRefusedError, type PacingRefusal } from "./pacing-limits.js";
import { PACING_MODE_NAMES, isIrreversibleTarget, looksIrreversibleName, type FrictionKind } from "./pacing-auto.js";
import { INTERACTIVE_MAX_LINES, normalizeRef, renderCompactSnapshot, snapshotDiff, type SnapshotDiff } from "./snapshot-refs.js";
import type { ElementRef, PageDriver, TargetState } from "./types.js";

export type RefStepOp = "click" | "fill" | "select" | "press" | "scroll" | "wait" | "navigate";

export interface RefStepRequest {
  /** The snapshot the ref (or role+name) comes from: must be the latest. */
  snapshotId: string;
  op: RefStepOp;
  /** "@e12" or "e12". */
  ref?: string;
  /** Instead of ref: an ARIA role and accessible name, matched in that snapshot. */
  role?: string;
  name?: string;
  /** fill: the text; wait: text to wait for. */
  text?: string;
  /** select: option value or label. */
  value?: string;
  /** press: a key, e.g. Enter. */
  key?: string;
  direction?: "up" | "down";
  amount?: number;
  /** wait: timeout (with text or urlChange), else a plain pause; capped at 15 s. */
  ms?: number;
  /** wait: until the URL or document changes. */
  urlChange?: boolean;
  /** navigate: the URL (egress is checked by the caller). */
  url?: string;
  waitUntil?: "load" | "domcontentloaded" | "networkidle";
  /** Required for an irreversible step. */
  confirm?: boolean;
  /**
   * A confirmed commit runs once per key (with a commitGuard): a repeat is duplicate_commit.
   * Without one the key is derived from the page, the control and the form's field values,
   * per stepper (session).
   */
  idempotencyKey?: string;
}

export type RefStepErrorCode =
  | "stale_ref"
  | "ambiguous_target"
  | "not_found"
  | "not_actionable"
  | "needs_confirmation"
  | "pacing_refused"
  | "invalid"
  | "unsupported"
  | "failed"
  | "duplicate_commit";

export interface RefTargetInfo {
  ref?: string;
  role: string;
  name: string;
}

export interface RefStepError {
  ok: false;
  code: RefStepErrorCode;
  message: string;
  /** The snapshot still current after this error (unchanged: nothing was pressed). */
  snapshotId?: string;
  element?: RefTargetInfo;
  candidates?: RefTargetInfo[];
  /** not_actionable: why. */
  reason?: string;
  refusal?: PacingRefusal;
  /** duplicate_commit: the earlier receipt for this commit. */
  receipt?: CommitReceipt;
}

/** The receipt of a confirmed commit (status as the receipts store keeps it). */
export interface CommitReceipt {
  key: string;
  status: string;
  result?: unknown;
}

/** What a confirmed commit is about to press. */
export interface CommitContext {
  /** The caller's idempotencyKey, or `derived:<sha256>`. */
  key: string;
  derived: boolean;
  element: RefTargetInfo;
  url: string;
}

/**
 * Receipts for confirmed commits (the server backs this with the action-script receipts
 * store). `claim` runs right before the press: false (with the earlier record) refuses the
 * step. After the press the claim is settled; a press that never happened (pacing refused,
 * target not actionable) is released so a retry can run.
 */
export interface CommitGuard {
  claim(c: CommitContext): Promise<{ claimed: true } | { claimed: false; status: string; result?: unknown }>;
  settle(c: CommitContext, status: "succeeded" | "in_doubt", result?: unknown): Promise<void>;
  release(c: CommitContext): Promise<void>;
}

export interface StepPacing {
  mode: string;
  name: string;
  reason: string;
}

export interface RefStepSuccess {
  ok: true;
  op: RefStepOp;
  element?: RefTargetInfo;
  url: string;
  urlChanged: boolean;
  /** The new current snapshot (refs of elements that stayed keep their ids). */
  snapshotId: string;
  lines: number;
  diff: SnapshotDiff;
  /** An irreversible step that was confirmed and pressed. */
  committed?: true;
  /** With a commitGuard: the receipt this commit settled. */
  receipt?: CommitReceipt;
  pacing?: StepPacing;
  /** A challenge or interstitial the step landed on (recorded as friction for pacing). */
  friction?: FrictionKind;
}

export type RefStepResult = RefStepSuccess | RefStepError;

export interface RefSnapshot {
  ok: true;
  snapshotId: string;
  url: string;
  title: string;
  text: string;
  lines: number;
  totalLines: number;
  truncated: boolean;
  /** Interactive elements with refs. */
  refs: number;
}

export interface RefStepperOptions {
  /** Default line cap for snapshots (0 = none). Default 400. */
  maxLines?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Receipts for confirmed commits; without one a confirmed commit is pressed every time. */
  commitGuard?: CommitGuard;
}

export interface RefStepper {
  /** interactive: controls and headings only (renderSnapshot), capped at INTERACTIVE_MAX_LINES unless maxLines is set. */
  snapshot(opts?: { maxLines?: number; interactive?: boolean }): Promise<RefSnapshot | RefStepError>;
  step(req: RefStepRequest): Promise<RefStepResult>;
}

interface Snap {
  id: string;
  url: string;
  title: string;
  docKey: string;
  text: string;
  lines: number;
  totalLines: number;
  truncated: boolean;
  elements: ElementRef[];
}

const TARGETED: ReadonlySet<RefStepOp> = new Set(["click", "fill", "select"]);
const MAX_WAIT_MS = 15_000;
/** How long after a press a navigation may take to start, and to commit once started. */
const NAV_GRACE_MS = 150;
/** Keys that activate a focused button: Enter (and NumpadEnter) and Space. */
const ENTER_KEY = /^(?:Numpad)?Enter$/;
const SPACE_KEY = /^(?:Space| )$/;
const NAV_POLL_MS = 50;
const NAV_COMMIT_MS = 10_000;
/** Snapshot lines of form fields (their values are part of a derived commit key). */
const FIELD_LINE = /^(?:textbox|searchbox|combobox|listbox|checkbox|radio|switch|spinbutton|slider)\b/;
const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
const info = (e: ElementRef): RefTargetInfo => ({ ref: `@${e.ref}`, role: e.role, name: e.name });

let counter = 0;
const newId = () => `s${(++counter).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export function createRefStepper(driver: PageDriver, opts: RefStepperOptions = {}): RefStepper {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const defaultMaxLines = opts.maxLines ?? 400;
  const rt0 = () => driver.refTargets!;
  let latest: Snap | undefined;
  /** Derived keys are scoped to this stepper (one per session). */
  const scope = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  let maxLines = defaultMaxLines;
  /** The latest observe's mode; steps keep it so their diffs compare like with like. */
  let interactive = false;

  const fail = (code: RefStepErrorCode, message: string, extra: Partial<RefStepError> = {}): RefStepError => ({
    ok: false, code, message, ...(latest ? { snapshotId: latest.id } : {}), ...extra,
  });

  /** One aria snapshot of the active tab, retried while the page is between documents. */
  async function capture(): Promise<Snap | undefined> {
    const rt = driver.refTargets!;
    for (let i = 0; i < 12; i++) {
      try {
        const k1 = await rt.documentKey();
        const s = await driver.readPage({ snapshot: "aria" });
        const k2 = await rt.documentKey();
        if (s.mode === "aria" && s.aria !== undefined && k1 === k2) {
          // driver.readPage already compacted it (compactAriaSnapshot): rewrite its lines.
          const r = renderCompactSnapshot(s.aria, { maxLines, interactive });
          return { id: newId(), url: s.url, title: s.title, docKey: k2, text: r.text, lines: r.lines, totalLines: r.totalLines, truncated: r.truncated, elements: r.elements };
        }
      } catch {
        /* mid-navigation: try again */
      }
      await sleep(150);
    }
    return undefined;
  }

  function pacingSince(before: number): StepPacing | undefined {
    const p = driver.pacing;
    const last = p?.last;
    if (!p || p.actions <= before || !last) return undefined;
    return { mode: last.mode, name: PACING_MODE_NAMES[last.mode], reason: last.reason };
  }

  function resolveTarget(req: RefStepRequest, snap: Snap): ElementRef | RefStepError {
    if (req.ref !== undefined) {
      const ref = normalizeRef(req.ref);
      if (!ref) return fail("invalid", `"${req.ref}" is not a ref (expected @eN)`);
      const el = snap.elements.find((e) => e.ref === ref);
      if (!el) return fail("stale_ref", `@${ref} is not in snapshot ${snap.id}; take a new snapshot`);
      return el;
    }
    if (req.name === undefined) return fail("invalid", `${req.op} needs ref, or role and name`);
    const want = norm(req.name);
    const role = req.role ? req.role.toLowerCase() : undefined;
    const hits = snap.elements.filter((e) => norm(e.name) === want && (!role || e.role.toLowerCase() === role));
    if (hits.length === 0) return fail("not_found", `no ${role ?? "element"} named "${req.name}" in snapshot ${snap.id}`);
    if (hits.length > 1) {
      return fail("ambiguous_target", `${hits.length} elements match ${role ?? "element"} "${req.name}"; pass one ref`, { candidates: hits.map(info) });
    }
    return hits[0]!;
  }

  async function snapshot(o: { maxLines?: number; interactive?: boolean } = {}): Promise<RefSnapshot | RefStepError> {
    if (!driver.refTargets) return fail("unsupported", "ref snapshots need a browser backend with aria snapshots (Playwright)");
    interactive = o.interactive === true;
    maxLines = o.maxLines ?? (interactive ? INTERACTIVE_MAX_LINES : defaultMaxLines);
    const s = await capture();
    if (!s) return fail("failed", "could not read the page (it kept navigating)");
    latest = s;
    return { ok: true, snapshotId: s.id, url: s.url, title: s.title, text: s.text, lines: s.lines, totalLines: s.totalLines, truncated: s.truncated, refs: s.elements.length };
  }

  async function step(req: RefStepRequest): Promise<RefStepResult> {
    const rt = driver.refTargets;
    if (!rt) return fail("unsupported", "ref steps need a browser backend with aria snapshots (Playwright)");
    const snap = latest;
    if (!snap) return fail("stale_ref", "no snapshot yet: take one first");
    if (req.snapshotId !== snap.id) {
      return fail("stale_ref", `snapshot ${req.snapshotId} is not current (latest is ${snap.id}); refs belong to their snapshot`);
    }

    let target: ElementRef | undefined;
    if (TARGETED.has(req.op) || (req.op === "press" && (req.ref !== undefined || req.name !== undefined))) {
      const t = resolveTarget(req, snap);
      if ("ok" in t) return t;
      target = t;
    }
    if (req.op === "fill" && typeof req.text !== "string") return fail("invalid", "fill needs text");
    if (req.op === "select" && typeof req.value !== "string") return fail("invalid", "select needs value");
    if (req.op === "press" && !req.key) return fail("invalid", "press needs key");
    if (req.op === "navigate" && !req.url) return fail("invalid", "navigate needs url");

    // The page must still be the document the snapshot was taken of.
    let docKey: string;
    try {
      docKey = await rt.documentKey();
    } catch (err) {
      return fail("failed", `could not read the page: ${(err as Error).message}`);
    }
    if (target && docKey !== snap.docKey) {
      return fail("stale_ref", `the page navigated since snapshot ${snap.id}; take a new snapshot`, { element: info(target) });
    }

    let state: TargetState | null = null;
    let current: Snap = snap;
    if (target) {
      state = await rt.state(target.ref);
      if (!state || state.reason === "detached from the page") {
        return fail("stale_ref", `@${target.ref} (${target.role} "${target.name}") is no longer on the page`, { element: info(target) });
      }
      if (state.reason) return fail("not_actionable", `${target.role} "${target.name}" is ${state.reason}`, { element: info(target), reason: state.reason });
      // Same element, same role and name? (A changed name gets a new ref.)
      const fresh = await capture();
      if (!fresh || fresh.docKey !== snap.docKey) {
        return fail("stale_ref", `the page navigated since snapshot ${snap.id}; take a new snapshot`, { element: info(target) });
      }
      current = fresh;
      const still = fresh.elements.find((e) => e.ref === target!.ref);
      if (!still || still.role !== target.role || still.name !== target.name) {
        return fail("stale_ref", `@${target.ref} (${target.role} "${target.name}") changed or was removed since snapshot ${snap.id}`, { element: info(target) });
      }
    }

    // Safety: an unscripted step that could commit something irreversible needs confirm:true.
    // Enter or Space on a focused button activates it, so a press aimed at a commit control is a click on it.
    let commit: RefTargetInfo | undefined;
    const enter = req.op === "press" && ENTER_KEY.test(req.key ?? "");
    const space = req.op === "press" && SPACE_KEY.test(req.key ?? "");
    if ((req.op === "click" || enter || space) && target && isIrreversibleTarget({ role: target.role, name: target.name, submitControl: state?.submitControl, readOnlyForm: state?.readOnlyForm })) {
      commit = info(target);
    } else if (space) {
      // Space submits a form only from its submit control (elsewhere it types or scrolls).
      const focus = target ? state : await rt.focusedState();
      if (focus?.submitControl && focus.inForm && focus.readOnlyForm !== true) {
        const name = focus.formSubmitName ?? "";
        const submit = snap.elements.find((e) => e.role === "button" && norm(e.name) === norm(name));
        commit = submit ? info(submit) : { role: "form", name: name || "form" };
      }
    } else if (enter) {
      const focus = target ? state : await rt.focusedState();
      if (focus?.inForm && focus.readOnlyForm !== true && !(focus.multiline && !focus.submitControl)) {
        const name = focus.formSubmitName ?? "";
        const submit = snap.elements.find((e) => e.role === "button" && norm(e.name) === norm(name));
        commit = submit ? info(submit) : { role: "form", name: name || "form" };
      } else if (focus?.editable && focus.multiline === false) {
        // An editable outside a form: Enter submits only if the page wires it; flag it when a commit control is present.
        const c = snap.elements.find((e) => isIrreversibleTarget({ role: e.role, name: e.name }));
        if (c && !focus.inForm && looksIrreversibleName(c.name)) commit = info(c);
      }
    }
    if (commit && req.confirm !== true) {
      return fail(
        "needs_confirmation",
        `${req.op} ${target ? `${target.role} "${target.name}"` : req.key} could commit something irreversible (${commit.role} "${commit.name}"); repeat with confirm:true to do it`,
        { element: commit },
      );
    }

    if (target && req.op !== "press") {
      const s2 = await rt.state(target.ref, { scroll: true });
      if (!s2) return fail("stale_ref", `@${target.ref} is no longer on the page`, { element: info(target) });
      if (s2.reason) return fail("not_actionable", `${target.role} "${target.name}" is ${s2.reason}`, { element: info(target), reason: s2.reason });
      const hit = await rt.hitTest(target.ref);
      if (hit) return fail("not_actionable", `${target.role} "${target.name}" is ${hit}`, { element: info(target), reason: hit });
    }

    // A press on a link, a submit control or a commit (or Enter) may start a navigation the
    // server answers only later; a paced mouse press does not wait for it. Watch for it, so
    // the step returns the page it lands on rather than the one it left.
    const mayNavigate = (req.op === "click" && target !== undefined && (target.role === "link" || state?.submitControl === true || commit !== undefined)) ||
      enter || (space && commit !== undefined);
    if (mayNavigate) await rt.watchNavigation?.();
    // A confirmed commit claims its receipt right before the press.
    let receiptCtx: CommitContext | undefined;
    if (commit && opts.commitGuard) {
      receiptCtx = commitContext(req, commit, current);
      let c: Awaited<ReturnType<CommitGuard["claim"]>>;
      try {
        c = await opts.commitGuard.claim(receiptCtx);
      } catch (err) {
        return fail("failed", `could not record the commit's receipt, so nothing was pressed: ${(err as Error).message}`, { element: commit });
      }
      if (!c.claimed) {
        const receipt: CommitReceipt = { key: receiptCtx.key, status: c.status, ...(c.result !== undefined ? { result: c.result } : {}) };
        const what = c.status === "succeeded"
          ? "already ran"
          : `already started and its outcome is ${c.status === "pending" ? "unknown" : c.status.replace("_", " ")}`;
        return fail(
          "duplicate_commit",
          `this commit (${commit.role} "${commit.name}") ${what}, so it is not pressed again` +
            (receiptCtx.derived ? "; to commit the same thing again on purpose, pass a new idempotencyKey" : `; idempotencyKey "${receiptCtx.key}" is used`),
          { element: commit, receipt },
        );
      }
    }
    const pressed = async (status: "succeeded" | "in_doubt", result?: unknown) => {
      if (!receiptCtx) return undefined;
      try {
        await opts.commitGuard!.settle(receiptCtx, status, result);
      } catch {
        /* the claim stays pending: a repeat is refused as in doubt, never pressed twice */
      }
      return { key: receiptCtx.key, status, ...(result !== undefined ? { result } : {}) } as CommitReceipt;
    };
    const unpressed = async () => {
      if (!receiptCtx) return;
      try {
        await opts.commitGuard!.release(receiptCtx);
      } catch {
        /* left pending: a retry is refused as in doubt rather than risking a second press */
      }
    };
    const before = driver.pacing?.actions ?? 0;
    try {
      switch (req.op) {
        case "click":
          await driver.click({ ref: target!.ref, ...(commit ? { commit: true } : {}) });
          break;
        case "fill":
          await driver.type({ ref: target!.ref, text: req.text!, clear: true });
          break;
        case "select": {
          const r = await rt.select(target!.ref, req.value!);
          if (r.ok === false) return fail("failed", r.error ?? "select failed", { element: info(target!) });
          break;
        }
        case "press":
          if (target) await rt.focus(target.ref);
          await driver.key({ key: req.key!, ...(commit ? { commit: true } : {}) });
          break;
        case "scroll":
          await driver.scroll({ direction: req.direction ?? "down", ...(req.amount !== undefined ? { amount: req.amount } : {}) });
          break;
        case "navigate":
          await driver.navigate({ url: req.url!, ...(req.waitUntil ? { waitUntil: req.waitUntil } : {}) });
          break;
        case "wait": {
          const r = await waitFor(req, snap);
          if (r) return r;
          break;
        }
        default:
          return fail("invalid", `unknown op ${String(req.op)}`);
      }
    } catch (err) {
      if (err instanceof PacingRefusedError) {
        await unpressed();
        return fail("pacing_refused", err.message, { refusal: err.refusal, ...(target ? { element: info(target) } : {}) });
      }
      const msg = (err as Error).message ?? String(err);
      const m = /target is (.+); nothing was pressed/.exec(msg);
      if (m) {
        await unpressed();
        return fail("not_actionable", msg, { reason: m[1]!, ...(target ? { element: info(target) } : {}) });
      }
      const receipt = await pressed("in_doubt", { error: msg.split("\n")[0]!.slice(0, 300) });
      return fail("failed", `${req.op} failed: ${msg.split("\n")[0]}`, { ...(target ? { element: info(target) } : {}), ...(receipt ? { receipt } : {}) });
    }

    const pacing = pacingSince(before);
    let navigated = await docChanged(snap.docKey);
    if (!navigated && mayNavigate && rt.navigationStarted) navigated = await awaitNavigation(snap.docKey);
    const friction = await rt.settle(navigated);
    const after = await capture();
    const receipt = await pressed("succeeded", { url: after?.url ?? snap.url, element: commit, at: new Date().toISOString() });
    if (!after) {
      return fail("failed", `${req.op} ran, but the page could not be read afterwards`, { ...(target ? { element: info(target) } : {}), ...(receipt ? { receipt } : {}) });
    }
    latest = after;
    return {
      ok: true,
      op: req.op,
      ...(target ? { element: info(target) } : {}),
      url: after.url,
      urlChanged: after.url !== snap.url,
      snapshotId: after.id,
      lines: after.lines,
      diff: snapshotDiff(snap.text, after.text),
      ...(commit ? { committed: true as const } : {}),
      ...(receipt ? { receipt } : {}),
      ...(pacing ? { pacing } : {}),
      ...(friction ? { friction } : {}),
    };
  }

  /**
   * The receipt key of a confirmed commit: the caller's idempotencyKey, else one derived from
   * this stepper, the page (origin and path), the control, and the form fields' current values.
   */
  function commitContext(req: RefStepRequest, element: RefTargetInfo, s: Snap): CommitContext {
    let page = s.url;
    try {
      const u = new URL(s.url);
      page = `${u.origin}${u.pathname}`;
    } catch {
      /* keep the raw URL */
    }
    if (req.idempotencyKey) return { key: req.idempotencyKey, derived: false, element, url: s.url };
    const fields = s.text.split("\n").map((l) => l.trim()).filter((l) => FIELD_LINE.test(l)).map((l) => l.replace(/ @(?:f\d+)?e\d+/g, ""));
    const material = JSON.stringify({ scope, page, role: element.role, name: element.name, fields });
    return { key: `derived:${createHash("sha256").update(material).digest("hex")}`, derived: true, element, url: s.url };
  }

  async function docChanged(key: string): Promise<boolean> {
    try {
      return (await rt0().documentKey()) !== key;
    } catch {
      return true;
    }
  }

  /**
   * After a press that may navigate: a navigation that starts within a short grace is
   * followed until its document commits (or NAV_COMMIT_MS passes, for one that never
   * commits: a 204, a download). True when the document changed.
   */
  async function awaitNavigation(key: string): Promise<boolean> {
    const rt = rt0();
    let started = false;
    for (let t = 0; t < NAV_GRACE_MS && !started; t += NAV_POLL_MS) {
      started = await rt.navigationStarted!();
      if (!started) await sleep(NAV_POLL_MS);
    }
    if (!started) return docChanged(key);
    const deadline = Date.now() + NAV_COMMIT_MS;
    for (;;) {
      if (await docChanged(key)) return true;
      if (Date.now() >= deadline) return false;
      await sleep(NAV_POLL_MS);
    }
  }

  async function waitFor(req: RefStepRequest, snap: Snap): Promise<RefStepError | undefined> {
    const limit = Math.min(Math.max(req.ms ?? (req.text || req.urlChange ? 5000 : 500), 0), MAX_WAIT_MS);
    if (!req.text && !req.urlChange) {
      await sleep(limit);
      return undefined;
    }
    const deadline = Date.now() + limit;
    const want = req.text ? norm(req.text) : "";
    for (;;) {
      const s = await capture();
      if (s) {
        if (req.urlChange && s.docKey !== snap.docKey) return undefined;
        if (want && norm(s.text).includes(want)) return undefined;
      }
      if (Date.now() >= deadline) break;
      await sleep(200);
    }
    return fail("failed", req.text ? `"${req.text}" did not appear within ${limit} ms` : `the page did not navigate within ${limit} ms`);
  }

  return { snapshot, step };
}
