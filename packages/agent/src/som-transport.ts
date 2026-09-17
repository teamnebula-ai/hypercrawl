/**
 * @hypercrawl/agent — som-transport.ts
 *
 * Shim-backed transports for the set-of-marks rung (ladder tier 4), closing the
 * last acquire() tier still hard-wired to the raw Anthropic API. Same
 * architecture as the vision rung's conversion (vision-transport-claude-cli.ts):
 * the chain lives in the shim — neb-llm-shim's /llm/generate accepts
 * {system, prompt, imageB64} and the shim itself cascades Codex → its own
 * Claude CLI → the next shim (NEB_LLM_NEXT_URL, one hop max) — so ONE remote
 * URL covers every remote leg, and the local Claude Code CLI stays as the one
 * client-side fallback, for the shim being unreachable at all.
 *
 * The SoM protocol is SIMPLER than the vision loop's: a single marked
 * screenshot + the numbered-mark legend go in, ONE reply comes back — act on a
 * mark or finish with the data. There is no transcript to replay and no
 * coordinate vocabulary; the model answers with exactly one JSON object:
 *
 *   {"act": <number>}     — click the numbered mark most likely to reveal the data
 *   {"finish": <data>}    — the data is visible; <data> is the extraction itself
 *
 * Each transport then FABRICATES the Anthropic-shaped message parseSomReply
 * (som-rung-real.ts) expects — an `act`/`finish` tool_use block — so it plugs
 * straight into the existing `SomVisionTransport` seam with no loop changes.
 *
 * One retry on an unparseable reply, with the failure quoted back to the
 * model, then a hard throw — the rung runner catches it and resolves to a
 * clean `fallthrough`, so the ladder climbs to pure vision (rung 5).
 *
 * For the CLI leg the system text goes through --system-prompt, NEVER folded
 * into the user prompt — the CLI refuses instruction-shaped user text as
 * prompt injection.
 *
 * COST ACCOUNTING CAVEAT: both legs are flat-rate (CLI) or shim-billed and
 * report zero token usage; maxSteps is the effective guard on this rung.
 */

import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SomVisionTransport } from "./som-rung-real.js";

/** Injectable CLI-exec seam (tests pass a fake; prod spawns the real binary). */
export type SomCliExec = (args: {
  prompt: string;
  system: string;
  imagePath: string | null;
}) => Promise<string>;

const DEFAULT_CLI_MODEL = "claude-sonnet-5";
const DEFAULT_CLI_TIMEOUT_MS = 120_000;
const DEFAULT_SHIM_TIMEOUT_MS = 180_000;
const MAX_BUFFER = 1024 * 1024;

type Block = { type?: string; text?: string; source?: { data?: string } };
type Msg = { role?: string; content?: unknown };

/** Goal + legend + tool contract: the request's single user text block. */
function userText(params: unknown): string {
  const p = params as { messages?: Msg[] };
  const messages = Array.isArray(p?.messages) ? p.messages : [];
  const first = messages.find((m) => m.role === "user");
  if (!first || !Array.isArray(first.content)) return "";
  return (first.content as Block[])
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

/** The marked screenshot: the request's single base64 image block. */
function markedScreenshot(params: unknown): string | null {
  const p = params as { messages?: Msg[] };
  const messages = Array.isArray(p?.messages) ? p.messages : [];
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const b of m.content as Block[]) {
      if (b?.type === "image" && b.source?.data) return b.source.data;
    }
  }
  return null;
}

/**
 * The reply contract, as SYSTEM text. The user prompt (som-rung-real's
 * somPrompt) speaks in terms of "call `act`" / "call `finish`"; this defines
 * what calling them means on a text-only leg: one JSON object, nothing else.
 */
function buildSystem(): string {
  return (
    "You extract structured data from a web page by looking at ONE screenshot with " +
    "numbered pink marks drawn over the page's interactive elements. The prompt gives " +
    "the extraction goal and the numbered-mark legend.\n\n" +
    "Reply with EXACTLY ONE JSON object and NOTHING else. Either:\n" +
    '  {"act": <number>}    — click the numbered mark most likely to reveal the requested data\n' +
    '  {"finish": <data>}   — the requested data is visible; <data> is the extracted data itself, as JSON\n' +
    "No prose, no markdown fences."
  );
}

function stripFences(raw: string): string {
  const t = raw.trim();
  if (!t.startsWith("```")) return t;
  if (t.includes("\n")) return t.replace(/^```[^\n]*\n/, "").replace(/\n?```\s*$/, "").trim();
  return t.replace(/^```[a-zA-Z0-9]*/, "").replace(/```$/, "").trim();
}

