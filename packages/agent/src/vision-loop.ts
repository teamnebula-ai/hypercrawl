/**
 * @hypercrawl/agent — vision-loop.ts (Batch 3, Architecture §3).
 *
 * The Computer-Use (vision) MODEL LOOP. This is the piece that sits ON TOP of the pure
 * action dispatcher (`vision-driver.ts`, Architecture §1-2): it opens a headful live
 * page, declares the Anthropic Computer-Use tool, and runs the
 * screenshot -> tool_use -> dispatch -> screenshot tool_result conversation until the
 * model ends its turn or a mandatory step/cost guard trips.
 *
 * It is the vision analog of the DOM driver's `loop.ts`, but instead of the hybrid
 * read_page + browser-tool surface it uses ONE Anthropic-hosted client-side tool: the
 * `computer` tool. Each turn the model emits `computer` tool_use blocks (click/type/
 * key/scroll/screenshot/...); we dispatch each onto the page via the pure
 * `VisionDriver`, screenshot the page, and feed the screenshot back as the tool_result.
 *
 * AUTHORITATIVE API SURFACE (verified against the installed `@anthropic-ai/sdk` 0.39.0
 * types AND the claude-api skill's computer-use guidance at implementation time — NOT
 * guessed):
 *   - tool `type`:   `computer_20250124`            (COMPUTER_TOOL_TYPE)
 *   - tool `name`:   `computer`                     (COMPUTER_TOOL_NAME)
 *   - beta header:   `computer-use-2025-01-24`      (COMPUTER_USE_BETA_HEADER)
 *   - tool params:   `display_width_px`, `display_height_px`, `display_number?`
 *   - tool_result screenshot: a content array with an `image` block whose `source` is
 *     `{ type: "base64", media_type: "image/png", data: <b64> }`.
 *   The installed SDK 0.39.0 already exposes the typed `BetaToolComputerUse20250124` tool
 *   and the `computer-use-2025-01-24` beta on `client.beta.messages.create`, so NO SDK
 *   bump was required for this batch — the dispatcher and this loop both compile against
 *   the pinned `^0.39.0`. (The three constants are exported from `vision-driver.ts` as the
 *   single source of truth so the loop and the dispatcher never drift.)
 *
 * COORDINATE FIDELITY: the page viewport is pinned to `display_width_px` x
 * `display_height_px` via `withDrivablePage({ viewport })`, so the model's `[x, y]`
 * coordinates map 1:1 onto page pixels — neither this loop nor the dispatcher does any
 * scaling.
 *
 * BROWSER-SCOPED (not desktop): every action dispatches to the page's mouse/keyboard via
 * the `DriverPage`, never to the host desktop (Architecture §browser-scoped).
 *
 * TESTABILITY: the Anthropic call is injectable via a `transport` seam (mirroring
 * `model.ts`), so a fake transport drives the loop to completion with NO network and NO
 * browser when paired with an injected page — exactly the "loop (fake model)" test the
 * spec's Testing section calls for.
 */

import Anthropic from "@anthropic-ai/sdk";
import type { Page as PuppeteerPage } from "puppeteer";
import { withDrivablePage, type DrivablePage, type DriverPage } from "@hypercrawl/core";
import type { BackendId } from "@hypercrawl/core";
import {
  createPlaywrightDriverPage,
} from "./driver-playwright.js";
import { createPuppeteerDriverPage } from "./driver-puppeteer.js";
import {
  createVisionDriver,
  COMPUTER_TOOL_TYPE,
  COMPUTER_TOOL_NAME,
  COMPUTER_USE_BETA_HEADER,
  type ComputerAction,
  type Coordinate,
  type ScrollDirection,
  type VisionDriver,
} from "./vision-driver.js";
import {
  browserCheckpointAdvisory,
  collectBrowserCheckpointEvidence,
  type BrowserCheckpointAssessment,
  type BrowserCheckpointJudge,
} from "./browser-checkpoint.js";

// ---------------------------------------------------------------------------
// Display + model defaults
// ---------------------------------------------------------------------------

