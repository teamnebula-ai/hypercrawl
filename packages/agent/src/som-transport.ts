/** Local Claude CLI transport for the Set-of-Mark rung. */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClaudeCliImageExec, type ClaudeCliExec } from "./claude-cli-image.js";
import type { SomVisionTransport } from "./som-rung-real.js";
import { stripFences } from "./vision-transport-protocol.js";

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

/** One format retry; invocation failures propagate without replay. Token usage is unavailable. */
export function createClaudeCliSomTransport(opts: CreateClaudeCliSomTransportOptions = {}): SomVisionTransport {
  const exec = opts.exec ?? createClaudeCliImageExec(
    opts.bin ?? "claude", opts.model ?? "claude-sonnet-5", opts.timeoutMs ?? 120_000, "SoM",
  );
  let counter = 0;
  return async (params) => {
    const messages = (params as { messages?: { role?: string; content?: unknown }[] } | null)?.messages;
    const user = Array.isArray(messages) ? messages.find((m) => m.role === "user") : undefined;
    const blocks = (Array.isArray(user?.content) ? user.content : []) as Block[];
    const text = blocks.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
    const imageBlocks = Array.isArray(messages)
      ? messages.flatMap((m) => Array.isArray(m.content) ? m.content as Block[] : []) : [];
    const imageB64 = imageBlocks.find((b) => b?.type === "image" && typeof b.source?.data === "string")?.source?.data;
    const dir = imageB64 ? await mkdtemp(join(tmpdir(), "hc-som-")) : null;
    const imagePath = dir ? join(dir, "screenshot.png") : null;
    try {
      if (imagePath && imageB64) await writeFile(imagePath, Buffer.from(imageB64, "base64"));
      const prompt = text + "\n\n" + (imagePath
        ? "Read the marked screenshot at ./screenshot.png, then reply with one JSON object."
        : "No screenshot is available; use the legend and reply with one JSON object.");
      let reply = parseReply(await exec({ prompt, system: SYSTEM, imagePath }));
      if (!reply) reply = parseReply(await exec({
        prompt: prompt + "\n\nYour previous reply was rejected. Follow the JSON act/finish contract.",
        system: SYSTEM, imagePath,
      }));
      if (!reply) throw new Error("claude CLI (SoM): unusable reply after retry");
      return {
        content: [{ type: "tool_use", id: `ccs-${++counter}`, ...reply }],
        stop_reason: "tool_use", usage: { input_tokens: 0, output_tokens: 0 },
      };
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  };
}
