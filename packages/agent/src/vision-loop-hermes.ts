/**
 * @hypercrawl/agent — vision-loop-hermes.ts.
 *
 * The vision driver, on a Hermes that can see, with no Anthropic dependency.
 *
 * ## Why this exists
 *
 * `vision-loop.ts` drives Anthropic's Computer Use beta: tool type
 * `computer_20250124`, the `computer-use-2025-01-24` beta header, and only the
 * Claude models that support it. That is a proprietary tool protocol, so an
 * install with no Anthropic credential had no vision at all — the DOM agent and
 * toolgen ran on Hermes and `driver: "vision"` did not.
 *
 * ## What is shared, and what is new
 *
 * Everything below the model is reused verbatim. `openVisionPage` pins the
 * viewport to the display size (the thing coordinate fidelity depends on) and
 * `createVisionDriver`'s dispatcher executes a `ComputerAction` against the
 * page. Neither knows or cares which model produced the action. So the new code
 * here is three things: a prompt, a parser, and a loop.
 *
 * ## The shim, and why it is a small vocabulary
 *
 * Hermes has no native tool calling, so actions come back as JSON in text — the
 * same approach `model-hermes.ts` takes for the DOM loop. The vocabulary here is
 * deliberately much smaller than Computer Use's: click, double_click, type, key,
 * scroll, wait, done. A screenshot plus seven verbs is a far easier ask than the
 * DOM shim's rendered transcript plus JSON tool schemas, and it measured that
 * way — see the note on accuracy below.
 *
 * ## What was measured before this was written
 *
 * Against hermes-model on a real page at 1280x900, asked for the centre of
 * elements identified by their visible text: 5 of 6 inside the target's bounding
 * box, median error 6px, stable to ±1-2px across repeat runs. The one miss was a
 * visually-hidden skip-link at x=-9909, which was not on screen to point at.
 * Asked instead for a next ACTION given a goal, it returned the right verb and a
 * usable coordinate on all four goals tried, including "done" when told there
 * was nothing left to do.
 *
 * That is the capability this loop needs. It is NOT a claim that it matches
 * Computer Use on a dense application UI: the measurements are from a simple
 * static page, and a virtualised, overlay-heavy composer is a harder visual
 * problem. Treat the Anthropic loop as the stronger driver where a key exists.
 */

import type { ComputerAction, Coordinate, VisionDriver } from "./vision-driver.js";
import {
  openVisionPage,
  type VisionLoopConfig,
  type VisionLoopResult,
  type VisionStep,
  type VisionStoppedReason,
} from "./vision-loop.js";
import {
  browserCheckpointAdvisory,
  collectBrowserCheckpointEvidence,
  type BrowserCheckpointAssessment,
} from "./browser-checkpoint.js";

/**
 * Transport seam: takes the system prompt, the turn's user text, and a base64
 * PNG (no `data:` prefix), and returns the model's raw reply. Injected so the
 * loop is unit-testable with no browser and no network, mirroring
 * `ComputerUseTransport`.
 */
export type HermesVisionTransport = (args: {
  system: string;
  text: string;
  screenshotBase64: string;
  model?: string;
  maxTokens?: number;
}) => Promise<string>;

