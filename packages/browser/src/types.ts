/**
 * @hypercrawl/agent — FROZEN PUBLIC CONTRACT (types).
 *
 * This module declares every shared type + interface for the autonomous,
 * goal-driven browse-AND-act agent. Implementers MUST NOT change any exported
 * name or signature here — these are the seams every other module (guard, model,
 * driver, loop, learn, artifacts, CLI, MCP) compiles against.
 *
 * Design notes baked into the types:
 *  - HYBRID action model: each step the model gets a screenshot (image block) AND
 *    a compact interactive-element snapshot (text). It prefers acting by
 *    ref/role/text/selector and falls back to x/y coordinates only when needed.
 *    Hence every "targeted" browser-tool param carries an OPTIONAL ref/selector
 *    AND OPTIONAL x/y; the driver resolves ref->locator first, x/y mouse second.
 *  - The agent CAN mutate (type, submit, click-through), not only read.
 *  - Safety = fully autonomous + allowlist (no mid-run prompts). The Guard
 *    enforces allowActions / allowDomains / maxSteps / maxUsd / wall-clock.
 */

import type { ToolType } from "./tools.js";
import type { FrictionKind, PacingActionKind, PacingChoice, PacingMode } from "./pacing-auto.js";
import type {
  SelectParams,
  UploadParams,
  DownloadParams,
  CloseTabParams,
  TabInfo,
} from "@hypercrawl/core";

// ---------------------------------------------------------------------------
// Conversation / message model (Anthropic-shaped, transport-agnostic)
// ---------------------------------------------------------------------------

/** A base64-encoded PNG (no data: prefix) plus its media type, for image blocks. */
export interface ImageSource {
  type: "base64";
  /** Always "image/png" for screenshots produced by the driver. */
  media_type: "image/png";
  /** Base64-encoded PNG bytes (NOT a data: URL). */
  data: string;
}

/** A text content block in a message. */
export interface TextBlock {
  type: "text";
  text: string;
}

/** An image content block (a screenshot the model should look at). */
export interface ImageBlock {
  type: "image";
  source: ImageSource;
}

/**
 * A tool_result content block sent back to the model after a tool runs. May
 * carry text and/or an image (e.g. the post-action screenshot). `isError: true`
 * signals the model that the call was refused (guard) or failed (driver) so it
 * can react — the run does NOT stop on a single tool error.
 */
export interface ToolResultBlock {
  type: "tool_result";
  /** Correlates to the originating ToolCall.id. */
  toolCallId: string;
  /** Human/model-readable outcome text (e.g. "ok", an error reason, page text). */
  text?: string;
  /** Optional screenshot returned alongside the result. */
  image?: ImageBlock;
  /** True when the call was refused or errored. */
  isError?: boolean;
}

/** A tool_use block the assistant emitted (one requested browser action). */
export interface ToolCall {
  /** Unique id for this call within the turn; echoed back in ToolResult.toolCallId. */
  id: string;
  /** Which browser tool to run (navigate/click/type/scroll/key/read_page/screenshot/finish). */
  name: ToolType;
  /** Raw, UNVALIDATED params as emitted by the model. Validate with tools.ts zod. */
  input: unknown;
}

/** Content blocks a user-role message may contain. */
export type UserContentBlock = TextBlock | ImageBlock | ToolResultBlock;

/** Content blocks an assistant-role message may contain. */
export type AssistantContentBlock = TextBlock | { type: "tool_use"; toolCall: ToolCall };

/** A single message in the running transcript handed to the model. */
export interface AgentMessage {
  role: "user" | "assistant";
  content: UserContentBlock[] | AssistantContentBlock[];
}

/**
 * The model's output for one step: free-text reasoning/answer plus zero or more
 * tool calls to execute. `stopReason` mirrors the provider stop reason so the
 * loop can distinguish "model wants to call tools" from "model ended its turn".
 * `usdCost` is the model's self-reported (or computed) cost for this turn, fed
 * to the Guard's running budget.
 */
