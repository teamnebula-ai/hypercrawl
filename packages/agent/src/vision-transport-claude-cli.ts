/**
 * @hypercrawl/agent — vision-transport-claude-cli.ts.
 *
 * A ComputerUseTransport backed by the local Claude Code CLI instead of
 * `client.beta.messages.create`. Same motivation as model-claude-cli.ts, same
 * auth-shape fact underneath it: this box's CLAUDE_CODE_OAUTH_TOKEN
 * authenticates the CLI but 401s against the raw Messages API, and the vision
 * rung was the last acquire() tier still hard-wired to the raw API — which on
 * the production host means hard-wired to a key that has been invalid for months.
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

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComputerUseTransport } from "./vision-loop.js";
import { createProtocolComputerUseTransport } from "./vision-transport-protocol.js";
import { createHermesComputerUseTransport } from "./vision-transport-hermes.js";
import { createLatchedTransport, type TransportFailoverOptions } from "./transport-failover.js";

import { createClaudeCliImageExec, type ClaudeCliExec } from "./claude-cli-image.js";
export type { ClaudeCliExec } from "./claude-cli-image.js";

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
    createClaudeCliImageExec(opts.bin ?? "claude", opts.model ?? DEFAULT_MODEL, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);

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

/** Original shim constructor API, using the shared Hermes HTTP/protocol path. */
export interface CreateShimComputerUseTransportOptions {
  url: string;
  token?: string;
  model?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export function createShimComputerUseTransport(opts: CreateShimComputerUseTransportOptions): ComputerUseTransport {
  return createHermesComputerUseTransport({ ...opts, baseUrl: opts.url });
}

/** Primary failure switches later calls to fallback; first double failure retains the primary error. */
export function createFailoverComputerUseTransport(cfg: TransportFailoverOptions): ComputerUseTransport {
  return createLatchedTransport(cfg);
}
