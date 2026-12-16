import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { runWithTenant, toolScope } from "@hypercrawl/mcp-server";
import { permitsResearchRequest } from "./mcp-research-scope.js";

/** Coarse authorization scopes. Independent: `admin` does not imply `run`. */
export type Scope = "read" | "run" | "admin";
export const ALL_SCOPES: readonly Scope[] = ["read", "run", "admin"];

/** Verifies a Firebase ID token and returns its user id (see {@link firebaseVerifier}). */
export type TokenVerifier = (token: string) => Promise<{ uid: string }>;

export interface AuthGateOptions {
  disabled?: boolean;
  /**
   * Multi-tenant mode: every request must authenticate as a tenant (API key or
   * OAuth token). The shared service token, the legacy REST token and the
   * auth-disabled loopback bypass carry no tenant, so they are refused instead of
   * falling back to the process default tenant. Defaults to
   * HYPERCRAWL_TENANCY=multi.
   */
  multiTenant?: boolean;
  /** `scopes` absent means a resolver that predates scopes: treated as all scopes. */
  resolveApiKey?: (key: string) => Promise<{ tenantId: string; userId: string; permissions: string[]; scopes?: readonly string[] } | null>;
  /**
   * Optional shared service credential for a trusted service caller.
   *
   * Empty or unset disables the branch entirely: it must never turn an absent
   * or empty bearer into a valid credential.
   */
  sharedToken?: string;
  /**
   * Firebase ID-token verifier. Unset disables the Firebase path. A verified user
   * still needs a server-owned tenant from {@link resolveUserTenant}.
   */
  verify?: TokenVerifier;
  /** Server-owned user mapping, never a tenant supplied by the request. */
  resolveUserTenant?: (uid: string) => Promise<string | null>;
  /** Resolves an OAuth access token (`hco_`) to its grant, or null. Unset rejects every `hco_` token. */
  resolveOAuthToken?: (token: string) => Promise<{ tenantId: string; userId: string; scopes?: readonly string[] } | null>;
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

function sendForbidden(res: ServerResponse, scope: Scope): void {
  if (res.headersSent) return;
  res.statusCode = 403;
  res.setHeader("www-authenticate", `Bearer error="insufficient_scope", scope="${scope}"`);
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32003, message: `forbidden: this credential lacks the ${scope} scope` }, id: null }));
}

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
  /** Scopes the credential grants. Tenantless single-tenant credentials hold all scopes. */
  scopes: readonly Scope[];
}

export function isMultiTenant(opts: Pick<AuthGateOptions, "multiTenant">, env: NodeJS.ProcessEnv = process.env): boolean {
  return opts.multiTenant ?? env.HYPERCRAWL_TENANCY === "multi";
}

function toScopes(raw: readonly string[] | undefined): Scope[] {
  if (raw === undefined) return [...ALL_SCOPES];
  return ALL_SCOPES.filter((s) => raw.includes(s));
}

