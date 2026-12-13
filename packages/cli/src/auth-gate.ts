import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { runWithTenant } from "@hypercrawl/mcp-server";
import { permitsResearchRequest } from "./mcp-research-scope.js";

export interface AuthGateOptions {
  disabled?: boolean;
  resolveApiKey?: (key: string) => Promise<{ tenantId: string; userId: string; permissions: string[] } | null>;
  /**
   * Optional shared service credential for a trusted service caller.
   *
   * Empty or unset disables the branch entirely: it must never turn an absent
   * or empty bearer into a valid credential.
   */
  sharedToken?: string;
  /** Resolves an OAuth access token (`hco_`) to its grant, or null. Unset rejects every `hco_` token. */
  resolveOAuthToken?: (token: string) => Promise<{ tenantId: string; userId: string } | null>;
  /** RFC 9728 metadata URL advertised on every 401. Set only when OAuth is enabled. */
  resourceMetadataUrl?: string;
}

/** Service identity attributed to a caller that presented the shared token. */
export const SERVICE_UID = "svc:shared-token";

/**
 * Constant-time compare that tolerates length mismatch.
 *
 * timingSafeEqual THROWS on unequal lengths, so the length check has to come
 * first — and length is not a secret worth protecting here.
 */
export function sharedTokenMatches(presented: string, expected: string): boolean {
  if (!expected) return false;

  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(expected, "utf8");

  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export type GatedHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  parsedBody: unknown,
  uid?: string,
) => Promise<void>;

const UNAUTHORIZED_BODY = JSON.stringify({
  jsonrpc: "2.0",
  error: { code: -32001, message: "unauthorized" },
  id: null,
});

function sendUnauthorized(res: ServerResponse, resourceMetadataUrl?: string): void {
  if (res.headersSent) return;
  res.statusCode = 401;
  if (resourceMetadataUrl) res.setHeader("www-authenticate", `Bearer resource_metadata="${resourceMetadataUrl}"`);
  res.setHeader("content-type", "application/json");
  res.end(UNAUTHORIZED_BODY);
}

/**
 * True only for a peer on the loopback interface.
 *
 * Unknown peers count as remote: this gates a bypass, so an address we cannot
 * read must fail closed rather than open.
 */
export function isLoopbackPeer(req: IncomingMessage): boolean {
  const addr = req.socket?.remoteAddress;
  if (!addr) return false;

  // ::ffff:127.0.0.1 is how a v4 peer appears on a dual-stack listener.
  const v4 = addr.startsWith("::ffff:") ? addr.slice("::ffff:".length) : addr;

  return v4 === "::1" || v4 === "127.0.0.1" || v4.startsWith("127.");
}

function extractBearer(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const match = /^Bearer (.+)$/.exec(header);
  return match?.[1] ?? null;
}

/** Who a request authenticated as. `tenantId` is absent for the shared token and auth-disabled loopback. */
export interface AuthIdentity {
  tenantId?: string;
  uid?: string;
}

/**
 * The credential check behind {@link withAuth}, without a response: resolves the
 * caller's identity or null. Auth disabled admits LOOPBACK PEERS ONLY.
 */
export async function authenticateRequest(
  opts: AuthGateOptions,
  req: IncomingMessage,
  parsedBody: unknown,
): Promise<AuthIdentity | null> {
  if (opts.disabled) return isLoopbackPeer(req) ? {} : null;
  const token = extractBearer(req);
  if (!token) return null;
  // OAuth access tokens never fall through either. The resolver binds the
  // token to this resource; the handler runs only under the grant's tenant.
  if (token.startsWith("hco_")) {
    if (!/^hco_[a-f0-9]{64}$/.test(token) || !opts.resolveOAuthToken) return null;
    let grant;
    try { grant = await opts.resolveOAuthToken(token); } catch { return null; }
    return grant?.tenantId ? { tenantId: grant.tenantId, uid: grant.userId } : null;
  }
  // API keys never fall through to the shared service identity.
  if (token.startsWith("hc_")) {
    if (!/^hc_[a-f0-9]{48}$/.test(token) || !opts.resolveApiKey) return null;
    let identity;
    try { identity = await opts.resolveApiKey(token); } catch { return null; }
    if (!identity?.tenantId || (identity.permissions.length > 0 && !identity.permissions.includes("mcp") &&
      !permitsResearchRequest(identity.permissions, req.method, parsedBody))) {
      return null;
    }
    return { tenantId: identity.tenantId, uid: identity.userId };
  }
  if (opts.sharedToken && sharedTokenMatches(token, opts.sharedToken)) return { uid: SERVICE_UID };
  return null;
}

/**
 * Wraps a node:http handler with bearer-token auth. Accepted credentials are a
 * per-user API key (`hc_`), an OAuth access token (`hco_`), or the optional
 * shared service token.
 *
 * When disabled, the handler runs unguarded for LOOPBACK PEERS ONLY; a remote
 * peer still gets 401, so HYPERCRAWL_AUTH_DISABLED=1 on a host bound to a public
 * interface never serves remote callers unguarded.
 *
 * Otherwise an absent/malformed/invalid Bearer token yields HTTP 401 with a
 * JSON-RPC error body and the wrapped handler is never invoked.
 */
export function withAuth(opts: AuthGateOptions, handler: GatedHandler): GatedHandler {
  return async (req, res, parsedBody) => {
    const identity = await authenticateRequest(opts, req, parsedBody);
    if (!identity) {
      sendUnauthorized(res, opts.resourceMetadataUrl);
      return;
    }
    if (identity.tenantId) {
      const tenantId = identity.tenantId;
      await runWithTenant(tenantId, () => handler(req, res, parsedBody, identity.uid));
      return;
    }
    await handler(req, res, parsedBody, identity.uid);
  };
}

/**
 * Auth for the legacy plain-REST routes (`POST /crawl`, `POST /apply`). There is no
 * loopback trust: a caller presents HYPERCRAWL_REST_TOKEN (constant-time compare) or
 * any credential the MCP gate accepts (API key, OAuth token, HYPERCRAWL_MCP_TOKEN).
 * HYPERCRAWL_AUTH_DISABLED=1 behaves as everywhere else: loopback peers only.
 */
export async function authorizeLegacyRest(
  opts: AuthGateOptions & { restToken?: string },
  req: IncomingMessage,
): Promise<AuthIdentity | null> {
  const token = extractBearer(req);
  if (token && opts.restToken && sharedTokenMatches(token, opts.restToken)) return { uid: "svc:rest-token" };
  return authenticateRequest(opts, req, undefined);
}
