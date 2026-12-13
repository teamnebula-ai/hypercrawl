/**
 * Per-tenant quota admission for HTTP MCP. Runs inside the auth gate, before
 * session routing: a refused POST is answered 429 with Retry-After and a
 * JSON-RPC error body, and never reaches a protocol server. A request forwarded
 * by another replica with the shared secret was already admitted there.
 */
import { admitMcp, jsonRpcId, sendQuotaExceeded, type TenantQuotas } from "@hypercrawl/mcp-server";
import type { GatedHandler } from "./auth-gate.js";
import { isTrustedForward } from "./mcp-session-router.js";

export function createMcpQuotaGate(
  quotas: TenantQuotas,
  opts: { tenantOf: () => string; replicaSecret?: string },
  next: GatedHandler,
): GatedHandler {
  return async (req, res, parsedBody, uid) => {
    if (req.method === "POST" && !isTrustedForward(req, opts.replicaSecret)) {
      const denied = await admitMcp(quotas, opts.tenantOf(), parsedBody);
      if (denied) {
        sendQuotaExceeded(res, denied, jsonRpcId(parsedBody));
        return;
      }
    }
    await next(req, res, parsedBody, uid);
  };
}