function parseReply(raw: string):
  | { kind: "act"; mark: number }
  | { kind: "finish"; data: unknown }
  | { kind: "bad"; reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripFences(raw));
  } catch {
    return { kind: "bad", reason: "not valid JSON" };
  }
  if (typeof parsed !== "object" || parsed === null) return { kind: "bad", reason: "not an object" };
  const obj = parsed as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(obj, "finish")) {
    return { kind: "finish", data: obj.finish };
  }
  if (Object.prototype.hasOwnProperty.call(obj, "act")) {
    const mark = typeof obj.act === "number" ? obj.act : Number(obj.act);
    if (Number.isFinite(mark)) return { kind: "act", mark };
    return { kind: "bad", reason: `non-numeric mark ${JSON.stringify(obj.act)}` };
  }
  return { kind: "bad", reason: "neither act nor finish" };
}

/** The Anthropic-shaped message parseSomReply expects: one act/finish tool_use. */
function fabricate(
  reply: { kind: "act"; mark: number } | { kind: "finish"; data: unknown },
  id: string,
): unknown {
  const block =
    reply.kind === "finish"
      ? { type: "tool_use", id, name: "finish", input: { data: reply.data } }
      : { type: "tool_use", id, name: "act", input: { mark: reply.mark } };
  return {
    content: [block],
    stop_reason: "tool_use",
    usage: { input_tokens: 0, output_tokens: 0 },
  };
}

// ---------------------------------------------------------------------------
// Remote-shim transport (the primary)
// ---------------------------------------------------------------------------

export interface CreateShimSomTransportOptions {
  /** Base URL of a neb-llm-shim (the transport POSTs `${url}/llm/generate`). */
  url: string;
  /** Bearer token for the shim. */
  token?: string;
  /** Model hint forwarded to the shim (its Claude leg picks its own default). */
  model?: string;
  /** Per-call timeout. Default 180s — remote hop + CLI spawn + image read. */
  timeoutMs?: number;
  /** Injectable fetch for tests. */
  fetchImpl?: typeof fetch;
}

/**
 * A SomVisionTransport backed by a REMOTE neb-llm-shim's vision-capable
 * /llm/generate (imageB64). The shim carries the whole remote ladder (Codex →
 * its Claude CLI → NEB_LLM_NEXT_URL forwarding), so this one URL covers every
 * remote leg; the "Read the current screenshot at ./screenshot.png" wording
 * matches the shim's own convention — its CLI leg writes imageB64 there.
 */
export function createShimSomTransport(opts: CreateShimSomTransportOptions): SomVisionTransport {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_SHIM_TIMEOUT_MS;
  let counter = 0;

  return async (params: unknown) => {
    const shot = markedScreenshot(params);
    const prompt =
      `${userText(params)}\n\n` +
      (shot
        ? "Read the current screenshot at ./screenshot.png, then reply with your single JSON object."
        : "No screenshot is available; reply with your single JSON object from the legend alone.");

    const call = async (extra: string): Promise<string> => {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (opts.token) headers.authorization = `Bearer ${opts.token}`;
      const res = await fetchImpl(`${opts.url}/llm/generate`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          system: buildSystem(),
          prompt: prompt + extra,
          ...(opts.model ? { model: opts.model } : {}),
          ...(shot ? { imageB64: shot } : {}),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`shim SoM leg: HTTP ${res.status}`);
      const json = (await res.json()) as { text?: unknown };
      if (typeof json.text !== "string" || !json.text) {
        throw new Error("shim SoM leg: empty text");
      }
      return json.text;
    };

    let raw = await call("");
    let reply = parseReply(raw);
    if (reply.kind === "bad") {
      raw = await call(
        `\n\nYour previous reply was rejected (${reply.reason}). Reply with EXACTLY one JSON object per the contract.`,
      );
      reply = parseReply(raw);
    }
    if (reply.kind === "bad") {
      throw new Error(`shim SoM leg: unusable reply after retry (${reply.reason}): ${raw.slice(0, 200)}`);
    }
    counter += 1;
    return fabricate(reply, `shs-${counter}`);
  };
}

// ---------------------------------------------------------------------------
// Local Claude Code CLI transport (the one client-side fallback)
// ---------------------------------------------------------------------------

