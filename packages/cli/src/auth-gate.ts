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

function extractBearer(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const match = /^Bearer (.+)$/.exec(header);
  return match?.[1] ?? null;
}

/**
 * Wraps a node:http handler with Firebase ID-token verification.
 * When disabled, the handler runs unguarded (loopback/local dev only).
 * Otherwise an absent/malformed/invalid Bearer token yields HTTP 401 with a
 * JSON-RPC error body and the wrapped handler is never invoked.
 */
export function withFirebaseAuth(opts: AuthGateOptions, handler: GatedHandler): GatedHandler {
  return async (req, res, parsedBody) => {
    if (opts.disabled) {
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
