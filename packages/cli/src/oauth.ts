/**
 * Standard MCP OAuth sign-in for the HTTP transport, so claude.ai custom
 * connectors and Claude Code can connect without a bridge.
 *
 * - Discovery: RFC 9728 protected-resource and RFC 8414 server metadata.
 * - Registration (RFC 7591) is stateless: the client id is an HMAC-signed list
 *   of allowlisted redirect URIs, so a restart never forgets a connector.
 * - /oauth/authorize requires PKCE S256 and shows a consent form where the user
 *   pastes an existing `hc_` API key with the `mcp` permission. The key is only
 *   resolved to tenant + user; it is never stored, echoed, logged or put in a URL.
 *   Pending consents live in memory, expire after 10 minutes and are single use.
 * - /oauth/token and /oauth/revoke delegate to OAuthTokenStore.
 * - Scopes: the client may request `read`, `run`, `admin` (space separated);
 *   `mcp` or no scope asks for everything. The grant is bound to the approving
 *   key's id and gets the requested scopes intersected with that key's scopes,
 *   so an OAuth token can never do more than the key that approved it.
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ApiKeyScope, OAuthTokenStore, ResolvedTenant } from "@hypercrawl/registry";
import { CliError } from "./errors.js";

export interface OAuthConfig { publicUrl: string; secret: string }
export interface OAuthDeps {
  store: Pick<OAuthTokenStore, "createCode" | "exchangeCode" | "refresh" | "revoke">;
  resolveApiKey: (key: string) => Promise<ResolvedTenant | null>;
  readBody: (req: IncomingMessage) => Promise<string>;
}

/** Off unless HYPERCRAWL_OAUTH_ENABLED=1; when on, a missing setting stops startup. */
export function loadOAuthConfig(env: NodeJS.ProcessEnv): OAuthConfig | undefined {
  if (env.HYPERCRAWL_OAUTH_ENABLED !== "1") return undefined;
  const fail = (msg: string): never => { throw new CliError(`HYPERCRAWL_OAUTH_ENABLED=1 requires ${msg}`); };
  const raw = env.HYPERCRAWL_PUBLIC_URL || fail("HYPERCRAWL_PUBLIC_URL (the public https origin, e.g. https://hypercrawl.example)");
  let url: URL;
  try { url = new URL(raw); } catch { return fail("HYPERCRAWL_PUBLIC_URL to be a valid URL"); }
  if (url.protocol !== "https:" || url.search || url.hash) fail("HYPERCRAWL_PUBLIC_URL to be an https origin without query or fragment");
  if ((env.HYPERCRAWL_OAUTH_SECRET ?? "").length < 32) fail("HYPERCRAWL_OAUTH_SECRET of at least 32 characters");
  if (!env.DATABASE_URL) fail("DATABASE_URL (OAuth grants live in Postgres)");
  return { publicUrl: url.href.replace(/\/+$/, ""), secret: env.HYPERCRAWL_OAUTH_SECRET! };
}

export const oauthResource = (cfg: OAuthConfig): string => `${cfg.publicUrl}/mcp`;
export const resourceMetadataUrl = (cfg: OAuthConfig): string => `${cfg.publicUrl}/.well-known/oauth-protected-resource/mcp`;

const CLAUDE_CALLBACKS = new Set(["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"]);
const CURSOR_CALLBACKS = new Set([
  "https://www.cursor.com/agents/mcp/oauth/callback",
  "https://cursor.com/agents/mcp/oauth/callback",
]);
const PENDING_TTL_MS = 10 * 60_000;
const MAX_PENDING = 1000;

/** Exact hosted client callbacks, or a plain-http loopback callback on any port. */
export function allowedRedirect(uri: unknown): uri is string {
  if (typeof uri !== "string" || uri.length > 512) return false;
  if (CLAUDE_CALLBACKS.has(uri) || CURSOR_CALLBACKS.has(uri)) return true;
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  return u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1") && !u.username && !u.password && !u.hash;
}

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

interface Client { redirectUris: string[]; name: string }
interface Pending {
  clientId: string; client: Client; redirectUri: string; codeChallenge: string; state?: string; expires: number;
  /** Scopes the client asked for; undefined = every scope the approving key holds. */
  requested?: ApiKeyScope[];
}

const SCOPE_VALUES = new Set(["mcp", "read", "run", "admin"]);

/** Parse an OAuth `scope` parameter. null = invalid; undefined = everything the key allows. */
export function parseRequestedScopes(raw: string | null): ApiKeyScope[] | undefined | null {
  const parts = (raw ?? "").split(/\s+/).filter(Boolean);
  if (parts.some((p) => !SCOPE_VALUES.has(p))) return null;
  if (parts.length === 0 || parts.includes("mcp")) return undefined;
  return (["read", "run", "admin"] as const).filter((s) => parts.includes(s));
}

