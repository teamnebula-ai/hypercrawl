/**
 * @hypercrawl/agent — som-rung-real.ts
 *
 * The PRODUCTION driver for the set-of-marks rung (ladder tier 4): the Anthropic
 * vision MODEL transport + the real page ASSEMBLY that together turn the pure,
 * injected-seam `runSomRung` loop (som-rung.ts) into something a deployment can
 * actually run. This is the SoM analog of `vision-loop.ts`'s real path — model
 * transport and browser wiring in one file, both behind injectable seams so the
 * whole thing is unit-tested with no network and no browser.
 *
 * MODEL (`createSomVisionModel`): a `SomModel` that shows the model the marked
 * screenshot + the numbered-mark legend and forces it to call ONE of two tools —
 * `act` (click a mark's number) or `finish` (return the data as JSON). Unlike the
 * computer-use vision loop (rung 5, `computer_20250124`, pinned to Sonnet 4.5),
 * SoM uses REGULAR vision + tool use, so it runs on the repo default
 * `claude-opus-4-8`. `tool_choice: "any"` forces a tool every turn.
 *
 * ASSEMBLY (`runSomRungReal`): open a page on the requested backend, navigate,
 * adapt the low-level `DriverPage` (evaluate + screenshotPng) AND the high-level
 * `PageDriver` (readPage → elements, click by ref) onto the single `SomRungPage`
 * seam the loop drives, run the bounded loop, then ALWAYS close the page. It NEVER
 * throws: a missing key, a browser failure, or a mid-loop error all resolve to a
 * `fallthrough`, so the acquire ladder cleanly climbs to the pure-vision rung (5)
 * — vision is the backstop — rather than crashing the whole acquisition.
 */

import Anthropic from "@anthropic-ai/sdk";
import type { Page as PuppeteerPage } from "puppeteer";
import { withDrivablePage, partialCostOf, type BackendId } from "@hypercrawl/core";
import { createPlaywrightDriverPage } from "@hypercrawl/browser";
import { createPuppeteerDriverPage } from "@hypercrawl/browser";
import { createDriver, type ElementRef } from "@hypercrawl/browser";
import {
  runSomRung,
  type SomModel,
  type SomModelReply,
  type SomRungPage,
  type SomRungResult,
} from "./som-rung.js";

// ---------------------------------------------------------------------------
// Model transport (marked screenshot + legend -> act a mark / finish with data)
// ---------------------------------------------------------------------------

/**
 * The SoM model runs on regular vision + tool use, so it uses the repo default
 * `claude-opus-4-8` (NOT the vision loop's Sonnet-4.5 pin — that constraint is
 * specific to the `computer_20250124` tool, which SoM does not declare).
 */
const SOM_DEFAULT_MODEL = "claude-opus-4-8";
/** One SoM turn is a single tool call (act/finish); a small output budget suffices. */
const SOM_DEFAULT_MAX_TOKENS = 1024;
/** Default step cap for the real rung — enough to click through a reveal, cheap when stuck. */
const SOM_DEFAULT_MAX_STEPS = 10;

/**
 * Conservative USD-per-million-token prices for the SoM model's self-reported
 * per-step cost (same method as vision-loop.ts: usage x price, cache discounts
 * ignored so the figure is an upper bound). Opus-class rates ($5 / $25 per MTok),
 * matching SOM_DEFAULT_MODEL; a cheaper override simply over-reports and the
 * budget stops early rather than overspending.
 */
const SOM_INPUT_USD_PER_MTOK = 5;
const SOM_OUTPUT_USD_PER_MTOK = 25;

/** USD cost of one SoM model turn from its `usage` block (0 when absent). */
export function somTurnUsd(raw: unknown): number {
  const usage = ((raw ?? {}) as { usage?: Record<string, unknown> }).usage ?? {};
  const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  const input =
    num(usage.input_tokens) + num(usage.cache_creation_input_tokens) + num(usage.cache_read_input_tokens);
  const output = num(usage.output_tokens);
  return (input / 1_000_000) * SOM_INPUT_USD_PER_MTOK + (output / 1_000_000) * SOM_OUTPUT_USD_PER_MTOK;
}

/** Injectable Anthropic transport seam (shaped like `client.messages.create`). */
export type SomVisionTransport = (params: unknown) => Promise<unknown>;

export interface SomVisionModelConfig {
  /** The data-extraction goal, closed over so the `SomModel` seam stays `(legend, image) -> reply`. */
  goal: string;
  /** Anthropic API key. Ignored when `transport` is supplied. */
  apiKey?: string;
  /** Model id. Defaults to `claude-opus-4-8`. */
  model?: string;
  /** Max output tokens per turn (default 1024). */
  maxTokens?: number;
  /** Injected low-level create fn (tests pass a fake; prod omits it to use the SDK). */
  transport?: SomVisionTransport;
}

