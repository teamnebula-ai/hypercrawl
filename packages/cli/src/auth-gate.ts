import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { runWithTenant } from "@hypercrawl/mcp-server";
import { permitsResearchRequest } from "./mcp-research-scope.js";

export type TokenVerifier = (token: string) => Promise<{ uid: string }>;

export interface AuthGateOptions {
  verify: TokenVerifier;
  disabled?: boolean;
  resolveApiKey?: (key: string) => Promise<{ tenantId: string; userId: string; permissions: string[] } | null>;
  /** Server-owned user mapping, never a tenant supplied by the request. */
  resolveUserTenant?: (uid: string) => Promise<string | null>;
  /**
   * Optional shared service credential, accepted INSTEAD of a Firebase ID token.
   *
   * A Firebase ID token is a ~1h credential minted from an interactive
   * email/password sign-in, which is the wrong shape for a service caller such
   * as NebOS. Cloud Run IAM already authenticates the calling service account
   * on X-Serverless-Authorization; this authenticates the application itself on
   * Authorization, so the two gates stop competing for one header.
   *
   * Empty or unset disables the branch entirely — it must never turn an absent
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
function sharedTokenMatches(presented: string, expected: string): boolean {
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

/**
 * Wraps a node:http handler with Firebase ID-token verification.
 *
 * When disabled, the handler runs unguarded for LOOPBACK PEERS ONLY; a remote
 * peer still gets 401. The README has always described the bypass that way and
 * index.ts calls it "loopback/local dev", but nothing enforced it, so
 * HYPERCRAWL_AUTH_DISABLED=1 on a host bound to a public interface served every
 * caller unguarded. That is live on the hypercrawl Cloud Run service today
 * (ingress: all), where only a Cloud Run IAM binding stands between the
 * internet and an unauthenticated browser-automation API holding DATABASE_URL
 * and SESSION_ENC_KEY — one IAM edit away from full exposure.
 *
 * REVIEW.md carried this as a deferred SECRET-SAFETY finding. Enforcing it per
 * request rather than refusing to bind keeps the container startable on Cloud
 * Run, which must bind 0.0.0.0, while still failing closed for remote callers.
 *
 * Otherwise an absent/malformed/invalid Bearer token yields HTTP 401 with a
 * JSON-RPC error body and the wrapped handler is never invoked.
 */
export function withFirebaseAuth(opts: AuthGateOptions, handler: GatedHandler): GatedHandler {
  return async (req, res, parsedBody) => {
    const deny = (): void => sendUnauthorized(res, opts.resourceMetadataUrl);
    if (opts.disabled) {
      if (!isLoopbackPeer(req)) {
        deny();
        return;
      }
      await handler(req, res, parsedBody);
      return;
    }
    const token = extractBearer(req);
    if (!token) {
      deny();
      return;
    }
    // OAuth access tokens never fall through either. The resolver binds the
    // token to this resource; the handler runs only under the grant's tenant.
    if (token.startsWith("hco_")) {
      if (!/^hco_[a-f0-9]{64}$/.test(token) || !opts.resolveOAuthToken) {
        deny();
        return;
      }
      let grant;
      try {
        grant = await opts.resolveOAuthToken(token);
      } catch {
        deny();
        return;
      }
      if (!grant?.tenantId) {
        deny();
        return;
      }
      await runWithTenant(grant.tenantId, () => handler(req, res, parsedBody, grant.userId));
      return;
    }
    // API keys never fall through to Firebase or the shared service identity.
    if (token.startsWith("hc_")) {
      if (!/^hc_[a-f0-9]{48}$/.test(token) || !opts.resolveApiKey) {
        deny();
        return;
      }
      let identity;
      try {
        identity = await opts.resolveApiKey(token);
      } catch {
        deny();
        return;
      }
      if (!identity?.tenantId || (identity.permissions.length > 0 && !identity.permissions.includes("mcp") &&
        !permitsResearchRequest(identity.permissions, req.method, parsedBody))) {
        deny();
        return;
      }
      await runWithTenant(identity.tenantId, () => handler(req, res, parsedBody, identity.userId));
      return;
    }
    // Shared service credential first: cheap, and it keeps a service caller off
    // the Firebase path entirely. Firebase remains the fallback so the
    // `hypercrawl auth token` flow requires a server-owned tenant assignment.
    if (opts.sharedToken && sharedTokenMatches(token, opts.sharedToken)) {
      await handler(req, res, parsedBody, SERVICE_UID);
      return;
    }
    let uid: string;
    try {
      const decoded = await opts.verify(token);
      uid = decoded.uid;
    } catch {
      deny();
      return;
    }
    let tenantId;
    try {
      tenantId = await opts.resolveUserTenant?.(uid);
    } catch {
      deny();
      return;
    }
    if (!tenantId) {
      deny();
      return;
    }
    await runWithTenant(tenantId, () => handler(req, res, parsedBody, uid));
  };
}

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