export interface HermesVisionLoopConfig extends VisionLoopConfig {
  /** Base URL of the Hermes serving vision. Ignored when `visionTransport` is given. */
  hermesUrl?: string;
  /** Bearer token for that Hermes. */
  hermesToken?: string;
  /** Injected transport (tests). Omit in production to use the HTTP default. */
  visionTransport?: HermesVisionTransport;
  /**
   * Wall-clock cap. The base config has maxSteps and maxUsd; maxUsd cannot end
   * a flat-cost local run, so a clock is the second real bound here.
   */
  timeoutMs?: number;
  /**
   * How long to let the page settle after navigating, before the first
   * screenshot. Default 2s.
   *
   * Heavy apps need far more than that: an authenticated facebook.com serves a
   * splash screen for about THIRTY-FIVE seconds in a headless browser before
   * painting anything, while its DOM already contains a feed and a composer.
   * The model reads that splash correctly and answers `wait`, but at a couple
   * of seconds per turn it exhausts maxSteps before the page arrives — a
   * budget spent watching a logo. Raise this for such a target instead.
   */
  settleMs?: number;
  /**
   * How long to wait after dispatching an action before the next screenshot.
   * Default 700ms.
   *
   * Without it the model photographs the page mid-response and concludes its
   * action did nothing. On LinkedIn that was unmistakable: five consecutive
   * clicks on "Start a post", every one on target, because each screenshot was
   * taken before the composer could animate in. The repeated clicks then
   * fought the dialog open and shut, so the run ended with a correct
   * coordinate, a correct intent, and an empty editor.
   *
   * A UI that animates needs longer. This is the dial for it.
   */
  actionSettleMs?: number;
}

/** Pixels per scroll "click", matching vision-driver's own conversion. */
const PIXELS_PER_SCROLL_CLICK = 100;

const DEFAULT_DISPLAY_WIDTH = 1280;
const DEFAULT_DISPLAY_HEIGHT = 900;
const DEFAULT_MAX_TOKENS = 512;

/**
 * The action vocabulary, as the model sees it.
 *
 * Kept to seven verbs on purpose. Computer Use exposes a dozen including
 * middle-click, drag and cursor_position; a small local model asked for that
 * surface picks wrong verbs, and none of the omitted ones are needed to fill in
 * a form and submit it. `done` is the only way to end the run, which mirrors
 * the DOM shim's `finish` — without an explicit terminator the loop spins to
 * max_steps and returns nothing.
 */
export function buildVisionSystemPrompt(width: number, height: number): string {
  return [
    "You operate a web browser by looking at screenshots. You are shown the",
    `current ${width}x${height} viewport. Reply with EXACTLY ONE action as JSON`,
    "and nothing else — no explanation before or after it.",
    "",
    "Actions:",
    '  {"action":"click","x":<int>,"y":<int>,"why":"<short>"}',
    '  {"action":"double_click","x":<int>,"y":<int>,"why":"<short>"}',
    '  {"action":"type","text":"<text>","why":"<short>"}',
    '  {"action":"key","key":"<Enter|Tab|Escape|Backspace>","why":"<short>"}',
    '  {"action":"scroll","dy":<int>,"why":"<short>"}   // negative scrolls up',
    '  {"action":"wait","seconds":<int>,"why":"<short>"}',
    '  {"action":"done","why":"<short>"}',
    "",
    "Coordinates are pixels from the TOP-LEFT of the image.",
    "Click the centre of what you are aiming at.",
    "`type` goes to whatever is currently focused, so click a field first.",
    "Answer `done` as soon as the goal is met, and also when the goal cannot be",
    "achieved on this page — a wrong action repeated is worse than stopping.",
  ].join("\n");
}

/** A parsed action plus the model's stated reason, for the transcript. */
export interface ParsedVisionAction {
  /** The dispatcher-ready action, or null for `done`. */
  action: ComputerAction | null;
  /** True when the model said the run is over. */
  done: boolean;
  /** The model's `why`, kept for diagnostics. */
  why: string;
}

/**
 * Parse one model reply into a dispatcher action.
 *
 * Tolerant of the wrappers a text model adds — prose before the JSON, a fenced
 * block, a trailing sentence — because rejecting those costs a whole step and
 * the content is usually fine. Genuinely unparseable input throws, so the loop
 * can put the error in front of the model on the next turn rather than
 * dispatching something invented.
 */
