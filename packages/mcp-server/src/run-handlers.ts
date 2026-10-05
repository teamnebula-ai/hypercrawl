import { htmlToMarkdown } from "@hypercrawl/core";
import { RunHandlerError, type RunHandler } from "@hypercrawl/registry";
import { runWithTenant } from "./tenant-context.js";

export interface RunHandlerDeps {
  fetchHtml: (url: string) => Promise<string>;
  runAcquire: (url: string) => Promise<{
    data?: unknown; markdown?: string; blocked: boolean; reason?: string; costUsd: number;
  }>;
}
export type RunHandlerDepsFactory = (
  context: Readonly<Parameters<RunHandler>[1]>,
) => RunHandlerDeps | Promise<RunHandlerDeps>;

function requireUrl(input: unknown): string {
  const url = (input as { url?: unknown })?.url;
  if (typeof url !== "string" || url.length === 0) throw new Error("run input requires a 'url' string");
  return url;
}

/** Build dependencies for each claimed job inside its tenant context. */
export function buildRunHandlers(buildDeps: RunHandlerDepsFactory): Record<string, RunHandler> {
  function scoped(handler: (input: unknown, url: string, deps: RunHandlerDeps) => ReturnType<RunHandler>): RunHandler {
    return async (input, context) => {
      const { tenantId, runId } = context;
      if (typeof tenantId !== "string" || !tenantId.trim()) throw new Error("Run tenant is required");
      return runWithTenant(tenantId, async () => {
        const url = requireUrl(input);
        const deps = await buildDeps({ tenantId, runId });
        return handler(input, url, deps);
      });
    };
  }
  const crawl = scoped(async (input, url, deps) => {
    const html = await deps.fetchHtml(url);
    const format = (input as { format?: string }).format;
    return { items: [format === "html" ? { url, html } : { url, markdown: htmlToMarkdown(html) }] };
  });
  const acquire = scoped(async (_input, url, deps) => {
    const outcome = await deps.runAcquire(url);
    if (outcome.blocked) {
      throw new RunHandlerError(`acquire blocked for ${url}: ${outcome.reason ?? "unknown reason"}`, outcome.costUsd);
    }
    const items = Array.isArray(outcome.data) ? outcome.data
      : outcome.data !== undefined && outcome.data !== null ? [outcome.data]
      : outcome.markdown ? [{ url, markdown: outcome.markdown }] : [];
    return { items, costUsd: outcome.costUsd };
  });
  return { crawl, acquire };
}
