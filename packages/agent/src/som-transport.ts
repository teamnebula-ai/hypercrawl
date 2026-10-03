/** Local Claude CLI transport for the Set-of-Mark rung. */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClaudeCliImageExec, type ClaudeCliExec } from "./claude-cli-image.js";
import type { SomVisionTransport } from "./som-rung-real.js";
import { stripFences } from "./vision-transport-protocol.js";
import { createHermesVisionGenerate, type HermesVisionGenerate } from "./vision-transport-hermes.js";
import { createLatchedTransport, type TransportFailoverOptions } from "./transport-failover.js";

export type SomCliExec = ClaudeCliExec;
export interface CreateClaudeCliSomTransportOptions {
  bin?: string;
  model?: string;
  timeoutMs?: number;
  exec?: SomCliExec;
}

type Block = { type?: string; text?: string; source?: { data?: string } };
type Reply = { name: "act" | "finish"; input: Record<string, unknown> };
const SYSTEM =
  "Extract the requested data from a screenshot with numbered pink marks and its legend. " +
  "Reply with exactly one JSON object: {\"act\":<positive integer mark>} to click a mark, " +
  "or {\"finish\":<extracted JSON data>} when the data is visible. No prose or markdown.";

function parseReply(raw: string): Reply | null {
  let value: unknown;
  try { value = JSON.parse(stripFences(raw)); } catch { return null; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  const own = (key: string) => Object.hasOwn(obj, key);
  // Accept the original shim shape and the current Hermes tool envelope.
  if (own("act") && own("finish")) return null;
  if (own("finish")) return { name: "finish", input: { data: obj.finish } };
  if (obj.tool === "finish" && own("data")) return { name: "finish", input: { data: obj.data } };
  const rawMark = own("act") ? obj.act : obj.tool === "act" ? obj.mark : undefined;
  if (typeof rawMark !== "number" && (typeof rawMark !== "string" || !rawMark.trim())) return null;
  const mark = Number(rawMark);
  return Number.isSafeInteger(mark) && mark > 0 ? { name: "act", input: { mark } } : null;
}


function somInput(params: unknown): { text: string; imageB64: string | null } {
  const messages = (params as { messages?: { role?: string; content?: unknown }[] } | null)?.messages;
  const user = Array.isArray(messages) ? messages.find((m) => m.role === "user") : undefined;
  const blocks = (Array.isArray(user?.content) ? user.content : []) as Block[];
  const text = blocks.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
  const imageBlocks = Array.isArray(messages)
    ? messages.flatMap((m) => Array.isArray(m.content) ? m.content as Block[] : []) : [];
  const imageB64 = imageBlocks.find((b) => b?.type === "image" && typeof b.source?.data === "string")?.source?.data ?? null;
  return { text, imageB64 };
}

async function somReply(input: ReturnType<typeof somInput>, generate: HermesVisionGenerate, label: string): Promise<Reply> {
  const { text, imageB64 } = input;
  const prompt = text + "\n\n" + (imageB64
    ? "Read the marked screenshot at ./screenshot.png, then reply with one JSON object."
    : "No screenshot is available; use the legend and reply with one JSON object.");
  let reply = parseReply(await generate({ prompt, system: SYSTEM, imageB64 }));
  if (!reply) reply = parseReply(await generate({
    prompt: prompt + "\n\nYour previous reply was rejected. Follow the JSON act/finish contract.",
    system: SYSTEM, imageB64,
  }));
  if (!reply) throw new Error(`${label}: unusable reply after retry`);
  return reply;
}

function fabricate(reply: Reply, id: string) {
  return {
    content: [{ type: "tool_use", id, ...reply }],
    stop_reason: "tool_use", usage: { input_tokens: 0, output_tokens: 0 },
  };
}

/** One format retry; invocation failures propagate without replay. Token usage is unavailable. */
export function createClaudeCliSomTransport(opts: CreateClaudeCliSomTransportOptions = {}): SomVisionTransport {
  const exec = opts.exec ?? createClaudeCliImageExec(
    opts.bin ?? "claude", opts.model ?? "claude-sonnet-5", opts.timeoutMs ?? 120_000, "SoM",
  );
  let counter = 0;
  return async (params) => {
    const input = somInput(params);
    const dir = input.imageB64 ? await mkdtemp(join(tmpdir(), "hc-som-")) : null;
    const imagePath = dir ? join(dir, "screenshot.png") : null;
    try {
      if (imagePath && input.imageB64) await writeFile(imagePath, Buffer.from(input.imageB64, "base64"));
      const reply = await somReply(input, ({ prompt, system }) => exec({ prompt, system, imagePath }), "claude CLI (SoM)");
      return fabricate(reply, `ccs-${++counter}`);
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  };
}

export interface CreateShimSomTransportOptions {
  url: string;
  token?: string;
  model?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/** Legacy shim reply envelopes use one format retry; current Hermes SoM keeps its fallthrough policy. */
export function createShimSomTransport(opts: CreateShimSomTransportOptions): SomVisionTransport {
  const generate = createHermesVisionGenerate({ ...opts, baseUrl: opts.url });
  let counter = 0;
  return async (params) => fabricate(await somReply(somInput(params), generate, "shim SoM"), `shs-${++counter}`);
}

export function createFailoverSomTransport(cfg: TransportFailoverOptions): SomVisionTransport {
  return createLatchedTransport(cfg);
}
