/**
 * @hypercrawl/agent — FROZEN PUBLIC CONTRACT (browser tool list).
 *
 * The canonical set of browser tools the model sees, as Anthropic Messages-API
 * tool specs, plus a zod validator per tool's params. The HYBRID action model is
 * encoded here: targeted tools (click/type) accept ref / selector / role / text
 * AND x / y, and require at least one targeting field.
 *
 * ToolType is the single source of truth for tool names — types.ts (ToolCall,
 * ToolSpec, PageDriver mapping, GuardConfig.allowActions) all key off it.
 */

import { z } from "zod";
import type { ToolSpec } from "./types.js";

/** Canonical browser tool names. */
export const TOOL_TYPES = [
  "navigate",
  "click",
  "type",
  "scroll",
  "key",
  "open_tab",
  "switch_tab",
  "read_page",
  "screenshot",
  "solve_captcha",
  "finish",
] as const;

export type ToolType = (typeof TOOL_TYPES)[number];

/** The full set of tool types, as a typed array (e.g. for allowActions defaults). */
export const ALL_TOOL_TYPES: readonly ToolType[] = TOOL_TYPES;

/** Type guard: is `s` a known tool type. */
export function isToolType(s: string): s is ToolType {
  return (TOOL_TYPES as readonly string[]).includes(s);
}

// ---------------------------------------------------------------------------
// zod validators (one per tool) — parse ToolCall.input before driving
// ---------------------------------------------------------------------------

export const navigateParamsSchema = z.object({
  url: z.string().url(),
  waitUntil: z.enum(["load", "domcontentloaded", "networkidle"]).optional(),
});

/** Shared refinement: a targeted action needs at least one way to locate the element. */
const hasTarget = (v: {
  ref?: string;
  selector?: string;
  role?: string;
  text?: string;
  x?: number;
  y?: number;
}): boolean =>
  Boolean(
    v.ref ||
      v.selector ||
      v.role ||
      v.text ||
      (typeof v.x === "number" && typeof v.y === "number"),
  );

/**
 * `type`-specific refinement. For `type`, `text` is the VALUE being typed, NOT a
 * way to locate the field — so it must NOT count as a target (unlike `click`,
 * where `text` is a legitimate getByText / role+text locator). Without this, a
 * text-only `type` would pass validation yet carry no real locator, and the
 * driver's resolve cascade (ref -> selector -> role+text -> text) would fall
 * through to getByText(value), hunting for an element whose visible text equals
 * what we meant to type. Mirrors the value-as-locator guard in learn.ts.
 */
const hasTypeTarget = (v: {
  ref?: string;
  selector?: string;
  role?: string;
  x?: number;
  y?: number;
}): boolean =>
  Boolean(
    v.ref ||
      v.selector ||
      v.role ||
      (typeof v.x === "number" && typeof v.y === "number"),
  );

export const clickParamsSchema = z
  .object({
    ref: z.string().optional(),
    selector: z.string().optional(),
    role: z.string().optional(),
    text: z.string().optional(),
    x: z.number().optional(),
    y: z.number().optional(),
  })
  .refine(hasTarget, {
    message: "click requires a target: ref, selector, role/text, or x+y",
  });

export const typeParamsSchema = z
  .object({
    text: z.string(),
    ref: z.string().optional(),
    selector: z.string().optional(),
    role: z.string().optional(),
    clear: z.boolean().optional(),
    submit: z.boolean().optional(),
    x: z.number().optional(),
    y: z.number().optional(),
  })
  .refine(hasTypeTarget, {
    message: "type requires a target: ref, selector, role, or x+y",
  });

export const scrollParamsSchema = z.object({
  direction: z.enum(["up", "down"]),
  amount: z.number().optional(),
});

export const keyParamsSchema = z.object({
  key: z.string().min(1),
});

export const openTabParamsSchema = z.object({
  url: z.string().url().optional(),
  waitUntil: z.enum(["load", "domcontentloaded", "networkidle"]).optional(),
});

export const switchTabParamsSchema = z.object({
  index: z.number().int().nonnegative(),
});

export const readPageParamsSchema = z.object({}).strict();

export const screenshotParamsSchema = z.object({}).strict();

export const solveCaptchaParamsSchema = z.object({}).strict();

export const finishParamsSchema = z.object({
  data: z.unknown(),
  summary: z.string().optional(),
});

/** Map of tool name -> its zod validator. */
export const TOOL_VALIDATORS = {
  navigate: navigateParamsSchema,
  click: clickParamsSchema,
  type: typeParamsSchema,
  scroll: scrollParamsSchema,
  key: keyParamsSchema,
  open_tab: openTabParamsSchema,
  switch_tab: switchTabParamsSchema,
  read_page: readPageParamsSchema,
  screenshot: screenshotParamsSchema,
  solve_captcha: solveCaptchaParamsSchema,
  finish: finishParamsSchema,
} as const satisfies Record<ToolType, z.ZodTypeAny>;

