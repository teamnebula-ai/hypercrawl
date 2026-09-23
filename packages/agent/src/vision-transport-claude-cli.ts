/**
 * @hypercrawl/agent — vision-transport-claude-cli.ts.
 *
 * A ComputerUseTransport backed by the local Claude Code CLI instead of
 * `client.beta.messages.create`. Same motivation as model-claude-cli.ts, same
 * auth-shape fact underneath it: this box's CLAUDE_CODE_OAUTH_TOKEN
 * authenticates the CLI but 401s against the raw Messages API, and the vision
 * rung was the last acquire() tier still hard-wired to the raw API — which on
 * hypercrawl-vm means hard-wired to a key that has been invalid for months.
 *
 * The CLI has no computer-use beta, so this SPEAKS the screenshot->action
 * protocol itself. That protocol now lives in vision-transport-protocol.ts and
 * is shared with the Hermes transport; this file is the CLI-specific half:
 * write the screenshot to a fresh temp dir and invoke `claude -p` with a
 * path-scoped permission rule (--allowed-tools "Read(<tmpdir>/**)"), so reads
 * outside the image's temp dir are denied by the permission engine. A bare
 * "Read" allow would let screen-borne prompt injection pull any host file into
 * the summary channel — the rule must stay scoped.
 *
 * COST ACCOUNTING CAVEAT: the CLI is flat-rate and reports no token usage, so
 * usage comes back zeroed and the loop's maxUsd guard never trips on this
 * transport. maxSteps is the effective guard.
 */

import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComputerUseTransport } from "./vision-loop.js";
import { createProtocolComputerUseTransport } from "./vision-transport-protocol.js";

/** Injectable CLI-exec seam (tests pass a fake; prod spawns the real binary). */
export type ClaudeCliExec = (args: {
  prompt: string;
  system: string;
  imagePath: string | null;
}) => Promise<string>;

export interface CreateClaudeCliComputerUseTransportOptions {
  /** Path or bare name resolved via PATH. Default "claude". */
  bin?: string;
  /** Model id passed as --model. Default "claude-sonnet-5". */
  model?: string;
  /** Per-call timeout. Default 120s — a vision step reads an image. */
  timeoutMs?: number;
  /** Injectable exec seam for tests. */
  exec?: ClaudeCliExec;
}

const DEFAULT_MODEL = "claude-sonnet-5";
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_BUFFER = 1024 * 1024;

function makeRealExec(bin: string, model: string, timeoutMs: number): ClaudeCliExec {
  return ({ prompt, system, imagePath }) =>
    new Promise<string>((resolve, reject) => {
      const args = ["-p", prompt, "--model", model, "--system-prompt", system];
      // The image is read by the CLI's own Read tool. A bare "Read" allow is
      // NOT scoped by cwd — the model could read any host path an on-screen
      // injection names. The path-scoped rule makes the permission engine deny
      // reads outside the image's temp dir (verified live: outside read =>
      // DENIED, inside read => ok).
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
            reject(new Error(`claude CLI (vision) failed: ${err.message}${tail ? ` (${tail})` : ""}`));
            return;
          }
          const out = stdout.trim();
          if (!out) {
            reject(new Error("claude CLI (vision) returned empty output"));
            return;
          }
          resolve(out);
        },
      );
    });
}

/**
 * Build a ComputerUseTransport over the local Claude Code CLI. Display size is
 * read from the request's own computer tool declaration each call (see the
 * shared protocol), so the transport needs no config that could drift from the
 * loop's.
 */
export function createClaudeCliComputerUseTransport(
  opts: CreateClaudeCliComputerUseTransportOptions = {},
): ComputerUseTransport {
  const exec =
    opts.exec ??
    makeRealExec(opts.bin ?? "claude", opts.model ?? DEFAULT_MODEL, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  return createProtocolComputerUseTransport({
    label: "claude CLI",
    idPrefix: "ccv",
    // The temp dir is created and removed around EACH generate call, including
    // the retry: the CLI reads the file during the call and nothing outlives it.
    generate: async ({ system, prompt, imageB64 }) => {
      const dir = imageB64 ? await mkdtemp(join(tmpdir(), "hc-vision-")) : null;
      const imagePath = dir ? join(dir, "screenshot.png") : null;
      try {
        if (dir && imagePath && imageB64) {
          await writeFile(imagePath, Buffer.from(imageB64, "base64"));
        }
        return await exec({ prompt, system, imagePath });
      } finally {
        if (dir) await rm(dir, { recursive: true, force: true });
      }
    },
  });
}
