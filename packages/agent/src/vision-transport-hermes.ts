/**
 * @hypercrawl/agent — vision-transport-hermes.ts.
 *
 * Vision transports backed by the Hermes/neb-llm shim, so the two deepest
 * acquire rungs — the computer-use vision loop and the Set-of-Mark rung — stop
 * needing an ANTHROPIC_API_KEY.
 *
 * WHY THIS EXISTS. resolveAgentModel already routes the DOM-agent tier to
 * Hermes, and provider.ts says so in as many words: "the vision driver stays on
 * Anthropic and is intentionally NOT routed here". That was accurate and it was
 * the whole gap. On a host whose credential is a CLAUDE_CODE_OAUTH_TOKEN — the
 * Cloud Run deployment, hypercrawl-vm — the raw Messages API 401s, so acquire()
 * walked its cheap rungs, reached vision, and died on "Could not resolve
 * authentication method" no matter how healthy the rest of the ladder was.
 *
 * The shim closes it because it already accepts an image: POST /llm/generate
 * takes {system, prompt, model?, maxTokens, imageB64?}, writes the PNG to a
 * server-side temp dir, and invokes the Claude CLI with cwd set there and
 * --allowed-tools scoped to "Read(<dir>/**)". So the model reads the screenshot
 * at ./screenshot.png exactly as it does on the local-CLI transport, and the
 * same path-scoping that stops screen-borne prompt injection from reading
 * arbitrary host files applies server-side.
 *
 * TWO TRANSPORTS, because the two rungs speak different Anthropic shapes:
 *
 *   createHermesComputerUseTransport -> the vision loop's computer-use beta
 *       shape. The screenshot->action protocol is shared with the local-CLI
 *       transport (vision-transport-protocol.ts); only `generate` differs.
 *
 *   createHermesSomTransport -> the SoM rung's regular messages.create shape
 *       with forced tool_choice. Hermes has no tool-calling, so this asks for
 *       one JSON object and fabricates the tool_use block parseSomReply reads.
 *       Fabricating rather than reimplementing means the act/finish parsing,
 *       including its refusal to invent a `finish` from narration, stays in one
 *       place.
 *
 * COST: the shim is flat-rate/OAuth and reports no token usage, so usage is
 * zeroed and the vision loop's maxUsd guard never trips. maxSteps is the real
 * guard on this transport — same caveat as the local CLI.
 */

import type { ComputerUseTransport } from "./vision-loop.js";
import type { SomVisionTransport } from "./som-rung-real.js";
import { soleEmbeddedObject } from "./json-object-spans.js";
import { createProtocolComputerUseTransport, stripFences } from "./vision-transport-protocol.js";

export interface HermesVisionOptions {
  /** Base URL of the shim; requests go to `${baseUrl}/llm/generate`. */
  baseUrl: string;
  /** Optional bearer token, sent as `Authorization: Bearer <token>`. */
  token?: string;
  /** Model id forwarded to the shim (it may pin its own). */
  model?: string;
  /** Per-attempt timeout. `fetch` has none, so a hung socket would hang the rung. */
  timeoutMs?: number;
  /** Max output tokens per turn, forwarded to the shim. */
  maxTokens?: number;
  /** Injected transport for tests; prod omits it to use the HTTP path. */
  generate?: HermesVisionGenerate;
  /** Injectable HTTP seam; production uses fetch. */
  fetchImpl?: typeof fetch;
}

/** Low-level seam: one rendered step in, raw reply text out. */
export type HermesVisionGenerate = (req: {
  system: string;
  prompt: string;
  imageB64: string | null;
}) => Promise<string>;

/** A vision step reads an image and can take a while; well above the text default. */
const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_TOKENS = 4096;

/**
 * Default HTTP generate: POST the step to `${baseUrl}/llm/generate` and return
 * `json.text`.
 *
 * Deliberately NO retry, unlike model-hermes.ts. There the retry absorbs a DNS
 * blip on a cheap text turn. Here every attempt re-uploads a full-page PNG and
 * occupies one of the shim's two concurrency slots for as long as a vision call
 * takes, so a silent retry turns one slow rung into two and can starve the
 * concurrent request that would have succeeded. The rung is the last one in the
 * ladder; failing it promptly and loudly is the better trade.
 */