/**
 * Default computer-tool display size. 1280x800 is the size Anthropic's own computer-use
 * reference uses and is a safe, well-tested resolution for the model's coordinate
 * grounding. Overridable per run via `VisionLoopConfig.display`; whatever value is used
 * is BOTH the viewport pin AND the `display_width_px`/`display_height_px` on the tool def,
 * so the 1:1 mapping holds at any size.
 */
const DEFAULT_DISPLAY_WIDTH = 1280;
const DEFAULT_DISPLAY_HEIGHT = 800;

/**
 * Default model for the vision (Computer-Use) loop. NOT the repo default `claude-opus-4-8`.
 *
 * The Batch 3 spec says "Use `model: claude-opus-4-8` (the repo default) UNLESS the skill
 * says a different model is required for the chosen computer tool version." It is required.
 * Verified LIVE against the Anthropic API at implementation time (the spec's "do NOT guess"
 * mandate): the `computer_20250124` tool type this loop declares is supported ONLY on the
 * Claude 4.5/4.1 tier — `claude-sonnet-4-5`, `claude-opus-4-5`, `claude-haiku-4-5`,
 * `claude-opus-4-1`. It is NOT supported on the 4.6/4.7/4.8 family: a request to
 * `claude-opus-4-8` (or 4.7/4.6) with `computer_20250124` is rejected with
 * `400 ... 'claude-opus-4-8' does not support tool types: computer_20250124` and the API's
 * own "did you mean" list contains no `computer_*` variant at all — computer use was dropped
 * from that tier. So the vision loop pins its own default to Sonnet 4.5 (Anthropic's
 * documented computer-use reference model, and the strongest broadly-available model that
 * accepts this tool version). The DOM driver and the rest of the repo keep using
 * `claude-opus-4-8`; only this loop, which actually declares the computer tool, overrides.
 * Callers can still pass `model` explicitly (e.g. `claude-opus-4-5`) to override.
 */
const DEFAULT_MODEL = "claude-sonnet-4-5";

/** Max output tokens per turn. Computer-use turns are small (a few tool calls). */
const DEFAULT_MAX_TOKENS = 4096;

/**
 * Conservative USD-per-million-token prices used to self-report turn cost for the maxUsd
 * guard. Sonnet-4.5-class input/output rates ($3 / $15 per MTok per the claude-api skill's
 * model table), matching the loop's DEFAULT_MODEL; cache discounts are ignored so the figure
 * is an UPPER bound — the guard stops EARLY rather than overspending. Kept local (not imported
 * from model.ts) so the vision loop's budget reflects the computer-use model it actually runs.
 * If a caller overrides `model` to a pricier tier (e.g. Opus 4.5 at $5/$25), the guard simply
 * under-reports cost and stops a little late — acceptable for a conservative budget bound, and
 * the hard maxSteps cap still bounds the run.
 */
const INPUT_USD_PER_MTOK = 3;
const OUTPUT_USD_PER_MTOK = 15;

// ---------------------------------------------------------------------------
// Public config / result
// ---------------------------------------------------------------------------

/**
 * Why the vision loop stopped — mirrors the DOM loop's `StoppedReason` spirit but is its
 * own enum (the vision loop has no `finish` tool; it ends when the model ends its turn or
 * a cap trips).
 */
export type VisionStoppedReason =
  /** The model ended its turn with no further tool calls (task believed complete). */
  | "end_turn"
  /** The step cap was reached. */
  | "max_steps"
  /** The USD budget was reached. */
  | "max_usd";

/** Injectable Anthropic transport seam (shaped like `client.beta.messages.create`). */
export type ComputerUseTransport = (params: unknown) => Promise<unknown>;

export interface VisionLoopConfig {
  /** The natural-language goal the model should accomplish on the page. */
  goal: string;
  /** Start URL — navigated to before the first screenshot. */
  url: string;

