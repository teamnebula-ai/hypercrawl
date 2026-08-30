/**
 * run-handlers — the executor's per-kind crawl logic, mapping a run's input to
 * the records that land in its dataset. Kept a thin, injectable module (fetchHtml
 * + the acquire runner passed in) so the mapping is unit-tested without a network
 * or browser, and so createServer can wire it from the deps it already has.
 *
 * Kinds:
 *   crawl   — fetch one URL, land one markdown (or html) item.
 *   acquire — run the acquire() ladder, land each structured record; a blocked
 *             acquire throws (loud failure) so the run is retried/failed rather
 *             than silently landing an empty dataset — the dangerous failure mode
 *             for a monitoring product.
 */

import { htmlToMarkdown } from "@hypercrawl/core";
import { RunHandlerError, type RunHandler } from "@hypercrawl/registry";
import { runWithTenant } from "./tenant-context.js";

export interface RunHandlerDeps {
  fetchHtml: (url: string, opts?: { waitUntil?: string }) => Promise<string>;
  runAcquire: (
    url: string,
  ) => Promise<{
    data?: unknown;
    markdown?: string;
    blocked: boolean;
    reason?: string;
    costUsd: number;
  }>;
}

function requireUrl(input: unknown): string {
  const url = (input as { url?: unknown })?.url;
  if (typeof url !== "string" || url.length === 0) {
    throw new Error("run input requires a 'url' string");
  }
  return url;
}

export function buildRunHandlers(
  deps: RunHandlerDeps,
): Record<string, RunHandler> {
  const crawl: RunHandler = async (input, ctx) =>
    runWithTenant(ctx.tenantId, async () => {
      const url = requireUrl(input);
      const format = (input as { format?: string }).format;
      const html = await deps.fetchHtml(url);
      const item =
        format === "html"
          ? { url, html }
          : { url, markdown: htmlToMarkdown(html) };
      return { items: [item] };
    });

  const acquire: RunHandler = async (input, ctx) =>
    runWithTenant(ctx.tenantId, async () => {
      const url = requireUrl(input);
      const outcome = await deps.runAcquire(url);
      if (outcome.blocked) {
        throw new RunHandlerError(
          `acquire blocked for ${url}: ${outcome.reason ?? "unknown reason"}`,
          outcome.costUsd,
        );
      }
      let items: unknown[];
      if (Array.isArray(outcome.data)) {
        items = outcome.data;
      } else if (outcome.data !== undefined && outcome.data !== null) {
        items = [outcome.data];
      } else if (outcome.markdown) {
        items = [{ url, markdown: outcome.markdown }];
      } else {
        items = [];
      }
      return { items, costUsd: outcome.costUsd };
    });

  return { crawl, acquire };
}
