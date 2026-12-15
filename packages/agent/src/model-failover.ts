/**
 * @hypercrawl/agent — model-failover.ts.
 *
 * Wraps a primary AgentModel with a fallback, so a dead LLM backend degrades to
 * a working one instead of failing the whole DOM-agent tier.
 *
 * This exists because the failure it prevents actually happened: HERMES_LLM_URL
 * pointed at a decommissioned host whose DNS stopped resolving, and because
 * resolveAgentModel picks ONE model at resolve time, every acquire() that
 * reached tier 3 spent ~25s timing out and then reported the tier as a plain
 * error.
 *
 * Error classification (classifyModelError):
 *
 *  - **retryable** — HTTP 408/425/429/5xx, "overloaded"/"rate limit", and
 *    network/timeout failures (ECONNRESET, ETIMEDOUT, ENOTFOUND, EAI_AGAIN,
 *    fetch failed, AbortError/TimeoutError, ...). The primary is retried a
 *    bounded number of times with exponential backoff + jitter; only when the
 *    retries are exhausted does the wrapper fail over.
 *  - **fatal** — any other 4xx (400 incl. context-length, 401/403 auth, 404,
 *    413, 422). Retrying cannot help, so fail over immediately.
 *  - **unknown** — no status and no network signature. Treated like fatal
 *    (fail over at once): a needless failover costs one call on a healthy
 *    fallback, a missed one costs the whole tier.
 *
 * Latch: once the wrapper has failed over, the primary is not called again for
 * the rest of this model's lifetime (a multi-step run would otherwise pay the
 * primary's retries/timeouts on EVERY step). A new model is constructed per
 * resolve, so a recovered primary is picked up on the next run.
 *
 * When both fail, a FailoverError is thrown whose message names BOTH errors
 * (primary first) and which carries both as `primaryError` / `fallbackError`.
 * Reporting only one of them hid either the backend the operator meant to use
 * or the reason the fallback could not cover for it.
 */

import type { AgentModel, AgentMessage, AssistantTurn, ToolSpec } from "@hypercrawl/browser";

export type ModelErrorClass = "retryable" | "fatal" | "unknown";

export interface FailoverModelConfig {
  primary: AgentModel;
  fallback: AgentModel;
  /** Observability hook, fired once, on the step where the latch engages. */
  onFailover?: (error: unknown) => void;
  /** Max retries of the primary on a retryable error before failing over. Default 2. */
  maxRetries?: number;
  /** Base backoff in ms (doubles per attempt, plus up to 100% jitter). Default 250. */
  baseDelayMs?: number;
  /** Injectable sleep (tests). */
  sleep?: (ms: number) => Promise<void>;
}

/** Thrown when the primary AND the fallback both failed; names both errors. */
export class FailoverError extends Error {
  readonly primaryError: unknown;
  readonly fallbackError: unknown;
  constructor(primaryError: unknown, fallbackError: unknown) {
    super(
      `primary model failed: ${messageOf(primaryError)}; ` +
        `fallback model failed: ${messageOf(fallbackError)}`,
      { cause: primaryError },
    );
    this.name = "FailoverError";
    this.primaryError = primaryError;
    this.fallbackError = fallbackError;
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const RETRYABLE_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);

const NETWORK_MESSAGE =
  /\b(fetch failed|socket hang up|timed? ?out|timeout|network error|unreachable|overloaded|rate.?limit(ed)?|too many requests|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)\b/i;

/** Pull an HTTP status off an SDK/HTTP error object or its message. */
function statusOf(err: unknown): number | null {
  if (typeof err === "object" && err !== null) {
    const e = err as { status?: unknown; statusCode?: unknown; response?: { status?: unknown } };
    for (const v of [e.status, e.statusCode, e.response?.status]) {
      if (typeof v === "number" && v >= 100 && v <= 599) return v;
    }
  }
  const msg = messageOf(err);
  // Anthropic SDK: "429 {...}"; Hermes: "hermes 503 from ..."; generic "HTTP 502" / "status 500".
  const m =
    /^\s*(\d{3})\b/.exec(msg) ?? /\b(?:hermes|HTTP|status(?: code)?)\s*:?\s*(\d{3})\b/i.exec(msg);
  if (m) {
    const n = Number(m[1]);
    if (n >= 100 && n <= 599) return n;
  }
  return null;
}

function codesOf(err: unknown): string[] {
  const out: string[] = [];
  let cur: unknown = err;
  for (let depth = 0; depth < 4 && typeof cur === "object" && cur !== null; depth++) {
    const e = cur as { code?: unknown; name?: unknown; cause?: unknown };
    if (typeof e.code === "string") out.push(e.code);
    if (typeof e.name === "string") out.push(e.name);
    cur = e.cause;
  }
  return out;
}

/** Classify a model-call error as retryable, fatal, or unknown. */
export function classifyModelError(err: unknown): ModelErrorClass {
  const status = statusOf(err);
  if (status !== null) {
    if (status === 408 || status === 425 || status === 429 || status >= 500) return "retryable";
    if (status >= 400) return "fatal";
  }
  const codes = codesOf(err);
  if (codes.some((c) => RETRYABLE_CODES.has(c) || c === "AbortError" || c === "TimeoutError")) {
    return "retryable";
  }
  if (NETWORK_MESSAGE.test(messageOf(err))) return "retryable";
  return "unknown";
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function createFailoverAgentModel(cfg: FailoverModelConfig): AgentModel {
  const { primary, fallback, onFailover } = cfg;
  const maxRetries = Math.max(0, cfg.maxRetries ?? 2);
  const baseDelayMs = Math.max(0, cfg.baseDelayMs ?? 250);
  const sleep = cfg.sleep ?? defaultSleep;
  let primaryDown = false;
  /** The primary error that engaged the latch (reported if the fallback fails later). */
  let latchError: unknown;

  const callFallback = async (
    messages: AgentMessage[],
    tools: ToolSpec[],
    primaryError: unknown,
  ): Promise<AssistantTurn> => {
    try {
      return await fallback.step(messages, tools);
    } catch (fallbackError) {
      throw new FailoverError(primaryError, fallbackError);
    }
  };

  return {
    async step(messages: AgentMessage[], tools: ToolSpec[]): Promise<AssistantTurn> {
      if (primaryDown) return callFallback(messages, tools, latchError);

      let lastError: unknown;
      for (let attempt = 0; ; attempt++) {
        try {
          return await primary.step(messages, tools);
        } catch (err) {
          lastError = err;
          if (classifyModelError(err) !== "retryable" || attempt >= maxRetries) break;
          const backoff = baseDelayMs * 2 ** attempt;
          await sleep(backoff + Math.floor(Math.random() * backoff));
        }
      }

      primaryDown = true;
      latchError = lastError;
      onFailover?.(lastError);
      return callFallback(messages, tools, lastError);
    },
  };
}