export function parseHermesVisionAction(raw: string): ParsedVisionAction {
  const text = (raw ?? "").trim();
  // Last JSON object wins: a model that narrates before answering puts the
  // answer last, and a stray `{` in the prose would otherwise capture.
  const matches = [...text.matchAll(/\{[^{}]*\}/g)].map((m) => m[0]);
  let parsed: Record<string, unknown> | null = null;
  for (const candidate of matches.reverse()) {
    try {
      const o = JSON.parse(candidate) as Record<string, unknown>;
      if (typeof o.action === "string") {
        parsed = o;
        break;
      }
    } catch {
      // try the next candidate
    }
  }
  if (!parsed) {
    throw new Error(`no action JSON in reply: ${JSON.stringify(text).slice(0, 160)}`);
  }

  const why = typeof parsed.why === "string" ? parsed.why : "";
  const name = String(parsed.action);
  const at = (): Coordinate => {
    const x = Number(parsed!.x);
    const y = Number(parsed!.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error(`${name} needs numeric x and y, got ${JSON.stringify(parsed)}`);
    }
    return [Math.round(x), Math.round(y)];
  };

  switch (name) {
    case "done":
      return { action: null, done: true, why };
    case "click":
      return { action: { action: "left_click", coordinate: at() }, done: false, why };
    case "double_click":
      return { action: { action: "double_click", coordinate: at() }, done: false, why };
    case "type": {
      const t = parsed.text;
      if (typeof t !== "string") throw new Error("type needs a string `text`");
      return { action: { action: "type", text: t }, done: false, why };
    }
    case "key": {
      // The dispatcher speaks xdotool-ish names; Enter is the one the model
      // reaches for and the one Computer Use calls Return.
      const k = String(parsed.key ?? parsed.text ?? "").trim();
      if (!k) throw new Error("key needs a `key`");
      const mapped = k.toLowerCase() === "enter" ? "Return" : k;
      return { action: { action: "key", text: mapped }, done: false, why };
    }
    case "scroll": {
      const dy = Number(parsed.dy);
      if (!Number.isFinite(dy)) throw new Error("scroll needs a numeric `dy`");
      const clicks = Math.max(1, Math.round(Math.abs(dy) / PIXELS_PER_SCROLL_CLICK));
      return {
        action: {
          action: "scroll",
          scroll_direction: dy < 0 ? "up" : "down",
          scroll_amount: clicks,
        },
        done: false,
        why,
      };
    }
    case "wait": {
      const secs = Number(parsed.seconds ?? parsed.duration ?? 1);
      return {
        action: { action: "wait", duration: Number.isFinite(secs) ? Math.max(0, secs) : 1 },
        done: false,
        why,
      };
    }
    default:
      throw new Error(`unknown action ${JSON.stringify(name)}`);
  }
}