  /**
   * Model id. Defaults to `claude-sonnet-4-5` — the vision loop's own default, NOT the repo
   * default `claude-opus-4-8`, because `computer_20250124` is only supported on the 4.5/4.1
   * tier (see DEFAULT_MODEL). Override with any computer-use-capable model (e.g.
   * `claude-opus-4-5`, `claude-haiku-4-5`).
   */
  model?: string;
  /** Anthropic API key. Ignored when `transport` is supplied. */
  apiKey?: string;
  /**
   * Injected low-level create fn (tests pass a fake; prod omits it to use the SDK's
   * `client.beta.messages.create` with the computer-use beta header). Mirrors the DOM
   * model's `AnthropicTransport` seam so the loop is unit-testable with no network.
   */
  transport?: ComputerUseTransport;
  /** Max output tokens per turn (default 4096). */
  maxTokens?: number;

  /**
   * Computer-tool display size. Pins the page viewport AND the tool def's
   * `display_width_px`/`display_height_px` so coordinates map 1:1. Defaults to 1280x800.
   */
  display?: { width: number; height: number; number?: number };

  // --- MANDATORY guards (spec: "A maxSteps / maxUsd guard is mandatory") ---
  /** Hard cap on model turns; the loop stops with `max_steps` when reached. */
  maxSteps: number;
  /** Hard cap on combined visual-model and checkpoint advisory USD cost. */
  maxUsd: number;

  // --- Page opening (honored by withDrivablePage) ---
  /** Browser runtime: "playwright" (default) or "puppeteer". */
  backend?: BackendId;
  /** Run headful (default true for vision — a real window is the norm). */
  headless?: boolean;
  /** Seed the context with an authed session (encrypted session store). */
  storageState?: unknown;
  /** Route through a proxy URL. */
  proxy?: string;

  /**
   * Injected page (tests). When provided, the loop drives THIS page and does NOT open or
   * close a browser — exactly parallel to how the DOM loop is tested with a fake driver.
   * The dispatcher is built over it via the backend-appropriate adapter (see `pageBackend`).
   */
  page?: unknown;
  /**
   * Which adapter to wrap an injected `page` with: "playwright" (default) or "puppeteer".
   * Ignored when `page` is omitted (the real path wraps via core's `withDrivablePage`,
   * which returns a Playwright-typed page on either backend's drivable opener).
   */
  pageBackend?: BackendId;

  /** Injectable timer for the dispatcher's `wait` action (tests pass a no-op). */
  sleep?: (ms: number) => Promise<void>;
  /** Optional advisory browser checkpoint judge. It never dispatches browser actions. */
  browserCheckpoint?: BrowserCheckpointJudge;
  /** Per-checkpoint timeout for the optional checkpoint advisory call. */
  browserCheckpointTimeoutMs?: number;
}

/** One transcript step the loop records, for diagnostics / the caller's audit. */
export interface VisionStep {
  /** Model turn index (0-based). */
  turn: number;
  /** Any assistant text emitted this turn. */
  text: string;
  /** The computer actions the model requested this turn (parsed). */
  actions: ComputerAction[];
  /** Provider stop reason for the turn. */
  stopReason: string;
  /** Self-reported USD cost of this turn. */
  usdCost: number;
  /** Optional browser checkpoint used to plan this turn. */
  browserCheckpoint?: BrowserCheckpointAssessment;
}

export interface VisionLoopResult {
  /** Why the loop stopped. */
  stoppedReason: VisionStoppedReason;
  /** Number of model turns executed. */
  steps: number;
  /** Visual-model USD spent. */
  usdSpent: number;
  /** Checkpoint advisory USD spent, kept separate for the caller's ledger. */
  checkpointUsdSpent?: number;
  /** Final page URL when the loop ended. */
  finalUrl: string;
  /** Concatenated assistant text across all turns (the model's running narration/answer). */
  finalText: string;
  /** Per-turn transcript for diagnostics. */
  transcript: VisionStep[];
}

// ---------------------------------------------------------------------------
// Raw model input -> ComputerAction parser
// ---------------------------------------------------------------------------

/**
 * Parse a raw `computer` tool_use `input` (emitted by the model as `unknown`) into the
 * dispatcher's `ComputerAction` value type. The dispatcher is intentionally pure over its
 * own union (see vision-driver.ts), so the loop owns the validation boundary: a malformed
 * action is rejected with a descriptive error here, which the loop turns into an `is_error`
 * tool_result the model can react to (rather than crashing the run).
 *
 * The shapes mirror the `computer_20250124` action vocabulary: `action` discriminator plus
 * `coordinate` / `start_coordinate` (`[x, y]` tuples), `text`, `scroll_direction` +
 * `scroll_amount`, and `duration`.
 */
