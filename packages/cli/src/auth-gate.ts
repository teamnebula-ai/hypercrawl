import type { IncomingMessage, ServerResponse } from "node:http";

export type TokenVerifier = (token: string) => Promise<{ uid: string }>;

export interface AuthGateOptions {
  verify: TokenVerifier;
  disabled?: boolean;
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

function sendUnauthorized(res: ServerResponse): void {
  if (res.headersSent) return;
  res.statusCode = 401;
  res.setHeader("content-type", "application/json");
  res.end(UNAUTHORIZED_BODY);
}

/**
 * True only for a peer on the loopback interface.
 *
 * Unknown peers count as remote: this gates a bypass, so an address we cannot
 * read must fail closed rather than open.
 */
function isLoopbackPeer(req: IncomingMessage): boolean {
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
    if (opts.disabled) {
      if (!isLoopbackPeer(req)) {
        sendUnauthorized(res);
        return;
      }
      await handler(req, res, parsedBody);
      return;
    }
    const token = extractBearer(req);
    if (!token) {
      sendUnauthorized(res);
      return;
    }
    let uid: string;
    try {
      const decoded = await opts.verify(token);
      uid = decoded.uid;
    } catch {
      sendUnauthorized(res);
      return;
    }
    await handler(req, res, parsedBody, uid);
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