export interface AssistantTurn {
  /** Concatenated assistant text for this turn (may be empty). */
  text: string;
  /** Tool calls the model requested this turn (may be empty). */
  toolCalls: ToolCall[];
  /** Provider stop reason, normalized: "tool_use" | "end_turn" | "max_tokens" | other. */
  stopReason: string;
  /** Estimated USD cost of this single turn (input+output tokens), for budgeting. */
  usdCost: number;
  /** Optional raw token usage for diagnostics/transcript. */
  usage?: { inputTokens: number; outputTokens: number };
}

// ---------------------------------------------------------------------------
// Tool specs (the schema the model sees) — concrete defs live in tools.ts
// ---------------------------------------------------------------------------

/**
 * One tool definition presented to the model, Anthropic Messages-API shaped.
 * `input_schema` is a JSON Schema object describing the tool's params.
 */
export interface ToolSpec {
  name: ToolType;
  description: string;
  input_schema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
}

// ---------------------------------------------------------------------------
// Browser-tool param types (validated shapes after zod parsing in tools.ts)
// ---------------------------------------------------------------------------

/**
 * A stable handle to an interactive element captured by read_page. The driver
 * assigns these (role + accessible name + monotonically-numbered ref id) so the
 * model can target an element robustly across screenshots.
 */
export interface ElementRef {
  /** Stable ref id, e.g. "e12". Unique within a single read_page snapshot. */
  ref: string;
  /** ARIA/role of the element, e.g. "button", "link", "textbox", "combobox". */
  role: string;
  /** Accessible name / visible label, e.g. "Search", "Email". */
  name: string;
  /** Best-effort CSS selector the driver derived for fallback resolution. */
  selector?: string;
  /** Bounding box center in CSS pixels (for x/y fallback + screenshot mapping). */
  x?: number;
  y?: number;
  /**
   * Bounding box size in CSS pixels. Kept alongside the center so set-of-marks
   * (som.ts) can reconstruct the full rect (left = x - w/2, top = y - h/2) and
   * draw a numbered box. Previously the driver computed getBoundingClientRect()
   * and discarded width/height, keeping only the center (finding F4).
   */
  w?: number;
  h?: number;
}

/** Compact interactive-element snapshot returned by read_page. */
/**
 * How read_page shows the page to the model. "dom" (default): page markdown plus an
 * interactive-element list. "aria": the accessibility tree (Playwright
 * `ariaSnapshot({mode:"ai"})`) with inline `[ref=eN]` refs the actions target.
 */
export type SnapshotMode = "aria" | "dom";

export interface PageSnapshot {
  /** Current page URL at capture time. */
  url: string;
  /** Page title. */
  title: string;
  /**
   * Markdown rendering of the page's visible content (via core htmlToMarkdown).
   * Empty for an aria snapshot, whose tree already carries the text.
   */
  markdown: string;
  /** Interactive elements with stable refs, in DOM order. */
  elements: ElementRef[];
  /** Which mode produced this snapshot (absent = "dom"). */
  mode?: SnapshotMode;
  /** Aria snapshot text with inline refs (mode "aria" only). */
  aria?: string;
}

export interface ReadPageOptions {
  /** Snapshot mode; falls back to "dom" on a backend without aria snapshots. */
  snapshot?: SnapshotMode;
}

export interface NavigateParams {
  /** Absolute URL to navigate to. */
  url: string;
  /** Playwright waitUntil; defaults applied by the driver. */
  waitUntil?: "load" | "domcontentloaded" | "networkidle";
}

/**
 * Targeted click. Prefer `ref` (robust). `selector`/`role`+`text` are secondary
 * resolution hints; `x`/`y` are the coordinate fallback. At least one targeting
 * field MUST be present (enforced by the zod refinement in tools.ts).
 */
export interface ClickParams {
  ref?: string;
  selector?: string;
  role?: string;
  text?: string;
  x?: number;
  y?: number;
  /**
   * The click commits something (submit, post, apply, a confirmed script step). Under
   * HYPERCRAWL_HUMANIZE=auto a commit is always paced at least careful. A control whose
   * name reads like a commit ("Submit", "Post", ...) counts without this.
   */
  commit?: boolean;
}