export function parseComputerAction(input: unknown): ComputerAction {
  if (typeof input !== "object" || input === null) {
    throw new Error(`computer action input must be an object, got ${typeof input}`);
  }
  const obj = input as Record<string, unknown>;
  const action = obj.action;
  if (typeof action !== "string") {
    throw new Error("computer action missing string `action` field");
  }

  // Coerce a raw `[x, y]` value to a Coordinate, validating it's a 2-number tuple.
  const coord = (v: unknown, field: string): Coordinate => {
    if (
      !Array.isArray(v) ||
      v.length !== 2 ||
      typeof v[0] !== "number" ||
      typeof v[1] !== "number"
    ) {
      throw new Error(`computer action \`${field}\` must be an [x, y] number tuple`);
    }
    return [v[0], v[1]];
  };

  switch (action) {
    case "screenshot":
    case "cursor_position":
      return { action };

    case "mouse_move":
    case "left_click":
    case "right_click":
    case "middle_click":
    case "double_click":
      return { action, coordinate: coord(obj.coordinate, "coordinate") };

    case "left_click_drag":
      return {
        action,
        start_coordinate: coord(obj.start_coordinate, "start_coordinate"),
        coordinate: coord(obj.coordinate, "coordinate"),
      };

    case "type":
    case "key": {
      if (typeof obj.text !== "string") {
        throw new Error(`computer action \`${action}\` requires a string \`text\``);
      }
      return { action, text: obj.text };
    }

    case "scroll": {
      const dir = obj.scroll_direction;
      if (dir !== "up" && dir !== "down" && dir !== "left" && dir !== "right") {
        throw new Error("computer scroll requires `scroll_direction` of up|down|left|right");
      }
      const amount = obj.scroll_amount;
      if (typeof amount !== "number") {
        throw new Error("computer scroll requires a numeric `scroll_amount`");
      }
      return {
        action,
        scroll_direction: dir as ScrollDirection,
        scroll_amount: amount,
        // `coordinate` is optional on scroll (position the cursor before scrolling).
        ...(obj.coordinate !== undefined
          ? { coordinate: coord(obj.coordinate, "coordinate") }
          : {}),
      };
    }

    case "wait": {
      // Computer-use `wait` carries a `duration` in seconds.
      const duration = typeof obj.duration === "number" ? obj.duration : 1;
      return { action, duration };
    }

    default:
      throw new Error(`unsupported computer action: ${action}`);
  }
}

// ---------------------------------------------------------------------------
// SDK request/response shapes (the typed beta computer-use surface)
// ---------------------------------------------------------------------------

/** The typed computer tool definition (verified against BetaToolComputerUse20250124). */
function computerToolDef(display: {
  width: number;
  height: number;
  number?: number;
}): Anthropic.Beta.BetaToolComputerUse20250124 {
  return {
    type: COMPUTER_TOOL_TYPE,
    name: COMPUTER_TOOL_NAME,
    display_width_px: display.width,
    display_height_px: display.height,
    ...(display.number !== undefined ? { display_number: display.number } : {}),
  };
}

/** Minimal shape we read off a raw beta message response. */
interface RawBetaMessage {
  content?: Array<Record<string, unknown>>;
  stop_reason?: unknown;
  usage?: { input_tokens?: number; output_tokens?: number };
}

/** Per-turn parse of the model response: text + computer tool_use blocks + cost. */
interface ParsedTurn {
  text: string;
  /** Each computer tool_use, kept with its id so we can answer with a matching tool_result. */
  toolUses: Array<{ id: string; action: ComputerAction }>;
  /** Raw tool_use blocks (echoed back verbatim into the assistant turn we append). */
  rawAssistantContent: unknown[];
  stopReason: string;
  usdCost: number;
}