/** The default HTTP transport: an OpenAI-shaped chat completion with an image. */
function makeVisionTransport(baseUrl: string, token?: string): HermesVisionTransport {
  const root = baseUrl.replace(/\/+$/, "");
  return async ({ system, text, screenshotBase64, model, maxTokens }) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetch(`${root}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        ...(model ? { model } : {}),
        max_tokens: maxTokens ?? DEFAULT_MAX_TOKENS,
        // Same reason model-hermes pins it: an action loop that answers
        // differently on identical input is untestable and unreproducible.
        temperature: 0,
        messages: [
          { role: "system", content: system },
          {
            role: "user",
            content: [
              { type: "text", text },
              {
                type: "image_url",
                image_url: { url: `data:image/png;base64,${screenshotBase64}` },
              },
            ],
          },
        ],
      }),
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).slice(0, 200);
      throw new Error(`hermes vision ${res.status} from ${root}/v1/chat/completions: ${detail}`);
    }
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: unknown } }>;
    };
    const content = json.choices?.[0]?.message?.content;
    return typeof content === "string" ? content : "";
  };
}

/**
 * Run the vision loop against a Hermes.
 *
 * Same contract as `runVisionLoop`: same config, same result, same guards. The
 * budget guard is a step guard here rather than a spend guard, because a local
 * Hermes is flat-cost — `usdSpent` stays 0 and `maxUsd` cannot end the run, so
 * `maxSteps` and the wall clock are what actually bound it. That is worth
 * knowing before setting a large maxSteps against a paid model's habits.
 */
export async function runHermesVisionLoop(
  config: HermesVisionLoopConfig,
): Promise<VisionLoopResult> {
  if (!config.visionTransport && !config.hermesUrl) {
    throw new Error(
      "hermes vision driver: hermesUrl is required (HERMES_LLM_URL), or inject a visionTransport.",
    );
  }

  const display = {
    width: config.display?.width ?? DEFAULT_DISPLAY_WIDTH,
    height: config.display?.height ?? DEFAULT_DISPLAY_HEIGHT,
  };
  const transport =
    config.visionTransport ?? makeVisionTransport(config.hermesUrl!, config.hermesToken);
  const system = buildVisionSystemPrompt(display.width, display.height);

  const { driver, page, goto, url, close } = await openVisionPage(config, display);

  const transcript: VisionStep[] = [];
  let steps = 0;
  let stoppedReason: VisionStoppedReason = "end_turn";
  let checkpointUsdSpent = 0;
  const startedAt = Date.now();
  let navigationNote: string | null = null;
  let sawNavigationTrouble = false;
  let lastSignature = "";
  let repeated = 0;
  const timeoutMs = config.timeoutMs ?? 300_000;
  const narration: string[] = [];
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
      return { recommendation: "unavailable" };
    }
  };

  try {
    // A slow first navigation must not end the run. DriverPage.goto carries no
    // timeout option, so it uses the driver's 30s default — enough for a static
    // page and not for a heavy authenticated SPA, where an authenticated
    // LinkedIn feed timed out every time while the DOM was in fact usable a
    // moment later. The loop's own screenshot-and-look cycle handles the rest:
    // the model reads a blank page correctly and answers `wait`, which is the
    // right move and one it already makes unprompted.
    try {
      await goto(config.url);
    } catch (err) {
      navigationNote = `The first navigation to ${config.url} did not finish loading (${(err as Error).message.slice(0, 80)}). The page may still be usable, or may need a moment.`;
      sawNavigationTrouble = true;
    }

    // Let a slow app paint before the first screenshot, so the model is not
    // asked to act on a splash screen.
    const settleMs = config.settleMs ?? 2000;
    if (settleMs > 0) await sleep(settleMs);

    // What happened last turn, fed back as text. The screenshot shows the
    // result but not the intent, and a model that cannot see its own last
    // action repeats it — the failure the DOM shim hits as max_steps.
    let lastOutcome = navigationNote ?? "This is the first step.";

    for (;;) {
      if (steps >= config.maxSteps) {
        stoppedReason = "max_steps";
        break;
      }
      if (Date.now() - startedAt > timeoutMs) {
        stoppedReason = "max_steps";
        break;
      }

      const shot = await driver.dispatch({ action: "screenshot" });
      const screenshotBase64 = shot.screenshot ?? "";
      const browserCheckpoint = await getCheckpoint();
      if (config.browserCheckpoint && checkpointUsdSpent >= config.maxUsd) {
        stoppedReason = "max_usd";
        break;
      }
      const checkpointAdvisory = browserCheckpoint
        ? browserCheckpointAdvisory(browserCheckpoint)
        : undefined;

      // A model that cannot tell it is repeating itself will keep repeating
      // itself. Saying so plainly is cheaper than hoping the screenshot
      // conveys it, and it is what broke the five-identical-clicks loop.
      const repeatNote =
        repeated >= 2
          ? `\nYou have now tried that ${repeated} times with no visible change. Do something different: the action may have worked already, or the target may be elsewhere.`
          : "";
      const text = [
        `Goal: ${config.goal}`,
        `Current URL: ${url()}`,
        `Last step: ${lastOutcome}${repeatNote}`,
        ...(checkpointAdvisory ? [checkpointAdvisory] : []),
        "What is your next action?",
      ].join("\n");

      const raw = await transport({
        system,
        text,
        screenshotBase64,
        ...(config.model ? { model: config.model } : {}),
        ...(config.maxTokens !== undefined ? { maxTokens: config.maxTokens } : {}),
      });

      steps += 1;

      let parsedAction: ParsedVisionAction;
      try {
        parsedAction = parseHermesVisionAction(raw);
      } catch (err) {
        // Tell the model what was wrong and let it try again. Throwing here
        // would end a run over one malformed reply, and the next screenshot is
        // identical, so it costs a step and nothing else.
        lastOutcome = `Your last reply could not be used (${(err as Error).message}). Reply with one action as JSON only.`;
        transcript.push({
          turn: steps - 1,
          text: raw.slice(0, 400),
          actions: [],
          stopReason: "unparseable",
          usdCost: 0,
          ...(browserCheckpoint ? { browserCheckpoint } : {}),
        });
        continue;
      }

      if (parsedAction.why) narration.push(parsedAction.why);

      if (parsedAction.done) {
        transcript.push({
          turn: steps - 1,
          text: parsedAction.why,
          actions: [],
          stopReason: "done",
          usdCost: 0,
          ...(browserCheckpoint ? { browserCheckpoint } : {}),
        });
        stoppedReason = "end_turn";
        break;
      }

      const action = parsedAction.action!;
      recentAction = hermesActionSummary(action);
      const signature = JSON.stringify(action);
      repeated = signature === lastSignature ? repeated + 1 : 0;
      lastSignature = signature;
      let outcome = "";
      try {
        const res = await driver.dispatch(action);
        outcome = res.text ?? "ok";
      } catch (err) {
        // A dispatch failure is information, not the end: an off-screen click
        // or an unknown key is something the model can correct from.
        outcome = `failed: ${(err as Error).message}`;
      }
      // Let the page respond before it is photographed again.
      const actionSettleMs = config.actionSettleMs ?? 700;
      if (actionSettleMs > 0) await sleep(actionSettleMs);

      lastOutcome = `${describe(action)} -> ${outcome}`;
      transcript.push({
        turn: steps - 1,
        text: parsedAction.why ? `${parsedAction.why} — ${outcome}` : outcome,
        actions: [action],
        stopReason: "action",
        usdCost: 0,
        ...(browserCheckpoint ? { browserCheckpoint } : {}),
      });
    }

    return {
      stoppedReason,
      steps,
      usdSpent: 0,
      checkpointUsdSpent,
      finalUrl: url(),
      finalText: (sawNavigationTrouble && navigationNote
        ? [navigationNote, ...narration]
        : narration
      ).join("\n"),
      transcript,
    };
  } finally {
    await close();
  }
}

function hermesActionSummary(action: ComputerAction): string {
  switch (action.action) {
    case "scroll":
      return `scroll ${action.scroll_direction}`;
    case "type":
      return "type action";
    case "key":
      return "key action";
    default:
      return action.action;
  }
}

/** Injectable delay, so tests never wait in real time. */
const sleep = (ms: number): Promise<void> =>
  new Promise((r) => {
    setTimeout(r, ms);
  });

/** One-line description of a dispatched action, for the next turn's context. */
function describe(a: ComputerAction): string {
  switch (a.action) {
    case "left_click":
    case "double_click":
      return `${a.action} at (${a.coordinate[0]},${a.coordinate[1]})`;
    case "type":
      return `typed ${JSON.stringify(a.text.slice(0, 40))}`;
    case "key":
      return `pressed ${a.text}`;
    case "scroll":
      return `scrolled ${a.scroll_direction} ${a.scroll_amount}`;
    case "wait":
      return `waited ${a.duration}s`;
    default:
      return a.action;
  }
}

/** Re-exported so callers can build a driver without importing two modules. */
export type { VisionDriver };
