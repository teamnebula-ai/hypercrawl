# HyperCrawl — Execute-application (form-submission) flow — Batch 4 Design

- **Date:** 2026-06-20
- **Status:** Approved (design); pending implementation
- **Scope:** Batch 4 of the program. Stacked on Batch 3 (`feat/be-computer-use-vision-driver-batch3`, PR #43).
- **Depends on:** Batches 1–3 (Puppeteer stealth + headful + authed sessions; DOM agent + learn; vision driver).

## Summary

An end-to-end **"execute application"** flow: given a target web form, a creator's
structured profile, and an engine selection, HyperCrawl opens the page (with the creator's
authed session if supplied), **fills the form** on the creator's behalf using the existing
agent (DOM driver, or the vision driver for hard targets), produces a **submission plan**,
and — **only on an explicit `confirm: true`** — performs the actual submit and captures the
result. This is the substrate the Cliqk outbound platform (the separate port) drives to
"execute end-to-end applications on behalf of the creator."

## ‼️ HARD SAFETY INVARIANT (non-negotiable)

**The actual, irreversible submission is gated. It NEVER fires autonomously.**

- Default mode is **`dry-run`**: fill the form, then STOP at the submit boundary and return
  a **preview** — the filled-field summary, a screenshot, and the detected submit
  target/action — **without clicking submit**.
- The real submit fires **only** when the caller passes `confirm: true` explicitly.
- There is **no env var, default, or heuristic** that flips dry-run → live. A caller must
  opt in per call.
- **No test may perform a real external submission.** Tests use **local fixture forms**
  only (a fixture page posting to a local handler). The adversarial review MUST verify this
  invariant holds and fail the batch if any path can submit externally without `confirm`.

Rationale: this flow acts in a real person's name with hard-to-reverse, outward-facing
effects. Safe-by-construction gating is the price of building it autonomously.

## Goal & non-goals

**Goal:** a reusable `executeApplication(...)` flow + MCP tool that fills a target form from
a `CreatorProfile`, engine-agnostic over Batches 1–3, with a mandatory confirm gate; plus
the field-mapping that turns profile data into form entries.

**Non-goals (Batch 4):** the Cliqk integration itself (separate cross-org port, task #6);
multi-application orchestration/queues (one application per call here); CAPTCHA-solving
changes (reuse the existing solver); discovering *which* applications to apply to (the
caller supplies the target URL).

## Architecture

### Inputs

```ts
export interface CreatorProfile {
  /** Identity/contact the form commonly needs. */
  fields: Record<string, string>;          // e.g. { fullName, email, phone, website, location, bio }
  /** Free-form Q→A the agent can draw on for non-standard questions. */
  answers?: Array<{ question: string; answer: string }>;
}

export interface ExecuteApplicationConfig {
  url: string;
  profile: CreatorProfile;
  /** Per-application extra context/instructions for the agent. */
  context?: string;
  /** dry-run (default) returns a preview; "submit" requires confirm:true. */
  confirm?: boolean;                        // default false → dry-run
  /** Engine selection from Batches 1–3. */
  backend?: BackendId;                      // default playwright
  headless?: boolean;                       // default true
  driver?: "dom" | "vision";               // default dom
  /** Authed session for logged-in application portals. */
  storageState?: StorageState;
  /** Bound the agent work (and, for vision, model spend). */
  maxSteps?: number;
  maxUsd?: number;                          // vision driver only
}
```

### Flow

`executeApplication(config)`:

1. Open the page via Batch 1–3 `withDrivablePage` (honoring `backend`/`headless`/`driver`/
   `storageState`), navigate to `url`.
2. **Fill** using the existing agent: the agent reads the form (DOM `read_page` snapshot —
   roles + accessible names — or vision screenshots), and fills fields from
   `profile.fields` + `profile.answers`, guided by `context`. A `fieldMap` step matches
   profile keys to form fields by label/name/placeholder (DOM path) so common fields go in
   deterministically; the agent handles the rest.
3. **Build the submission plan**: the filled-field summary, a screenshot, and the detected
   submit control (selector/text) + the form's action target if discoverable.
4. **Gate**:
   - `confirm !== true` → return `{ mode: "dry-run", plan, screenshot }`. **No submit.**
   - `confirm === true` → click submit, wait for navigation/confirmation, capture the
     result page (and any confirmation text/URL), return `{ mode: "submitted", plan, result }`.
5. Always `close()` the page.

The agent itself is unchanged — Batch 4 is an **orchestration layer** on top of the Batch 2
DOM driver and the Batch 3 vision driver, plus the field-mapping and the gate.

### Field mapping (`field-map.ts`)

Pure function: given the agent's interactive-element snapshot (role + accessible name +
selector — already produced by Batch 2's `read_page`) and a `CreatorProfile`, produce a
list of `{ selector, value }` fills by fuzzy-matching profile keys to field
labels/names/placeholders (case/space-insensitive, common aliases: `email`↔`e-mail`,
`fullName`↔`name`, `website`↔`url`/`portfolio`, …). Unit-testable with no browser.

### Consumer surface

A new MCP tool `hypercrawl_apply` (or `submit_application`): `url`, `profile`, `context?`,
`confirm?` (default false), `backend?`/`headless?`/`driver?`, `storageState?`,
`maxSteps?`/`maxUsd?`. Returns the dry-run preview or the submission result. The tool
description states plainly that it does **not** submit unless `confirm: true`.

## Testing

- **Unit (fakes, no browser):**
  - `field-map`: profile→fills matching (label/name/placeholder, aliases, misses left
    unfilled), deterministic.
  - **The gate**: `confirm` unset/false → returns dry-run preview and the submit primitive
    is **never invoked** (asserted against a fake driver); `confirm: true` → submit fires
    exactly once. This is the load-bearing safety test.
- **Gated real smoke (`skipIf(!puppeteerInstalled)`), LOCAL fixture only:** serve a local
  fixture application form posting to a **local** handler; run `executeApplication` in
  **dry-run** and assert fields were filled + a preview returned + **the local handler
  received nothing**; then run with `confirm: true` against the **local** handler and assert
  it received the expected payload exactly once. **No external network submission.**
- Full suite + typecheck green; Batches 1–3 behavior unchanged.

## File change map (Batch 4)

**New:** `packages/agent/src/field-map.ts`, `packages/agent/src/execute-application.ts`
(the orchestrator + gate), + tests (`field-map.test.ts`, `execute-application.test.ts`,
`execute-application.smoke.test.ts` using a local fixture server).

**Edit:** `packages/agent/src/index.ts` (exports), `packages/mcp-server/src/index.ts`
(+`hypercrawl_apply` tool), possibly a small shared `CreatorProfile` type in
`@hypercrawl/shared`.

**Unchanged:** DOM driver, vision driver, learn, capture, both backends, session store.

## Cliqk hand-off

`executeApplication` is the exact substrate the Cliqk port (task #6) consumes: Cliqk
supplies the creator profile + target and decides when to pass `confirm: true` (behind its
own human-approval UX). No Cliqk-specific code enters HyperCrawl.

## Risks

- **Submitting in someone's name** — mitigated by the hard gate + dry-run default + the
  load-bearing gate test + the review invariant check. This is the central risk and the
  design is built around neutralizing it.
- **Form variety** — deterministic field-map covers common fields; the agent (DOM/vision)
  handles the long tail; unmatched required fields surface in the dry-run preview for the
  caller to resolve before confirming.