function computeUsd(inputTokens: number, outputTokens: number): number {
  return (
    (inputTokens / 1_000_000) * INPUT_USD_PER_MTOK +
    (outputTokens / 1_000_000) * OUTPUT_USD_PER_MTOK
  );
}

// (Response parsing is done by `parseTurnSafe` below, which — unlike a throw-on-first-bad
//  -input parser — records a single malformed `computer` tool input as a recoverable
//  `parseError` so the loop can answer it with an is_error tool_result and keep going.)

// ---------------------------------------------------------------------------
// Tool_result construction
// ---------------------------------------------------------------------------

/**
 * Build the `tool_result` content for a dispatched action. A `screenshot` action carries
 * the base64 PNG as an image block (the canonical computer-use screenshot shape); every
 * other action carries its short text note. The loop wraps this in a
 * `{ type: "tool_result", tool_use_id, content }` block.
 */
function toolResultContent(result: {
  screenshot?: string;
  text?: string;
}): unknown[] {
  const content: unknown[] = [];
  if (result.screenshot) {
    content.push({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: result.screenshot },
    });
  }
  if (result.text) {
    content.push({ type: "text", text: result.text });
  }
  // Always return at least an empty-ish acknowledgement so the model gets a result.
  if (content.length === 0) content.push({ type: "text", text: "ok" });
  return content;
}

function actionSummary(action: ComputerAction): string {
  switch (action.action) {
    case "scroll":
      return `scroll ${action.scroll_direction}`;
    case "left_click":
    case "right_click":
    case "middle_click":
    case "double_click":
    case "left_click_drag":
    case "mouse_move":
    case "screenshot":
    case "cursor_position":
      return action.action;
    case "type":
      return "type action";
    case "key":
      return "key action";
    case "wait":
      return "wait action";
  }
}

// ---------------------------------------------------------------------------
// The loop
// ---------------------------------------------------------------------------

/**
 * Build the transport. When a fake `transport` is injected we use it verbatim (tests). In
 * production we construct an Anthropic client and call `client.beta.messages.create` with
 * the `computer-use-2025-01-24` beta header — this is the typed beta path the installed
 * SDK 0.39.0 supports, so no SDK bump is needed.
 */
function resolveTransport(config: VisionLoopConfig): ComputerUseTransport {
  if (config.transport) return config.transport;
  return (params: unknown) => {
    const client = new Anthropic({ apiKey: config.apiKey });
    return client.beta.messages.create(
      params as Parameters<typeof client.beta.messages.create>[0],
    ) as Promise<unknown>;
  };
}

/**
 * Open the headful page and build the dispatcher over it. When a `page` is injected we
 * wrap it with the requested adapter and skip opening/closing a browser (test path).
 * Otherwise we open via core's `withDrivablePage`, pinning the viewport to the display
 * size for 1:1 coordinates, and wrap the returned page with the Playwright adapter (the
 * drivable opener returns a Playwright-typed page on both backends — see
 * `withDrivablePage`'s contract).
 */
