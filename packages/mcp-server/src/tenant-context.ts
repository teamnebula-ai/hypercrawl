/**
 * Per-request tenant context.
 *
 * The MCP server bakes one process-wide tenant into its deps at construction
 * (P0). To serve many tenants from one process (P1), a request-scoped tenant is
 * carried in an AsyncLocalStorage: a surface that authenticates a caller (the
 * REST façade) resolves the tenant from the API key and runs the handler inside
 * runWithTenant, and deps.tenantId reads currentTenant() first. Outside any run
 * currentTenant() is undefined, so non-HTTP callers keep the process default —
 * this is additive, never a behavior change for existing paths.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { runWithMeteredProxyJob, runWithProxyWorkload } from "@hypercrawl/core";

const storage = new AsyncLocalStorage<string>();

/**
 * Run fn with `tenantId` as the ambient request tenant. `tool` (MCP tool, REST path
 * or run kind) labels any metered bytes the request spends ([hypercrawl:proxy-bytes]).
 */
export function runWithTenant<T>(tenantId: string, fn: () => T, tool?: string): T {
  return storage.run(tenantId, () =>
    runWithProxyWorkload({ tenant: tenantId, ...(tool ? { tool } : {}) }, () => runWithMeteredProxyJob(fn)));
}

/** The ambient request tenant, or undefined outside a run. */
export function currentTenant(): string | undefined {
  return storage.getStore();
}