export interface CreateClaudeCliSomTransportOptions {
  /** Path or bare name resolved via PATH. Default "claude". */
  bin?: string;
  /** Model id passed as --model. Default "claude-sonnet-5". */
  model?: string;
  /** Per-call timeout. Default 120s — a SoM step reads one image. */
  timeoutMs?: number;
  /** Injectable exec seam for tests. */
  exec?: SomCliExec;
}

function makeRealExec(bin: string, model: string, timeoutMs: number): SomCliExec {
  return ({ prompt, system, imagePath }) =>
    new Promise<string>((resolve, reject) => {
      const args = ["-p", prompt, "--model", model, "--system-prompt", system];
      // The image is read by the CLI's own Read tool; scope it to the temp dir
      // via cwd + an explicit allowlist so this grants access to that one
      // directory and nothing else on the host.
      if (imagePath) args.push("--allowed-tools", `Read(${join(imagePath, "..")}/**)`);
      execFile(
        bin,
        args,
        {
          timeout: timeoutMs,
          maxBuffer: MAX_BUFFER,
          cwd: imagePath ? join(imagePath, "..") : undefined,
        },
        (err, stdout, stderr) => {
          if (err) {
            const tail = (stderr || stdout || "").trim().slice(-400);
            reject(new Error(`claude CLI (SoM) failed: ${err.message}${tail ? ` (${tail})` : ""}`));
            return;
          }
          const out = stdout.trim();
          if (!out) {
            reject(new Error("claude CLI (SoM) returned empty output"));
            return;
          }
          resolve(out);
        },
      );
    });
}

/**
 * A SomVisionTransport backed by the local Claude Code CLI: write the marked
 * screenshot to a fresh temp dir, invoke `claude -p` with cwd=that dir and
 * --allowed-tools Read (the model can read exactly that one image and nothing
 * else on the host), require the one-JSON-object reply, fabricate the
 * act/finish tool_use. The contract goes through --system-prompt — folding it
 * into the user prompt gets refused as prompt injection.
 */
export function createClaudeCliSomTransport(
  opts: CreateClaudeCliSomTransportOptions = {},
): SomVisionTransport {
  const exec =
    opts.exec ??
    makeRealExec(opts.bin ?? "claude", opts.model ?? DEFAULT_CLI_MODEL, opts.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS);
  let counter = 0;

  return async (params: unknown) => {
    const shot = markedScreenshot(params);
    const dir = shot ? await mkdtemp(join(tmpdir(), "hc-som-")) : null;
    const imagePath = dir ? join(dir, "screenshot.png") : null;

    try {
      if (dir && imagePath && shot) {
        await writeFile(imagePath, Buffer.from(shot, "base64"));
      }
      const prompt =
        `${userText(params)}\n\n` +
        (imagePath
          ? "Read the marked screenshot at ./screenshot.png, then reply with your single JSON object."
          : "No screenshot is available; reply with your single JSON object from the legend alone.");

      let raw = await exec({ prompt, system: buildSystem(), imagePath });
      let reply = parseReply(raw);
      if (reply.kind === "bad") {
        raw = await exec({
          prompt:
            prompt +
            `\n\nYour previous reply was rejected (${reply.reason}). Reply with EXACTLY one JSON object per the contract.`,
          system: buildSystem(),
          imagePath,
        });
        reply = parseReply(raw);
      }
      if (reply.kind === "bad") {
        throw new Error(`claude CLI (SoM): unusable reply after retry (${reply.reason}): ${raw.slice(0, 200)}`);
      }
      counter += 1;
      return fabricate(reply, `scs-${counter}`);
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  };
}

// ---------------------------------------------------------------------------
// Latching failover
// ---------------------------------------------------------------------------

/**
 * Failover for SoM transports, mirroring the vision rung's semantics: latch
 * after the first primary throw (a multi-step SoM run must not re-pay a dead
 * leg's timeout every step), and rethrow the PRIMARY's error when both legs
 * are down — it names the backend the operator actually configured.
 */
export function createFailoverSomTransport(cfg: {
  primary: SomVisionTransport;
  fallback: SomVisionTransport;
  onFailover?: (error: unknown) => void;
}): SomVisionTransport {
  let primaryDown = false;
  return async (params: unknown) => {
    if (primaryDown) return cfg.fallback(params);
    try {
      return await cfg.primary(params);
    } catch (primaryError) {
      primaryDown = true;
      cfg.onFailover?.(primaryError);
      try {
        return await cfg.fallback(params);
      } catch {
        throw primaryError;
      }
    }
  };
}