export async function openVisionPage(
  config: VisionLoopConfig,
  display: { width: number; height: number },
): Promise<{
  driver: VisionDriver;
  page: DriverPage;
  /** Navigate the page (the dispatcher is mouse/keyboard-only, so the loop goes through here). */
  goto: (url: string) => Promise<void>;
  url: () => string;
  close: () => Promise<void>;
}> {
  const sleepOpt = config.sleep !== undefined ? { sleep: config.sleep } : {};

  if (config.page !== undefined) {
    // Injected page (tests): wrap with the requested adapter, no browser lifecycle.
    const driverPage =
      config.pageBackend === "puppeteer"
        ? createPuppeteerDriverPage(config.page as never)
        : createPlaywrightDriverPage(config.page as never);
    const driver = createVisionDriver(driverPage, sleepOpt);
    return {
      driver,
      page: driverPage,
      goto: (target: string) => driverPage.goto(target, { waitUntil: "domcontentloaded" }),
      url: () => driverPage.url(),
      close: async () => {
        /* injected page is the caller's to close */
      },
    };
  }

  // Real path: open a headful drivable page with the viewport pinned to the display size.
  const backend: BackendId = config.backend ?? "playwright";
  const drivable: DrivablePage = await withDrivablePage({
    headless: config.headless ?? false,
    viewport: display,
    ...(config.backend !== undefined ? { backend: config.backend } : {}),
    ...(config.storageState !== undefined ? { storageState: config.storageState } : {}),
    ...(config.proxy !== undefined ? { proxy: config.proxy } : {}),
  });
  // Pick the adapter that MATCHES the runtime page, exactly like the DOM path
  // (`defaultRunAgent` in mcp-server). `DrivablePage.page` is TYPED as a Playwright `Page`
  // on the struct, but on the puppeteer backend it is a Puppeteer page at RUNTIME — so the
  // Playwright adapter is wrong there. The visible symptom was `screenshotPng()`: the
  // Playwright adapter returns `page.screenshot(...)` verbatim, which on a Puppeteer page is
  // a `Uint8Array` (not a Node `Buffer`); its `.toString("base64")` yields a comma-joined
  // byte string, not base64 — which the Anthropic API rejects as "invalid base64 data". The
  // Puppeteer adapter wraps the shot in `Buffer.from(...)`, so selecting by backend fixes the
  // screenshot encoding (and every other Puppeteer-vs-Playwright call difference) on the
  // vision path. Default backend is "playwright" so the existing default is byte-for-byte
  // unchanged.
  const driverPage =
    backend === "puppeteer"
      ? createPuppeteerDriverPage(drivable.page as unknown as PuppeteerPage)
      : createPlaywrightDriverPage(drivable.page);
  const driver = createVisionDriver(driverPage, sleepOpt);
  return {
    driver,
    page: driverPage,
    goto: (target: string) => driverPage.goto(target, { waitUntil: "domcontentloaded" }),
    url: () => driverPage.url(),
    close: () => drivable.close(),
  };
}

/**
 * Run the Computer-Use (vision) loop to completion.
 *
 * Flow (Architecture §3):
 *   1. Open a headful page, viewport pinned to the display size; navigate to the start URL.
 *   2. Send the goal + a first screenshot with the `computer` tool declared (beta header).
 *   3. On each turn: for every `computer` tool_use the model emitted, dispatch it onto the
 *      page, then answer with a tool_result (screenshot for `screenshot`, text otherwise).
 *      Re-send the transcript. Loop until `end_turn` or a maxSteps/maxUsd guard trips.
 */