/** The `act` tool: click the numbered mark that moves toward the data. */
const ACT_TOOL = {
  name: "act",
  description:
    "Click the numbered interactive element (mark) most likely to reveal the requested data — " +
    "e.g. a 'Show more' / 'Load' / 'Details' control, a tab, or an expander. Give the mark's number.",
  input_schema: {
    type: "object" as const,
    properties: {
      mark: { type: "integer", description: "The number shown on the pink mark to click." },
    },
    required: ["mark"],
  },
};

/** The `finish` tool: the data is visible; return it as JSON. */
const FINISH_TOOL = {
  name: "finish",
  description:
    "Call as soon as the requested structured data is visible in the screenshot. " +
    "Return the data itself as JSON in the `data` field.",
  input_schema: {
    type: "object" as const,
    properties: {
      data: { description: "The extracted structured data, as JSON." },
    },
    required: ["data"],
  },
};

/** The per-step prompt: goal + the numbered-mark legend + the act/finish contract. */
function somPrompt(goal: string, legend: string): string {
  return (
    `${goal}\n\n` +
    `The screenshot has numbered pink marks drawn over the page's interactive elements:\n` +
    `${legend}\n\n` +
    `If the requested data is already visible in the screenshot, call \`finish\` with it as JSON. ` +
    `Otherwise call \`act\` with the number of the ONE mark most likely to reveal it.`
  );
}

/**
 * Parse a raw Anthropic message into a `SomModelReply`. The FIRST usable tool_use
 * wins: `finish` -> finish with its data; `act` -> act on its mark (coerced to a
 * number, non-numeric -> -1). No usable tool_use (text-only, or an unknown tool)
 * -> `act` with an out-of-range mark (-1), which `resolveMark` rejects so the loop
 * falls through to pure vision — we never fabricate a `finish` from narration.
 */
export function parseSomReply(raw: unknown): SomModelReply {
  const r = (raw ?? {}) as { content?: Array<Record<string, unknown>> };
  const blocks = Array.isArray(r.content) ? r.content : [];
  for (const b of blocks) {
    if (b.type !== "tool_use") continue;
    const input = (b.input ?? {}) as Record<string, unknown>;
    if (b.name === "finish") return { kind: "finish", data: input.data };
    if (b.name === "act") {
      const mark = typeof input.mark === "number" ? input.mark : Number(input.mark);
      return { kind: "act", mark: Number.isFinite(mark) ? mark : -1 };
    }
  }
  return { kind: "act", mark: -1 };
}

/**
 * Build a `SomModel`: show the marked screenshot + legend and force one tool call
 * (`tool_choice: "any"`), returning the parsed act/finish reply. A fake `transport`
 * makes this unit-testable with no network; prod constructs an Anthropic client and
 * calls the regular `messages.create` (vision + tools; no computer-use beta).
 */
export function createSomVisionModel(config: SomVisionModelConfig): SomModel {
  const model = config.model ?? SOM_DEFAULT_MODEL;
  const maxTokens = config.maxTokens ?? SOM_DEFAULT_MAX_TOKENS;
  const transport: SomVisionTransport =
    config.transport ??
    ((params) => {
      const client = new Anthropic({ apiKey: config.apiKey });
      return client.messages.create(
        params as Parameters<typeof client.messages.create>[0],
      ) as Promise<unknown>;
    });
  return async ({ legend, imageBase64 }) => {
    const req = {
      model,
      max_tokens: maxTokens,
      tools: [ACT_TOOL, FINISH_TOOL],
      tool_choice: { type: "any" as const },
      messages: [
        {
          role: "user" as const,
          content: [
            { type: "text" as const, text: somPrompt(config.goal, legend) },
            {
              type: "image" as const,
              source: {
                type: "base64" as const,
                media_type: "image/png" as const,
                data: imageBase64,
              },
            },
          ],
        },
      ],
    };
    const raw = await transport(req);
    const costUsd = somTurnUsd(raw);
    const reply = parseSomReply(raw);
    return costUsd > 0 ? { ...reply, costUsd } : reply;
  };
}

// ---------------------------------------------------------------------------
// Real page assembly + the runnable production rung
// ---------------------------------------------------------------------------

export interface SomRunConfig {
  /** Page to run the SoM rung on. */
  url: string;
  /** The data-extraction goal handed to the model. */
  goal: string;
  /** Anthropic API key for the real model path. */
  apiKey?: string;
  /** Model id override (default `claude-opus-4-8`). */
  model?: string;
  /** Step cap for the loop (default 10). */
  maxSteps?: number;
  /** USD cap for the loop (the ladder's remaining budget); unset = step cap only. */
  maxUsd?: number;
  /** Max output tokens per model turn. */
  maxTokens?: number;
  /** Browser runtime: "playwright" (default) or "puppeteer". */
  backend?: BackendId;
  /** Run headful. Default false (headless) — SoM reads a screenshot, no window needed. */
  headless?: boolean;
  /** Seed the context with an authed session (encrypted session store). */
  storageState?: unknown;
  /** Injected Anthropic transport (tests) — bypasses the network. */
  transport?: SomVisionTransport;
  /** Injected page (tests) — bypasses the browser; the loop drives THIS `SomRungPage`. */
  somPage?: SomRungPage;
}