export function hasScope(identity: Pick<AuthIdentity, "scopes">, scope: Scope): boolean {
  return identity.scopes.includes(scope);
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Scope one MCP tool call needs, read from the tool's EXPLICIT metadata
 * (`TOOL_SCOPES` in mcp-server toolsets.ts; facades take the scope of the tool
 * their action/mode routes to). There is no name-pattern fallback: a tool with no
 * metadata — a new tool someone forgot to classify, or a name that is not
 * registered at all — needs `admin` (fail closed), so read/run-only keys are
 * refused rather than silently granted `run`.
 */
export function requiredToolScope(name: string, args: unknown): Scope {
  return toolScope(name, args) ?? "admin";
}

const RANK: Record<Scope, number> = { read: 0, run: 1, admin: 2 };

/** Scopes one MCP JSON-RPC body needs (a batch needs every element's scope). */
export function requiredMcpScopes(body: unknown): Scope[] {
  const items = Array.isArray(body) ? body : [body];
  const out = new Set<Scope>();
  for (const item of items) {
    if (record(item) && item.method === "tools/call") {
      const params = record(item.params) ? item.params : {};
      out.add(typeof params.name === "string" ? requiredToolScope(params.name, params.arguments) : "admin");
    } else {
      out.add("read");
    }
  }
  return [...out].sort((a, b) => RANK[a] - RANK[b]);
}

const OPEN_REST = new Set(["/v1/healthz", "/v1/health", "/v1/openapi.json"]);

/**
 * Scope a /v1 REST route needs, or null for the open probes. Reads need `read`;
 * writing sessions or accounts (planting a login, enrolling or deleting an account,
 * reading an exit's proxy credentials, starting a guided login) needs `admin`;
 * every other write (crawl, acquire, search, platform, discovery, uploads,
 * Instagram actions) needs `run`.
 */
export function requiredRestScope(method: string, path: string): Scope | null {
  if (OPEN_REST.has(path)) return null;
  const m = method.toUpperCase();
  if (m === "GET" || m === "HEAD") return "read";
  if (path === "/v1/sessions" || path === "/v1/accounts") return "admin";
  if (path === "/v1/instagram/accounts") return "admin";
  if (path.startsWith("/v1/instagram/accounts/")) {
    if (m === "DELETE" || /\/(proxy|login)(\/|$)/.test(path)) return "admin";
  }
  return "run";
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
  const multi = isMultiTenant(opts);
  if (opts.disabled) return !multi && isLoopbackPeer(req) ? { scopes: ALL_SCOPES } : null;
  const token = extractBearer(req);
  if (!token) return null;
  // OAuth access tokens never fall through either. The resolver binds the
  // token to this resource; the handler runs only under the grant's tenant.
  if (token.startsWith("hco_")) {
    if (!/^hco_[a-f0-9]{64}$/.test(token) || !opts.resolveOAuthToken) return null;
    let grant;
    try { grant = await opts.resolveOAuthToken(token); } catch { return null; }
    return grant?.tenantId ? { tenantId: grant.tenantId, uid: grant.userId, scopes: toScopes(grant.scopes) } : null;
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
    return { tenantId: identity.tenantId, uid: identity.userId, scopes: toScopes(identity.scopes) };
  }
  // The shared token names no tenant: single-tenant deployments only.
  if (!multi && opts.sharedToken && sharedTokenMatches(token, opts.sharedToken)) return { uid: SERVICE_UID, scopes: ALL_SCOPES };
  // Firebase ID token last: the `hypercrawl auth token` flow. A verified user runs
  // only under a server-owned tenant assignment; no assignment, no access.
  if (!opts.verify) return null;
  let uid: string;
  try { uid = (await opts.verify(token)).uid; } catch { return null; }
  let tenantId: string | null | undefined;
  try { tenantId = await opts.resolveUserTenant?.(uid); } catch { return null; }
  return tenantId ? { tenantId, uid, scopes: ALL_SCOPES } : null;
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
 * JSON-RPC error body and the wrapped handler is never invoked. A valid
 * credential without the scope the JSON-RPC body needs ({@link requiredMcpScopes})
 * yields HTTP 403 `insufficient_scope`. In multi-tenant mode a credential that
 * names no tenant is a 401: there is no fallback tenant.
 */
export function withAuth(opts: AuthGateOptions, handler: GatedHandler): GatedHandler {
  return async (req, res, parsedBody) => {
    const identity = await authenticateRequest(opts, req, parsedBody);
    if (!identity || (isMultiTenant(opts) && !identity.tenantId)) {
      sendUnauthorized(res, opts.resourceMetadataUrl);
      return;
    }
    const missing = requiredMcpScopes(parsedBody).find((scope) => !hasScope(identity, scope));
    if (missing) {
      sendForbidden(res, missing);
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
 * Both routes drive a browser, so the credential needs the `run` scope; one
 * without it (or, in multi-tenant mode, one naming no tenant) is refused (null).
 */
export async function authorizeLegacyRest(
  opts: AuthGateOptions & { restToken?: string },
  req: IncomingMessage,
): Promise<AuthIdentity | null> {
  const multi = isMultiTenant(opts);
  const token = extractBearer(req);
  if (!multi && token && opts.restToken && sharedTokenMatches(token, opts.restToken)) {
    return { uid: "svc:rest-token", scopes: ALL_SCOPES };
  }
  const identity = await authenticateRequest(opts, req, undefined);
  if (!identity || !hasScope(identity, "run") || (multi && !identity.tenantId)) return null;
  return identity;
}

/** The caller's HyperCrawl key: x-api-key first, then the bearer token. */
export function restKey(req: IncomingMessage): string | null {
  const header = req.headers["x-api-key"];
  const apiKey = Array.isArray(header) ? header[0] : header;
  if (apiKey) return apiKey;
  return extractBearer(req);
}

/**
 * Scope gate for the /v1 REST façade, called before the façade runs. Returns
 * null to let the request through (the façade still authenticates and applies
 * its fine-grained permissions), or a refusal. It refuses a valid key that lacks
 * the route's coarse scope (403), and in multi-tenant mode any request without a
 * valid tenant key (401) — including the auth-disabled loopback bypass.
 */
export async function authorizeRestScope(
  opts: Pick<AuthGateOptions, "resolveApiKey" | "multiTenant" | "disabled">,
  req: IncomingMessage,
): Promise<{ status: number; error: string } | null> {
  const path = (req.url ?? "").split("?")[0] ?? "";
  const scope = requiredRestScope(req.method ?? "GET", path);
  if (!scope) return null;
  const key = restKey(req);
  let identity: Awaited<ReturnType<NonNullable<AuthGateOptions["resolveApiKey"]>>> = null;
  if (key && /^hc_[a-f0-9]{48}$/.test(key) && opts.resolveApiKey) {
    try { identity = await opts.resolveApiKey(key); } catch { identity = null; }
  }
  if (!identity?.tenantId) {
    return isMultiTenant(opts) ? { status: 401, error: "a tenant API key is required" } : null;
  }
  if (!toScopes(identity.scopes).includes(scope)) return { status: 403, error: `api key lacks the ${scope} scope` };
  return null;
}

/** Former name of {@link withAuth}, kept for callers that predate the rename. */
export const withFirebaseAuth = withAuth;

/**
 * Real Firebase Admin verifier. Lazily initializes firebase-admin with
 * application-default credentials, guarding against double-init. Never invoked
 * by unit tests (no live calls) — construction is isolated here.
 */
export function firebaseVerifier(projectId: string): TokenVerifier {
  return async (token: string) => {
    // firebase-admin is a CommonJS package without an `__esModule` marker, so
    // under NodeNext ESM resolution the dynamic-import namespace only surfaces
    // `{ default, 'module.exports' }` — `apps`/`credential`/`auth` live solely
    // on the default export. Reaching for them on the namespace yields
    // `undefined` and throws at runtime. Unwrap the default export first.
    const adminMod = await import("firebase-admin");
    const admin = (adminMod as unknown as { default?: typeof adminMod }).default ?? adminMod;
    if (admin.apps.length === 0) {
      admin.initializeApp({ credential: admin.credential.applicationDefault(), projectId });
    }
    const decoded = await admin.auth().verifyIdToken(token);
    return { uid: decoded.uid };
  };
}