export async function runVisionLoop(config: VisionLoopConfig): Promise<VisionLoopResult> {
  // Fail before opening a browser, and say what is missing. The vision loop is
  // the one path that still requires Anthropic — it drives the Computer Use
  // beta, which no other provider implements — so on a Hermes-configured
  // install there is legitimately no ANTHROPIC_API_KEY, and the SDK would
  // otherwise fall through to an unset env var and throw at first call, after
  // a Chromium had already been launched. som-rung-real guards this; this did
  // not.
  if (!config.transport && !config.apiKey) {
    throw new Error(
      "vision driver: ANTHROPIC_API_KEY is required. It drives Anthropic's " +
        "Computer Use beta, so unlike the DOM agent and toolgen it cannot run " +
        "on Hermes. Set ANTHROPIC_API_KEY, or use driver: \"dom\".",
    );
  }

  const model = config.model ?? DEFAULT_MODEL;
  const maxTokens = config.maxTokens ?? DEFAULT_MAX_TOKENS;
  const display = {
    width: config.display?.width ?? DEFAULT_DISPLAY_WIDTH,
    height: config.display?.height ?? DEFAULT_DISPLAY_HEIGHT,
    ...(config.display?.number !== undefined ? { number: config.display.number } : {}),
  };
  const transport = resolveTransport(config);
  const tool = computerToolDef(display);

  const { driver, page, goto, url, close } = await openVisionPage(config, display);

  const transcript: VisionStep[] = [];
  const finalTextParts: string[] = [];
  let usdSpent = 0;
  let checkpointUsdSpent = 0;
  let steps = 0;
  let stoppedReason: VisionStoppedReason = "end_turn";
  let recentAction = "initial page load";

  const getCheckpoint = async (): Promise<BrowserCheckpointAssessment | undefined> => {
    if (!config.browserCheckpoint) return undefined;
    try {
      const evidence = await collectBrowserCheckpointEvidence(page, {
        goal: config.goal,
        recentAction,
      });
      const assessment = await config.browserCheckpoint.assess(
        evidence,
        config.browserCheckpointTimeoutMs,
      );
      checkpointUsdSpent += assessment.costUsd ?? 0;
      return assessment;
    } catch {
      // The checkpoint is advisory. A page that cannot be inspected or a provider failure must never
      // change the deterministic visual-loop behavior.
      return { recommendation: "unavailable" };
    }
  };

  try {
    // Navigate to the start URL FIRST (the dispatcher is browser-scoped mouse/keyboard
    // only — it has no navigate action by design — so the loop owns the goto), then take
    // the first screenshot to seed the conversation.
    await goto(config.url);

    // The conversation transcript, in Anthropic beta message-param shape.
    const messages: Array<{ role: "user" | "assistant"; content: unknown }> = [];

    // First user turn: the goal text + the first screenshot of the navigated page.
    const firstShot = await driver.dispatch({ action: "screenshot" });
    messages.push({
      role: "user",
      content: [
        { type: "text", text: config.goal },
        {
          type: "image",
          source: {
            type: "base64",
            media_type: "image/png",
            data: firstShot.screenshot ?? "",
          },
        },
      ],
    });

    let checkpointForTurn: BrowserCheckpointAssessment | undefined;
    let initialCheckpointPending = true;

    // Main loop.
    for (;;) {
      // Guard: step cap.
      if (steps >= config.maxSteps) {
        stoppedReason = "max_steps";
        break;
      }
      // Guard: cost cap (checked BEFORE the next paid model call).
      if (usdSpent + checkpointUsdSpent >= config.maxUsd) {
        stoppedReason = "max_usd";
        break;
      }

      if (initialCheckpointPending) {
        checkpointForTurn = await getCheckpoint();
        initialCheckpointPending = false;
        if (usdSpent + checkpointUsdSpent >= config.maxUsd) {
          stoppedReason = "max_usd";
          break;
        }
        const advisory = checkpointForTurn
          ? browserCheckpointAdvisory(checkpointForTurn)
          : undefined;
        if (advisory) {
          (messages[0]!.content as unknown[]).push({ type: "text", text: advisory });
        }
      }

      const req = {
        model,
        max_tokens: maxTokens,
        tools: [tool],
        betas: [COMPUTER_USE_BETA_HEADER],
        messages,
      };

      // Transport errors (network/auth/4xx) propagate — there's no tool_use to answer. A
      // single MALFORMED tool input does NOT throw: parseTurnSafe records it as
      // `parsed.parseError` so the loop can answer that one tool_use with an is_error
      // tool_result and continue (the model self-corrects).
      const raw = await transport(req);
      const parsed: ParsedTurnSafe = parseTurnSafe(raw);
      const parseErrors = parsed.parseErrors;

      steps += 1;
      usdSpent += parsed.usdCost;
      if (parsed.text) finalTextParts.push(parsed.text);
      transcript.push({
        turn: steps - 1,
        text: parsed.text,
        actions: parsed.toolUses.map((t) => t.action),
        stopReason: parsed.stopReason,
        usdCost: parsed.usdCost,
        ...(checkpointForTurn ? { browserCheckpoint: checkpointForTurn } : {}),
      });
      checkpointForTurn = undefined;

      // Append the assistant turn verbatim so tool_use ids line up with our tool_results.
      messages.push({ role: "assistant", content: parsed.rawAssistantContent });

      // No tool calls => the model ended its turn (task believed complete).
      if (parsed.toolUses.length === 0 && parseErrors.length === 0) {
        stoppedReason = "end_turn";
        break;
      }

      // Dispatch each computer action and collect tool_results.
      const toolResults: unknown[] = [];

      // Answer EVERY malformed tool_use with an error so the model can correct itself and no
      // tool_use block is left stranded (an unanswered tool_use makes the next call a 400).
      for (const pe of parseErrors) {
        toolResults.push({
          type: "tool_result",
          tool_use_id: pe.id,
          content: [{ type: "text", text: `error: ${pe.message}` }],
          is_error: true,
        });
      }

      for (const { id, action } of parsed.toolUses) {
        recentAction = actionSummary(action);
        try {
          const result = await driver.dispatch(action);
          toolResults.push({
            type: "tool_result",
            tool_use_id: id,
            content: toolResultContent(result),
          });
        } catch (err) {
          // A dispatch failure (e.g. an out-of-range coordinate) is reported as an error
          // tool_result so the model adapts — the run does NOT stop on a single failure.
          const message = err instanceof Error ? err.message : String(err);
          toolResults.push({
            type: "tool_result",
            tool_use_id: id,
            content: [{ type: "text", text: `error: ${message}` }],
            is_error: true,
          });
        }
      }

      const canContinue = steps < config.maxSteps && usdSpent + checkpointUsdSpent < config.maxUsd;
      checkpointForTurn = canContinue ? await getCheckpoint() : undefined;
      const advisory = checkpointForTurn
        ? browserCheckpointAdvisory(checkpointForTurn)
        : undefined;
      // Next user turn carries all tool_results (one user message per assistant turn).
      messages.push({
        role: "user",
        content: [
          ...(advisory ? [{ type: "text", text: advisory }] : []),
          ...toolResults,
        ],
      });
    }

    return {
      stoppedReason,
      steps,
      usdSpent,
      checkpointUsdSpent,
      finalUrl: url(),
      finalText: finalTextParts.join(""),
      transcript,
    };
  } finally {
    await close();
  }
}