/**
 * Validate a tool call's raw input against its schema. Throws ZodError on
 * mismatch (the loop catches and returns a tool_result error to the model).
 */
export function validateToolInput(name: ToolType, input: unknown): unknown {
  return TOOL_VALIDATORS[name].parse(input);
}

// ---------------------------------------------------------------------------
// Tool specs presented to the model
// ---------------------------------------------------------------------------

/** The canonical tool specs the model sees (Anthropic Messages-API shape). */
export const BROWSER_TOOL_SPECS: ToolSpec[] = [
  {
    name: "navigate",
    description:
      "Navigate the browser to an absolute URL. Use to move to a new page. " +
      "Off-allowlist hosts are refused.",
    input_schema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Absolute URL to navigate to." },
        waitUntil: {
          type: "string",
          enum: ["load", "domcontentloaded", "networkidle"],
          description: "When to consider navigation complete.",
        },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
  {
    name: "click",
    description:
      "Click an element. Prefer targeting by `ref` from a read_page snapshot " +
      "(most robust); you may also use `selector`, or `role`+`text`. As a last " +
      "resort pass `x`+`y` viewport coordinates. Provide at least one target.",
    input_schema: {
      type: "object",
      properties: {
        ref: { type: "string", description: "Stable element ref from read_page (preferred)." },
        selector: { type: "string", description: "CSS selector fallback." },
        role: { type: "string", description: "ARIA role, paired with text." },
        text: { type: "string", description: "Visible text/label, paired with role." },
        x: { type: "number", description: "Viewport x coordinate (last-resort)." },
        y: { type: "number", description: "Viewport y coordinate (last-resort)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "type",
    description:
      "Type text into a field. Target by `ref` (preferred), `selector`, `role`, " +
      "or `x`+`y`. Set `submit` true to press Enter after (e.g. submit a search). " +
      "`clear` (default true) clears the field first.",
    input_schema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Text to type." },
        ref: { type: "string", description: "Stable element ref from read_page (preferred)." },
        selector: { type: "string", description: "CSS selector fallback." },
        role: { type: "string", description: "ARIA role of the field." },
        clear: { type: "boolean", description: "Clear before typing (default true)." },
        submit: { type: "boolean", description: "Press Enter after typing." },
        x: { type: "number", description: "Viewport x coordinate (last-resort)." },
        y: { type: "number", description: "Viewport y coordinate (last-resort)." },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "scroll",
    description: "Scroll the viewport up or down to reveal more content.",
    input_schema: {
      type: "object",
      properties: {
        direction: { type: "string", enum: ["up", "down"], description: "Scroll direction." },
        amount: { type: "number", description: "Pixels to scroll (optional)." },
      },
      required: ["direction"],
      additionalProperties: false,
    },
  },
  {
    name: "key",
    description: "Press a keyboard key or chord (e.g. 'Enter', 'Escape', 'Control+A').",
    input_schema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Playwright key chord." },
      },
      required: ["key"],
      additionalProperties: false,
    },
  },
  {
    name: "open_tab",
    description:
      "Open a NEW browser tab and switch to it (it becomes the active tab). " +
      "Optionally pass `url` to load it immediately; otherwise it opens blank. " +
      "All subsequent click/type/read_page actions operate on the active tab.",
    input_schema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Optional absolute URL to load in the new tab." },
        waitUntil: {
          type: "string",
          enum: ["load", "domcontentloaded", "networkidle"],
          description: "When to consider the in-tab navigation complete.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "switch_tab",
    description:
      "Switch the active tab to an already-open tab by its zero-based `index` " +
      "(tabs are ordered by open order; the initial tab is index 0).",
    input_schema: {
      type: "object",
      properties: {
        index: { type: "number", description: "Zero-based index of the tab to activate." },
      },
      required: ["index"],
      additionalProperties: false,
    },
  },
  {
    name: "read_page",
    description:
      "Read the current page: returns a compact snapshot of interactive elements " +
      "with stable refs, plus the page markdown, title, and URL. Call this before " +
      "clicking/typing to obtain refs.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "screenshot",
    description: "Capture a PNG screenshot of the current viewport for visual grounding.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "solve_captcha",
    description:
      "Solve a visible CAPTCHA on the current page (reCAPTCHA v2/v3, hCaptcha, Cloudflare " +
      "Turnstile) via the configured solver, injecting the token into the page. Call this " +
      "ONLY when a captcha is blocking progress. After it succeeds, click the page's submit/" +
      "continue button (with `click`) to proceed. No-ops if no captcha is present or no " +
      "solver is configured.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "finish",
    description:
      "End the run. Provide `data` as your final structured answer (it will be " +
      "validated against the caller's JSON Schema when one was supplied). Optionally " +
      "include a short `summary`.",
    input_schema: {
      type: "object",
      properties: {
        data: { description: "Final structured answer (any JSON)." },
        summary: { type: "string", description: "Short natural-language recap." },
      },
      required: ["data"],
      additionalProperties: false,
    },
  },
];