/** Type text into a field. Same hybrid targeting rules as ClickParams. */
export interface TypeParams {
  text: string;
  ref?: string;
  selector?: string;
  role?: string;
  /** Clear the field before typing (default true in the driver). */
  clear?: boolean;
  /** Press Enter after typing (e.g. to submit a search). Counts as a commit for pacing. */
  submit?: boolean;
  x?: number;
  y?: number;
  /** The entry commits something (see ClickParams.commit). */
  commit?: boolean;
}

export interface EvaluateParams {
  /** A JavaScript expression, or an `(arg) => …` function body, run in the page. */
  script: string;
  /** Serialisable argument passed to a function-form script. */
  arg?: unknown;
}

export interface ScrollParams {
  /** Scroll direction. */
  direction: "up" | "down";
  /** Pixels to scroll (driver applies a sensible default when omitted). */
  amount?: number;
}

export interface KeyParams {
  /** A Playwright key chord, e.g. "Enter", "Escape", "Control+A". */
  key: string;
  /** The press commits something (the caller confirmed it): paced as a commit. */
  commit?: boolean;
}

/** read_page takes no params (snapshot of the current page). */
export type ReadPageParams = Record<string, never>;

/** screenshot takes no params (PNG of the current viewport). */
export type ScreenshotParams = Record<string, never>;

/** solve_captcha takes no params (solves any visible captcha on the current page). */
export type SolveCaptchaParams = Record<string, never>;

/**
 * finish ends the run. `data` is the model's structured answer (validated vs the
 * optional caller JSON Schema by the loop). `summary` is a short natural-language
 * recap.
 */
export interface FinishParams {
  data: unknown;
  summary?: string;
}

/**
 * open_tab opens a new browser tab and makes it the active tab. When `url` is
 * given the new tab navigates there; otherwise it opens blank. Subsequent
 * targeted/read actions operate on the new (now-active) tab.
 */
export interface OpenTabParams {
  /** Optional absolute URL to load in the new tab. */
  url?: string;
  /** Playwright waitUntil for the in-tab navigation; defaults applied by the driver. */
  waitUntil?: "load" | "domcontentloaded" | "networkidle";
}

/**
 * switch_tab makes an already-open tab the active one by its zero-based index
 * (in open order). Out-of-range indices are rejected by the driver.
 */
export interface SwitchTabParams {
  /** Zero-based index of the tab to activate (in open order). */
  index: number;
}

// ---------------------------------------------------------------------------
// PageDriver — one method per browser tool (the live-Playwright seam)
// ---------------------------------------------------------------------------

/** Result of a driver action: optional text + optional fresh screenshot. */
export interface DriverResult {
  /** Outcome text (e.g. "navigated", page text, error message). */
  text?: string;
  /** Fresh PNG screenshot (base64, no prefix) if the action produced one. */
  screenshotBase64?: string;
  /**
   * Explicit success flag. Set by the newer primitives
   * (select/download/closeTab), which have a real failure mode a caller must
   * branch on — "no element matched", "HTTP 404", "no tab at index 7". The ten
   * older methods signal failure by throwing or by `text`, so they leave this
   * undefined and are unaffected.
   */
  ok?: boolean;
  /** Human-readable failure reason. Present only when `ok` is false. */
  error?: string;
  /** Human-readable success detail. Present only when `ok` is true. */
  detail?: string;
}

/**
 * The browser surface the loop drives. One method per browser tool. The real
 * impl (driver.ts) wraps a live Playwright Page; tests inject a fake. Methods
 * resolve targeting by ref->locator first and x/y mouse second.
 */