export function createOAuthHandler(cfg: OAuthConfig, deps: OAuthDeps): (req: IncomingMessage, res: ServerResponse) => Promise<boolean> {
  const issuer = cfg.publicUrl, resource = oauthResource(cfg);
  const pending = new Map<string, Pending>();
  const sign = (payload: string) => createHmac("sha256", cfg.secret).update(payload).digest("base64url");

  const clientIdFor = (client: Client) => {
    const payload = Buffer.from(JSON.stringify(client)).toString("base64url");
    return `hcc1.${payload}.${sign(payload)}`;
  };
  const verifyClient = (id: unknown): Client | null => {
    const [tag, payload, mac] = typeof id === "string" ? id.split(".") : [];
    if (tag !== "hcc1" || !payload || !mac) return null;
    const a = Buffer.from(mac), b = Buffer.from(sign(payload));
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    try { return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Client; } catch { return null; }
  };

  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.statusCode = status;
    res.setHeader("content-type", "application/json");
    res.setHeader("cache-control", "no-store");
    res.end(JSON.stringify(body));
  };
  const html = (res: ServerResponse, status: number, body: string, formTarget = "") => {
    // Cursor canonicalizes www, then returns to its shared Grok MCP dashboard.
    // Chrome applies form-action to every redirect after the consent POST.
    const returnTargets = CURSOR_CALLBACKS.has(formTarget)
      ? ["https://cursor.com/agents/mcp/oauth/callback", "https://grok.com/dashboard/plugins/mcp"]
      : [];
    const formSource = formTarget ? new URL(formTarget).origin : "";
    const formAction = [...new Set(["'self'", formSource, ...returnTargets].filter(Boolean))].join(" ");
    res.statusCode = status;
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-frame-options", "DENY");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    // Chrome applies form-action to the redirect that follows the POST.
    res.setHeader("content-security-policy", `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'`);
    res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Connect to HyperCrawl</title>
<style>body{font:16px system-ui;max-width:28rem;margin:4rem auto;padding:0 1rem}input{width:100%;padding:.5rem;margin:.5rem 0}button{padding:.5rem 1rem}</style>
</head><body>${body}</body></html>`);
  };
  const redirect = (res: ServerResponse, to: string, params: Record<string, string | undefined>) => {
    const url = new URL(to);
    for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
    res.statusCode = 302;
    res.setHeader("location", url.href);
    res.setHeader("cache-control", "no-store");
    res.end();
  };

  const consentPage = (res: ServerResponse, p: Pending, error?: string) => {
    const now = Date.now();
    for (const [id, old] of pending) if (old.expires <= now) pending.delete(id);
    if (pending.size >= MAX_PENDING) { html(res, 503, "<p>Too many sign-ins in progress. Try again shortly.</p>"); return; }
    const id = randomBytes(32).toString("base64url");
    pending.set(id, { ...p, expires: now + PENDING_TTL_MS });
    html(res, error ? 400 : 200, `<h1>Connect ${esc(p.client.name)} to HyperCrawl</h1>
<p>Access requested: <b>${esc((p.requested ?? ["read", "run", "admin"]).join(", "))}</b> (never more than your key allows).</p>
<p>After you approve, HyperCrawl sends you back to <b>${esc(new URL(p.redirectUri).host)}</b>.</p>
${error ? `<p role="alert"><b>${esc(error)}</b></p>` : ""}
<form method="post" action="/oauth/authorize"><input type="hidden" name="request" value="${id}">
<label>HyperCrawl API key with the mcp permission<input name="api_key" type="password" autocomplete="off" required></label>
<button name="action" value="approve">Approve</button> <button name="action" value="deny" formnovalidate>Deny</button></form>`, p.redirectUri);
  };

  async function authorizeGet(req: IncomingMessage, res: ServerResponse, q: URLSearchParams) {
    const clientId = q.get("client_id") ?? "", redirectUri = q.get("redirect_uri") ?? "";
    const client = verifyClient(clientId);
    // Never redirect to an unverified URI: show the error here instead.
    if (!client || !client.redirectUris.includes(redirectUri)) { html(res, 400, "<p>Unknown client or redirect URI.</p>"); return; }
    const state = q.get("state") ?? undefined;
    const fail = (error: string) => redirect(res, redirectUri, { error, state, iss: issuer });
    if (q.get("response_type") !== "code") return fail("unsupported_response_type");
    const codeChallenge = q.get("code_challenge") ?? "";
    if (q.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) return fail("invalid_request");
    const asked = q.get("resource");
    if (asked && asked.replace(/\/+$/, "") !== resource) return fail("invalid_target");
    const requested = parseRequestedScopes(q.get("scope"));
    if (requested === null) return fail("invalid_scope");
    consentPage(res, { clientId, client, redirectUri, codeChallenge, state, expires: 0, ...(requested ? { requested } : {}) });
  }

  async function authorizePost(req: IncomingMessage, res: ServerResponse) {
    const f = new URLSearchParams(await deps.readBody(req));
    const id = f.get("request") ?? "";
    const p = pending.get(id);
    pending.delete(id);
    if (!p || p.expires <= Date.now()) { html(res, 400, "<p>This sign-in expired. Start again from your client.</p>"); return; }
    if (f.get("action") === "deny") return redirect(res, p.redirectUri, { error: "access_denied", state: p.state, iss: issuer });
    const key = f.get("api_key") ?? "";
    let identity: ResolvedTenant | null = null;
    if (/^hc_[a-f0-9]{48}$/.test(key)) identity = await deps.resolveApiKey(key).catch(() => null);
    const permitted = identity && (identity.permissions.length === 0 || identity.permissions.includes("mcp"));
    if (!identity?.tenantId || !permitted) return consentPage(res, p, "That key was not accepted. Use an active key with the mcp permission.");
    const keyScopes = identity.scopes ?? [];
    const scopes = (p.requested ?? keyScopes).filter((s) => keyScopes.includes(s));
    if (scopes.length === 0) return redirect(res, p.redirectUri, { error: "invalid_scope", state: p.state, iss: issuer });
    const code = await deps.store.createCode({
      tenantId: identity.tenantId, userId: identity.userId, clientId: p.clientId, resource,
      codeChallenge: p.codeChallenge, redirectUri: p.redirectUri, apiKeyId: identity.keyId, scopes,
    });
    redirect(res, p.redirectUri, { code, state: p.state, iss: issuer });
  }

  async function tokenPost(req: IncomingMessage, res: ServerResponse) {
    const f = new URLSearchParams(await deps.readBody(req));
    const clientId = f.get("client_id") ?? "";
    if (!verifyClient(clientId)) return json(res, 401, { error: "invalid_client" });
    const asked = f.get("resource");
    if (asked && asked.replace(/\/+$/, "") !== resource) return json(res, 400, { error: "invalid_target" });
    const grant = f.get("grant_type");
    const pair = grant === "authorization_code"
      ? await deps.store.exchangeCode(f.get("code") ?? "", { clientId, redirectUri: f.get("redirect_uri") ?? "", codeVerifier: f.get("code_verifier") ?? "" })
      : grant === "refresh_token" ? await deps.store.refresh(f.get("refresh_token") ?? "", clientId)
      : undefined;
    if (pair === undefined) return json(res, 400, { error: "unsupported_grant_type" });
    if (!pair) return json(res, 400, { error: "invalid_grant" });
    json(res, 200, { access_token: pair.accessToken, token_type: "Bearer", expires_in: pair.expiresIn, refresh_token: pair.refreshToken, scope: pair.scopes.join(" ") });
  }

  async function register(req: IncomingMessage, res: ServerResponse) {
    let body: { redirect_uris?: unknown; client_name?: unknown };
    try { body = JSON.parse(await deps.readBody(req)); } catch { return json(res, 400, { error: "invalid_client_metadata" }); }
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > 5 || !uris.every(allowedRedirect)) {
      return json(res, 400, { error: "invalid_redirect_uri", error_description: "Only supported Claude/Cursor callbacks and http loopback redirects are allowed." });
    }
    const name = typeof body.client_name === "string" && body.client_name.trim() ? body.client_name.trim().slice(0, 100) : "MCP client";
    const client: Client = { redirectUris: uris, name };
    json(res, 201, {
      client_id: clientIdFor(client), client_id_issued_at: Math.floor(Date.now() / 1000), client_name: name,
      redirect_uris: uris, token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
    });
  }

  const resourceMetadata = { resource, authorization_servers: [issuer], bearer_methods_supported: ["header"], scopes_supported: ["mcp", "read", "run", "admin"] };
  const serverMetadata = {
    issuer, authorization_endpoint: `${issuer}/oauth/authorize`, token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`, revocation_endpoint: `${issuer}/oauth/revoke`,
    response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"], scopes_supported: ["mcp", "read", "run", "admin"],
    authorization_response_iss_parameter_supported: true,
  };

  return async (req, res) => {
    const url = new URL(req.url ?? "/", "http://local");
    const route = `${req.method} ${url.pathname}`;
    switch (route) {
      case "GET /.well-known/oauth-protected-resource":
      case "GET /.well-known/oauth-protected-resource/mcp": json(res, 200, resourceMetadata); return true;
      case "GET /.well-known/oauth-authorization-server": json(res, 200, serverMetadata); return true;
      case "POST /oauth/register": await register(req, res); return true;
      case "GET /oauth/authorize": await authorizeGet(req, res, url.searchParams); return true;
      case "POST /oauth/authorize": await authorizePost(req, res); return true;
      case "POST /oauth/token": await tokenPost(req, res); return true;
      case "POST /oauth/revoke": await deps.store.revoke(new URLSearchParams(await deps.readBody(req)).get("token") ?? ""); json(res, 200, {}); return true;
      default: return false;
    }
  };
}