export function createHermesVisionGenerate(opts: HermesVisionOptions): HermesVisionGenerate {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxTokens = opts.maxTokens ?? DEFAULT_MAX_TOKENS;
  return async ({ system, prompt, imageB64 }) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    const res = await fetchImpl(`${opts.baseUrl}/llm/generate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        system,
        prompt,
        maxTokens,
        ...(opts.model ? { model: opts.model } : {}),
        ...(imageB64 ? { imageB64 } : {}),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      // The shim answers errors as JSON {error}. Surfacing it verbatim is the
      // difference between "hermes 413" and "image too large", and both are
      // things an operator can act on.
      let detail = "";
      try {
        const body = (await res.json()) as { error?: unknown };
        if (typeof body.error === "string") detail = `: ${body.error}`;
      } catch {
        /* non-JSON body — the status alone is the whole signal */
      }
      throw new Error(`hermes vision ${res.status}${detail}`);
    }
    const json = (await res.json()) as { text?: unknown };
    return typeof json.text === "string" ? json.text : "";
  };
}

/** ComputerUseTransport for the vision loop, backed by the Hermes shim. */
export function createHermesComputerUseTransport(opts: HermesVisionOptions): ComputerUseTransport {
  const generate = opts.generate ?? createHermesVisionGenerate(opts);
  return createProtocolComputerUseTransport({ label: "hermes", idPrefix: "hcv", generate });
}

// ---------------------------------------------------------------------------
// Set-of-Mark rung
// ---------------------------------------------------------------------------

/** The SoM request the rung builds; only the parts this transport reads. */
type SomRequest = {
  messages?: Array<{
    content?: Array<{
      type?: string;
      text?: string;
      source?: { data?: string };
    }>;
  }>;
};

const SOM_SYSTEM =
  "You are shown a screenshot of a web page with numbered pink marks drawn over its " +
  "interactive elements, plus a data-extraction goal and a legend naming each mark.\n\n" +
  "Read the screenshot at ./screenshot.png, then reply with EXACTLY ONE JSON object and " +
  "NOTHING else. Either:\n" +
  '  {"tool":"finish","data":<the extracted data as JSON>}   — the goal\'s data is already visible\n' +
  '  {"tool":"act","mark":<number>}                          — click the ONE mark most likely to reveal it\n' +
  "No prose, no markdown fences. Prefer `finish` the moment the data is visible.";

/**
 * Parse the shim's reply into the tool_use block parseSomReply expects.
 *
 * An unusable reply becomes an `act` on mark -1 rather than a throw. That is
 * not laziness: resolveMark rejects an out-of-range mark and the rung falls
 * through to pure vision, which is exactly the behavior the Anthropic path
 * already has for a text-only turn (see parseSomReply). Throwing instead would
 * fail a rung that has a defined, cheaper next move.
 */
export function parseHermesSomText(raw: string): { name: string; input: Record<string, unknown> } {
  const unusable = { name: "act", input: { mark: -1 } };
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripFences(raw));
  } catch {
    // Grok writes a sentence before the JSON even when told not to.
    return soleEmbeddedObject(raw, readEmbeddedSom) ?? unusable;
  }
  return readSom(parsed) ?? unusable;
}

function readSom(parsed: unknown): { name: string; input: Record<string, unknown> } | null {
  if (typeof parsed !== "object" || parsed === null) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.tool === "finish") return { name: "finish", input: { data: obj.data } };
  if (obj.tool === "act") return { name: "act", input: { mark: obj.mark } };
  return null;
}

/** Inside prose, a finish must carry its data: the model may only be quoting the format. */
function readEmbeddedSom(parsed: unknown): { name: string; input: Record<string, unknown> } | null {
  const reply = readSom(parsed);
  return reply?.name === "finish" && reply.input.data === undefined ? null : reply;
}

/** SomVisionTransport backed by the Hermes shim. */
export function createHermesSomTransport(opts: HermesVisionOptions): SomVisionTransport {
  const generate = opts.generate ?? createHermesVisionGenerate(opts);
  return async (params: unknown) => {
    const blocks = (params as SomRequest).messages?.[0]?.content ?? [];
    const prompt = blocks
      .filter((b) => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n");
    const imageB64 = blocks.find((b) => b.type === "image")?.source?.data ?? null;

    const raw = await generate({ system: SOM_SYSTEM, prompt, imageB64 });
    const { name, input } = parseHermesSomText(raw);
    return { content: [{ type: "tool_use", id: "hsom-1", name, input }] };
  };
}