export interface PageDriver {
  navigate(params: NavigateParams): Promise<DriverResult>;
  click(params: ClickParams): Promise<DriverResult>;
  type(params: TypeParams): Promise<DriverResult>;
  scroll(params: ScrollParams): Promise<DriverResult>;
  key(params: KeyParams): Promise<DriverResult>;
  /**
   * Open a new tab and make it active. All subsequent targeted/read actions
   * operate on the newly-active tab until switchTab/openTab changes it.
   */
  openTab(params: OpenTabParams): Promise<DriverResult>;
  /** Make an already-open tab active by zero-based index (in open order). */
  switchTab(params: SwitchTabParams): Promise<DriverResult>;
  /** Choose an option in a <select>. Backend-agnostic (runs via evaluate). */
  select(params: SelectParams): Promise<DriverResult>;
  /** Run JavaScript in the page and return its JSON-serialised result. */
  evaluate(params: EvaluateParams): Promise<DriverResult>;
  /** Fetch a URL in-page (session cookies apply) and return its byte count. */
  download(params: DownloadParams): Promise<DriverResult>;
  /**
   * Attach local files to a file input. Paths are checked against the upload root
   * before the page is touched, so this cannot be used to read arbitrary files off
   * the host.
   */
  upload(params: UploadParams): Promise<DriverResult>;
  /** Every open tab, in open order, with the active one flagged. */
  listTabs(): Promise<TabInfo[]>;
  /** Close a tab by index. Refuses to close the last remaining tab. */
  closeTab(params: CloseTabParams): Promise<DriverResult>;
  /** Build a compact interactive-element snapshot with stable refs. */
  readPage(opts?: ReadPageOptions): Promise<PageSnapshot>;
  /** Capture a PNG of the current viewport (base64, no data: prefix). */
  screenshot(): Promise<string>;
  /**
   * Solve a visible captcha on the current page (via the env-configured solver) and inject
   * the token. No-ops when no captcha is present or no solver is configured. The caller then
   * submits the form (e.g. a click) to proceed.
   */
  solveCaptcha(): Promise<DriverResult>;
  /** Current page URL (used by the loop for finalUrl + guard host resolution). */
  currentUrl(): string;
  /** Human pacing state of a paced (act) driver; absent when the driver is unpaced. */
  readonly pacing?: DriverPacing;
  /**
   * Element probes and ref-addressed actions for ref steps (HYPERCRAWL_SNAPSHOT,
   * experimental; see ref-steps.ts). Present only on a backend with aria snapshots.
   */
  readonly refTargets?: RefTargets;
}

/** What a ref step reads about its target before pressing (TARGET_STATE in human-dom.ts). */
export interface TargetState {
  /** "hidden", "disabled", "detached from the page", or null. */
  reason: string | null;
  /** A form's submit control (a <button> without type, type=submit, input submit/image). */
  submitControl: boolean;
  inForm: boolean;
  /** Accessible text of the element's form's first submit control, when it has one. */
  formSubmitName: string | null;
  /** The element's form is a search form (role=search, or a declared method=get). */
  readOnlyForm?: boolean;
  editable: boolean;
  /** A textarea or contenteditable (Enter inserts a line rather than submitting). */
  multiline: boolean;
}

export interface RefTargets {
  /** Identifies the active tab's document: changes on any navigation, including same-document URL changes. */
  documentKey(): Promise<string>;
  /**
   * The state of the element a ref resolves to in the latest aria snapshot, or null when it
   * does not resolve (removed, or the snapshot was replaced). `scroll` centres it first.
   */
  state(ref: string, opts?: { scroll?: boolean }): Promise<TargetState | null>;
  /** After `state(ref, {scroll: true})`: would a press at its centre reach it? null, else why not. */
  hitTest(ref: string): Promise<string | null>;
  /** The focused element's state (reason unused), for a key press without a ref. */
  focusedState(): Promise<TargetState | null>;
  focus(ref: string): Promise<void>;
  /** Choose an option of a <select> by ref (value or label); paced and capped like `select`. */
  select(ref: string, value: string): Promise<DriverResult>;
  /**
   * After a step: wait for a new document to stop loading, and record friction (a
   * challenge or interstitial) the way a navigation does. Returns the friction seen.
   */
  settle(navigated: boolean): Promise<FrictionKind | undefined>;
  /**
   * Before a press: start noting whether the current document begins a navigation (the
   * Navigation API's navigate event, which fires when a link, a form submit or a script
   * starts one, before the server answers). Optional: without it a step only sees a
   * navigation once the new document has committed.
   */
  watchNavigation?(): Promise<void>;
  /** After a press: has the watched document started a navigation (or been replaced)? */
  navigationStarted?(): Promise<boolean>;
}