// ---------------------------------------------------------------------------
// parseTurnSafe — wraps parseTurn so a single malformed tool input becomes a
// recorded parseError instead of throwing the whole turn away.
// ---------------------------------------------------------------------------

interface ParsedTurnSafe extends ParsedTurn {
  /**
   * One entry per computer tool_use whose input was malformed (id + message). Empty when
   * every tool_use parsed. EVERY malformed tool_use is recorded (not just the first) so the
   * loop can answer each with an is_error tool_result — the Anthropic API rejects a turn if
   * ANY assistant tool_use block is left without a matching tool_result.
   */
  parseErrors: Array<{ id: string; message: string }>;
}

/**
 * Like parseTurn, but if a `computer` tool_use input fails validation we record the failing
 * tool_use id + message in `parseErrors` and keep the other (valid) tool_uses, rather than
 * throwing the entire response away. This lets the loop answer each bad call with an
 * `is_error` tool_result so the model self-corrects. EVERY malformed tool_use is recorded
 * (not just the first): a turn can batch several tool_uses, and the API rejects the next
 * request if ANY assistant tool_use block is left unanswered. A non-tool parse problem
 * (e.g. response not an object) still throws.
 */
function parseTurnSafe(raw: unknown): ParsedTurnSafe {
  const r = (raw ?? {}) as RawBetaMessage;
  const blocks = Array.isArray(r.content) ? r.content : [];
  const textParts: string[] = [];
  const toolUses: Array<{ id: string; action: ComputerAction }> = [];
  const parseErrors: Array<{ id: string; message: string }> = [];

  for (const block of blocks) {
    if (block.type === "text" && typeof block.text === "string") {
      textParts.push(block.text);
    } else if (block.type === "tool_use" && block.name === COMPUTER_TOOL_NAME) {
      try {
        const action = parseComputerAction(block.input);
        toolUses.push({ id: String(block.id), action });
      } catch (err) {
        // Record EVERY malformed tool input; the loop answers each with an error result so
        // no tool_use block is stranded (an unanswered tool_use makes the next call a 400).
        parseErrors.push({
          id: String(block.id),
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  const inputTokens = r.usage?.input_tokens ?? 0;
  const outputTokens = r.usage?.output_tokens ?? 0;

  return {
    text: textParts.join(""),
    toolUses,
    rawAssistantContent: blocks,
    stopReason:
      typeof r.stop_reason === "string" && r.stop_reason.length > 0
        ? r.stop_reason
        : "end_turn",
    usdCost: computeUsd(inputTokens, outputTokens),
    parseErrors,
  };
}