/** Adapt a low-level page plus its driver to the `SomRungPage` seam the loop drives. */
export function toSomPage(
  driverPage: {
    evaluate<T>(fn: string | ((arg: unknown) => T), arg?: unknown): Promise<T>;
    screenshotPng(): Promise<Buffer>;
  },
  driver: {
    readPage(): Promise<{ elements: ElementRef[] }>;
    click(target: { ref: string }): Promise<unknown>;
  },
): SomRungPage {
  return {
    // The overlay passes its marks as the argument; dropping it makes the draw throw.
    evaluate: (fn, arg) => driverPage.evaluate(fn, arg),
    screenshotPng: () => driverPage.screenshotPng(),
    snapshotElements: async () => (await driver.readPage()).elements,
    clickRef: async (ref) => {
      await driver.click({ ref });
    },
  };
}

/**
 * Open the page (or use the injected one) and adapt it to the single `SomRungPage`
 * seam the loop drives: the low-level `DriverPage` supplies evaluate + screenshotPng
 * (for the overlay compositor), and a `createDriver` over the SAME page supplies
 * readPage → elements (with x/y/w/h boxes) + click-by-ref. Returns the page + a
 * close fn (a no-op for an injected page — that one is the caller's to close).
 */
async function openSomPage(
  config: SomRunConfig,
): Promise<{ page: SomRungPage; close: () => Promise<void> }> {
  if (config.somPage) return { page: config.somPage, close: async () => {} };

  const backend: BackendId = config.backend ?? "playwright";
  const drivable = await withDrivablePage({
    headless: config.headless ?? true,
    ...(config.backend !== undefined ? { backend: config.backend } : {}),
    ...(config.storageState !== undefined ? { storageState: config.storageState } : {}),
  });
  // Pick the adapter matching the runtime page (Playwright by default; a Puppeteer
  // page comes through the same field on the puppeteer backend — see driver.ts).
  const driverPage =
    backend === "puppeteer"
      ? createPuppeteerDriverPage(drivable.page as unknown as PuppeteerPage)
      : createPlaywrightDriverPage(drivable.page);
  await driverPage.goto(config.url, { waitUntil: "domcontentloaded" });
  return { page: toSomPage(driverPage, createDriver(driverPage)), close: () => drivable.close() };
}

/**
 * Run the production set-of-marks rung end to end. NEVER throws — every failure
 * mode resolves to a `fallthrough` so the acquire ladder climbs to the pure-vision
 * rung (5), the backstop:
 *  - no key AND no injected transport -> `fallthrough` (parity with vision needing a key),
 *  - a browser/navigation failure -> `fallthrough` (logged),
 *  - a model/page error mid-loop -> `fallthrough` (logged).
 * On success the loop's `finished` / `blocked` / `fallthrough` result flows through
 * verbatim (the mcp-server maps it via `normalizeSomRung`).
 */
export async function runSomRungReal(config: SomRunConfig): Promise<SomRungResult> {
  if (!config.transport && !config.apiKey) {
    return { kind: "fallthrough", reason: "no_api_key", steps: 0 };
  }
  const model = createSomVisionModel({
    goal: config.goal,
    ...(config.apiKey !== undefined ? { apiKey: config.apiKey } : {}),
    ...(config.model !== undefined ? { model: config.model } : {}),
    ...(config.maxTokens !== undefined ? { maxTokens: config.maxTokens } : {}),
    ...(config.transport !== undefined ? { transport: config.transport } : {}),
  });

  let opened: { page: SomRungPage; close: () => Promise<void> };
  try {
    opened = await openSomPage(config);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[hypercrawl:som] open failed, falling through to vision: ${msg}`);
    return { kind: "fallthrough", reason: "open_error", steps: 0 };
  }
  try {
    return await runSomRung(opened.page, model, {
      maxSteps: config.maxSteps ?? SOM_DEFAULT_MAX_STEPS,
      ...(config.maxUsd !== undefined ? { maxUsd: config.maxUsd } : {}),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[hypercrawl:som] loop error, falling through to vision: ${msg}`);
    // Keep the spend the loop attached to the error so the ladder still charges it.
    return { kind: "fallthrough", reason: "loop_error", steps: 0, usdSpent: partialCostOf(err).costUsd };
  } finally {
    await opened.close();
  }
}