/** One pacing decision: the profile an action ran with and why. */
export interface PacingRecord extends PacingChoice {
  action: PacingActionKind;
  /** Host of the page acted on ("" when unknown). */
  host: string;
  commit: boolean;
}

/** The pacing view of an act driver (HYPERCRAWL_HUMANIZE auto, light or full). */
export interface DriverPacing {
  /** auto picks per action; light / full are fixed. */
  readonly setting: "auto" | "light" | "full";
  /** The last paced-or-fast action's decision; undefined before the first. */
  readonly last: PacingRecord | undefined;
  /** Actions decided so far (grows by one per click / type / scroll / key / select / upload). */
  readonly actions: number;
  /** Decisions per mode so far. */
  readonly counts: Record<PacingMode, number>;
  /** Record friction on a host; under auto the host is paced safe for the rest of the session. */
  noteFriction(host: string, kind: FrictionKind): void;
  /** Friction recorded for a host, in first-seen order. */
  friction(host: string): FrictionKind[];
  /** Friction incidents recorded for a host (repeats of a kind included). */
  incidents(host: string): number;
}

// ---------------------------------------------------------------------------
// AgentModel — the LLM seam
// ---------------------------------------------------------------------------

/**
 * The model seam. `step` is given the running transcript and the tool specs and
 * returns one AssistantTurn. The real impl (model.ts) calls Anthropic with an
 * injectable transport; tests inject a scripted fake (no network).
 */
export interface AgentModel {
  step(messages: AgentMessage[], tools: ToolSpec[]): Promise<AssistantTurn>;
}

// ---------------------------------------------------------------------------
// Guard — pure policy
// ---------------------------------------------------------------------------

/** Caller-supplied safety policy. All limits are hard caps. */
export interface GuardConfig {
  /**
   * Hostnames the agent may be on. Exact host match (www-insensitive); use an
   * explicit `*.example.com` entry to allow example.com and all its subdomains.
   * Checked on navigate/open_tab AND against the driver's current URL after every
   * action. Default-deny off-list.
   */
  allowDomains: string[];
  /** Which tool types are permitted. Off-list calls are refused. */
  allowActions: ToolType[];
  /** Max model steps before a hard stop. */
  maxSteps: number;
  /** Max cumulative USD model spend before a hard stop. */
  maxUsd: number;
  /** Wall-clock budget in milliseconds from run start before a hard stop. */
  timeoutMs: number;
}

/**
 * Mutable run state the Guard inspects. The loop owns and updates this; the Guard
 * is pure (reads only). `now` is injected (no internal clock read) so guard.test
 * is deterministic.
 */
export interface GuardState {
  /** Steps taken so far (model turns consumed). */
  steps: number;
  /** Cumulative USD spent so far. */
  usdSpent: number;
  /** Epoch ms when the run started. */
  startedAtMs: number;
  /** Current wall-clock epoch ms (injected by the loop for determinism). */
  now: number;
}

/** A guard decision: allow, or deny with a model-readable reason. */
export type GuardDecision = { allow: true } | { allow: false; reason: string };

/** The pure-policy enforcer. No I/O. */
export interface Guard {
  /**
   * Decide whether a single tool call is permitted given current run state.
   * Off-list action/domain or any tripped cap returns { allow:false, reason }.
   */
  check(toolCall: ToolCall, state: GuardState): GuardDecision;
}

// ---------------------------------------------------------------------------
// Run config + result + transcript
// ---------------------------------------------------------------------------

/**
 * Why the run stopped.
 *  - "finished"        — model called finish() and (if a schema was given) data validated,
 *                        or (no schema) ended its turn with a text answer and no tool calls.
 *  - "max_steps"       — maxSteps cap tripped.
 *  - "max_usd"         — maxUsd budget tripped.
 *  - "timeout"         — wall-clock timeout tripped.
 *  - "schema_invalid"  — finish data failed schema after the one corrective retry.
 *  - "off_domain"      — after an action the browser was on a URL outside allowDomains
 *                        (e.g. a click or redirect left the site); the run is stopped.
 *  - "error"           — an unrecoverable error stopped the run.
 */
export type StoppedReason =
  | "finished"
  | "max_steps"
  | "max_usd"
  | "timeout"
  | "schema_invalid"
  | "off_domain"
  | "error";

/** One recorded step in the run transcript (one model turn + its tool outcomes). */
export interface TranscriptStep {
  /** 1-based step index. */
  index: number;
  /** The model's assistant turn for this step. */
  turn: AssistantTurn;
  /**
   * Per-toolCall outcomes for this step, aligned to turn.toolCalls. Each records
   * the guard decision and (when allowed+run) the driver result.
   */
  results: Array<{
    toolCall: ToolCall;
    guard: GuardDecision;
    driver?: DriverResult;
    /** Error message if the driver threw (call did not crash the run). */
    error?: string;
  }>;
}

/**
 * Caller-supplied run configuration. `schema`, when present, is a JSON Schema the
 * returned `data` must satisfy (loop validates + one corrective retry).
 */
export interface AgentRunConfig {
  /** Natural-language goal driving the run. */
  goal: string;
  /** Start URL the agent navigates to first. */
  startUrl: string;
  /** Optional JSON Schema for the final `data` payload. */
  schema?: Record<string, unknown>;
  /** Safety policy (allowlist + caps). */
  guard: GuardConfig;
  /**
   * Authed-session storageState to seed the browser context (from
   * loadLocalSession). Wired by the integrator; the loop forwards it to the
   * driver factory. Optional — omit for an unauthed run.
   */
  storageState?: unknown;
  /**
   * Max characters of page markdown included per read_page tool result (the rest
   * is replaced by a truncation note). Default 12000. Does not affect
   * AgentResult.finalMarkdown.
   */
  maxMarkdownChars?: number;
  /**
   * How many of the most recent screenshots and page snapshots to keep in the
   * model history; older ones are replaced by a short placeholder. Default 2.
   */
  keepRecentSnapshots?: number;
  /**
   * read_page snapshot mode: "dom" (default) or "aria" (accessibility tree with
   * refs; Playwright only, falls back to "dom" elsewhere). Does not affect
   * AgentResult.finalMarkdown.
   */
  snapshot?: SnapshotMode;
}

/** The structured result of a run. */
export interface AgentResult {
  /** The model's final structured answer (schema-validated when a schema was given). */
  data: unknown;
  /** Full step-by-step transcript. */
  transcript: TranscriptStep[];
  /** URL the browser was on when the run ended. */
  finalUrl: string;
  /** Markdown of the final page (via core htmlToMarkdown / readPage snapshot). */
  finalMarkdown: string;
  /** Why the run stopped. */
  stoppedReason: StoppedReason;
  /** Total steps consumed. */
  steps: number;
  /** Total USD spent. */
  usdSpent: number;
  /**
   * Why the run failed, when `stoppedReason` is "error" (also set for
   * "off_domain" with the offending location, and for a "timeout" during the
   * initial navigation).
   *
   * Without this a total failure reported `stoppedReason: "error"`, `steps: 0`
   * and nothing else — the model call had thrown and the message was
   * discarded, so an expired API key, an unreachable endpoint and a malformed
   * request were indistinguishable from each other and from a bug in the
   * agent. Absent for every other stopped reason.
   */
  error?: string;
  /**
   * Why the initial navigation to startUrl failed, when it did. The run still
   * continues (the model is told and may recover), so this can be present with
   * any stoppedReason.
   */
  navigationError?: string;
  /**
   * The model's final text answer, when it ended its turn with text and no
   * tool calls. Without a schema this is also `data`; with a schema it is kept
   * here when the model never produced valid structured data.
   */
  finalText?: string;
}

/** Collaborators injected into runAgent (DI seam — no globals). */
export interface AgentDeps {
  model: AgentModel;
  driver: PageDriver;
  guard: Guard;
  /**
   * Wall-clock source (injectable for deterministic loop tests). Defaults to
   * () => Date.now() in the real entrypoint.
   */
  now?: () => number;
}
