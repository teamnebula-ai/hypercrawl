import { describe, it, expect, vi } from "vitest";
import { currentTenant } from "@hypercrawl/mcp-server";
import { withFirebaseAuth, firebaseVerifier, SERVICE_UID, type TokenVerifier } from "./auth-gate.js";

// Reproduce firebase-admin's real ESM interop shape: a CommonJS package whose
// dynamic-import namespace surfaces members ONLY under `default` (no top-level
// `apps`/`credential`/`auth`). This is the exact contract that broke the gate.
const fbApps: unknown[] = [];
const verifyIdToken = vi.fn(async (token: string) => ({ uid: "uid-for-" + token }));
const initializeApp = vi.fn(() => {
  fbApps.push({});
});
vi.mock("firebase-admin", () => ({
  default: {
    apps: fbApps,
    initializeApp,
    credential: { applicationDefault: () => ({ kind: "adc" }) },
    auth: () => ({ verifyIdToken }),
  },
}));

interface FakeReq {
  headers: Record<string, string | undefined>;
  socket: { remoteAddress?: string };
}

interface FakeRes {
  statusCode: number;
  headersSent: boolean;
  headers: Record<string, string>;
  body: string | undefined;
  setHeader(name: string, value: string): void;
  end(chunk?: string): void;
}

function makeReq(authorization?: string, remoteAddress = "127.0.0.1"): FakeReq {
  return {
    headers: authorization === undefined ? {} : { authorization },
    socket: { remoteAddress },
  };
}

function makeRes(): FakeRes {
  return {
    statusCode: 200,
    headersSent: false,
    headers: {},
    body: undefined,
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    end(chunk) {
      this.body = chunk;
      this.headersSent = true;
    },
  };
}

const unauthorizedBody = JSON.stringify({
  jsonrpc: "2.0",
  error: { code: -32001, message: "unauthorized" },
  id: null,
});

describe("withFirebaseAuth", () => {
  it("bypasses verification when disabled", async () => {
    const verify = vi.fn<TokenVerifier>();
    const handler = vi.fn(async () => {});
    const gated = withFirebaseAuth({ verify, disabled: true }, handler);

    const req = makeReq();
    const res = makeRes();
    await gated(req as any, res as any, { some: "body" });

    expect(handler).toHaveBeenCalledOnce();
    expect(verify).not.toHaveBeenCalled();
  });

  it("returns 401 and does not call handler when the header is missing", async () => {
    const verify = vi.fn<TokenVerifier>();
    const handler = vi.fn(async () => {});
    const gated = withFirebaseAuth({ verify, resolveUserTenant: async () => "test-tenant" }, handler);

    const req = makeReq();
    const res = makeRes();
    await gated(req as any, res as any, {});

    expect(res.statusCode).toBe(401);
    expect(res.headers["content-type"]).toBe("application/json");
    expect(res.body).toBe(unauthorizedBody);
    expect(handler).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
  });

  it("returns 401 when the header is malformed (not Bearer)", async () => {
    const verify = vi.fn<TokenVerifier>();
    const handler = vi.fn(async () => {});
    const gated = withFirebaseAuth({ verify, resolveUserTenant: async () => "test-tenant" }, handler);

    const req = makeReq("Basic abc123");
    const res = makeRes();
    await gated(req as any, res as any, {});

    expect(res.statusCode).toBe(401);
    expect(res.body).toBe(unauthorizedBody);
    expect(handler).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
  });

  it("returns 401 and does not call handler when verify throws", async () => {
    const verify = vi.fn(async () => {
      throw new Error("expired token");
    });
    const handler = vi.fn(async () => {});
    const gated = withFirebaseAuth({ verify, resolveUserTenant: async () => "test-tenant" }, handler);

    const req = makeReq("Bearer badtoken");
    const res = makeRes();
    await gated(req as any, res as any, {});

    expect(res.statusCode).toBe(401);
    expect(res.body).toBe(unauthorizedBody);
    expect(verify).toHaveBeenCalledWith("badtoken");
    expect(handler).not.toHaveBeenCalled();
  });

  it("calls the handler once when the token is valid", async () => {
    const verify = vi.fn(async () => ({ uid: "user-123" }));
    const handler = vi.fn(async () => {});
    const gated = withFirebaseAuth({ verify, resolveUserTenant: async () => "test-tenant" }, handler);

    const req = makeReq("Bearer goodtoken");
    const res = makeRes();
    const body = { jsonrpc: "2.0", method: "ping" };
    await gated(req as any, res as any, body);

    expect(verify).toHaveBeenCalledWith("goodtoken");
    expect(handler).toHaveBeenCalledOnce();
    expect(res.statusCode).toBe(200);
  });
});

describe("firebaseVerifier (firebase-admin ESM interop)", () => {
  it("reaches admin members via the default export and verifies the token", async () => {
    // If the verifier touched the namespace's top-level `apps`/`credential`/
    // `auth` (all undefined under CJS interop), this would throw a TypeError.
    const verify = firebaseVerifier("hypercrawl-neb");
    const result = await verify("tok-abc");

    expect(result).toEqual({ uid: "uid-for-tok-abc" });
    expect(initializeApp).toHaveBeenCalledOnce();
    expect(verifyIdToken).toHaveBeenCalledWith("tok-abc");
  });

  it("does not re-initialize when an app already exists", async () => {
    // fbApps now has one entry from the previous test → initializeApp skipped.
    initializeApp.mockClear();
    const verify = firebaseVerifier("hypercrawl-neb");
    await verify("tok-def");
    expect(initializeApp).not.toHaveBeenCalled();
  });
});

describe("withFirebaseAuth: the disabled bypass is loopback-only", () => {
  // HYPERCRAWL_AUTH_DISABLED=1 is documented as local dev only (README) and
  // index.ts calls it "loopback/local dev", but nothing enforced it. It is set
  // on the hypercrawl Cloud Run service with ingress: all, where a single IAM
  // edit would have exposed an unauthenticated API holding DATABASE_URL and
  // SESSION_ENC_KEY. REVIEW.md tracked it as a deferred finding.
  const verify: TokenVerifier = async () => ({ uid: "never" });

  it("serves a loopback peer unguarded", async () => {
    let ran = false;
    const gated = withFirebaseAuth({ verify, disabled: true }, async () => {
      ran = true;
    });

    const res = makeRes();
    await gated(makeReq(undefined, "127.0.0.1") as never, res as never, null);

    expect(ran).toBe(true);
    expect(res.statusCode).toBe(200);
  });

  it("serves an IPv6 loopback peer unguarded", async () => {
    let ran = false;
    const gated = withFirebaseAuth({ verify, disabled: true }, async () => {
      ran = true;
    });

    await gated(makeReq(undefined, "::1") as never, makeRes() as never, null);

    expect(ran).toBe(true);
  });

  it("serves a v4-mapped loopback peer unguarded", async () => {
    let ran = false;
    const gated = withFirebaseAuth({ verify, disabled: true }, async () => {
      ran = true;
    });

    await gated(makeReq(undefined, "::ffff:127.0.0.1") as never, makeRes() as never, null);

    expect(ran).toBe(true);
  });

  it("refuses a remote peer even though auth is disabled", async () => {
    let ran = false;
    const gated = withFirebaseAuth({ verify, disabled: true }, async () => {
      ran = true;
    });

    const res = makeRes();
    await gated(makeReq(undefined, "203.0.113.9") as never, res as never, null);

    expect(ran).toBe(false);
    expect(res.statusCode).toBe(401);
  });

  it("fails closed when the peer address is unreadable", async () => {
    let ran = false;
    const gated = withFirebaseAuth({ verify, disabled: true }, async () => {
      ran = true;
    });

    // Built directly: makeReq's default would supply a loopback address.
    const req = { headers: {}, socket: {} };
    const res = makeRes();
    await gated(req as never, res as never, null);

    expect(ran).toBe(false);
    expect(res.statusCode).toBe(401);
  });
});

describe("withFirebaseAuth: shared service token", () => {
  // A Firebase ID token is minted from an interactive email/password sign-in,
  // which no service caller can do. Cloud Run IAM authenticates the calling
  // service account on X-Serverless-Authorization; this authenticates the
  // application on Authorization, so the two gates stop competing for one
  // header. Verified against the live service: an OIDC token on the side
  // channel plus a sentinel on Authorization reaches the container and the
  // sentinel is what the gate sees.
  const SHARED = "s".repeat(64);
  const neverVerify: TokenVerifier = async () => {
    throw new Error("verifyIdToken must not be reached for a shared-token caller");
  };

  it("accepts the shared token and attributes the service uid", async () => {
    let seenUid;
    const gated = withFirebaseAuth({ verify: neverVerify, sharedToken: SHARED }, async (_q, _s, _b, uid) => {
      seenUid = uid;
    });

    const res = makeRes();
    await gated(makeReq(`Bearer ${SHARED}`) as never, res as never, null);

    expect(seenUid).toBe(SERVICE_UID);
    expect(res.statusCode).toBe(200);
  });

  it("rejects a wrong token of the same length", async () => {
    let ran = false;
    const gated = withFirebaseAuth({ verify: neverVerify, sharedToken: SHARED }, async () => {
      ran = true;
    });

    const res = makeRes();
    await gated(makeReq(`Bearer ${"x".repeat(64)}`) as never, res as never, null);

    expect(ran).toBe(false);
    expect(res.statusCode).toBe(401);
  });

  it("rejects a token of a different length without throwing", async () => {
    // timingSafeEqual throws on unequal-length buffers, so the length check has
    // to come first or this becomes a 500 instead of a 401.
    let ran = false;
    const gated = withFirebaseAuth({ verify: neverVerify, sharedToken: SHARED }, async () => {
      ran = true;
    });

    const res = makeRes();
    await gated(makeReq("Bearer short") as never, res as never, null);

    expect(ran).toBe(false);
    expect(res.statusCode).toBe(401);
  });

  it("is inert when no shared token is configured, leaving Firebase behaviour intact", async () => {
    let verified = false;
    const verify: TokenVerifier = async (t) => {
      verified = true;
      return { uid: "firebase-" + t };
    };
    let seenUid;
    const gated = withFirebaseAuth({ verify, sharedToken: "", resolveUserTenant: async () => "test-tenant" }, async (_q, _s, _b, uid) => {
      seenUid = uid;
    });

    await gated(makeReq("Bearer some-firebase-token") as never, makeRes() as never, null);

    expect(verified).toBe(true);
    expect(seenUid).toBe("firebase-some-firebase-token");
  });

  it("never lets an empty configured token authenticate an empty bearer", async () => {
    let ran = false;
    const gated = withFirebaseAuth({ verify: neverVerify, sharedToken: "" }, async () => {
      ran = true;
    });

    const res = makeRes();
    await gated(makeReq("Bearer ") as never, res as never, null);

    expect(ran).toBe(false);
    expect(res.statusCode).toBe(401);
  });
});

describe("withFirebaseAuth: OAuth access tokens", () => {
  const tokenA = `hco_${"a".repeat(64)}`;
  const tokenB = `hco_${"b".repeat(64)}`;
  const metadata = "https://hc.test/.well-known/oauth-protected-resource/mcp";
  const resolveOAuthToken = vi.fn(async (token: string) =>
    token === tokenA ? { tenantId: "A", userId: "user-A" } : token === tokenB ? { tenantId: "B", userId: "user-B" } : null);
  const verify = vi.fn<TokenVerifier>(async () => ({ uid: "firebase" }));

  async function call(auth: string | undefined, opts: Partial<Parameters<typeof withFirebaseAuth>[0]> = {}) {
    const seen: Array<{ tenant?: string; uid?: string }> = [];
    const gated = withFirebaseAuth({ verify, resolveOAuthToken, resourceMetadataUrl: metadata, ...opts },
      async (_req, _res, _body, uid) => { seen.push({ tenant: currentTenant(), uid }); });
    const res = makeRes();
    await gated(makeReq(auth, "203.0.113.9") as never, res as never, undefined);
    return { res, seen };
  }

  it("runs the handler under the grant's tenant and user", async () => {
    expect((await call(`Bearer ${tokenA}`)).seen).toEqual([{ tenant: "A", uid: "user-A" }]);
    expect((await call(`Bearer ${tokenB}`)).seen).toEqual([{ tenant: "B", uid: "user-B" }]);
  });

  it("returns 401 with resource metadata for missing, unknown, malformed or unresolvable tokens", async () => {
    for (const auth of [undefined, `Bearer hco_${"c".repeat(64)}`, "Bearer hco_short"]) {
      const { res, seen } = await call(auth);
      expect(res.statusCode).toBe(401);
      expect(res.headers["www-authenticate"]).toBe(`Bearer resource_metadata="${metadata}"`);
      expect(seen).toEqual([]);
    }
    const thrown = await call(`Bearer ${tokenA}`, { resolveOAuthToken: async () => { throw new Error("db down"); } });
    expect(thrown.res.statusCode).toBe(401);
    expect(verify).not.toHaveBeenCalled();
  });

  it("rejects OAuth tokens when OAuth is not configured, and adds no header", async () => {
    const { res } = await call(`Bearer ${tokenA}`, { resolveOAuthToken: undefined, resourceMetadataUrl: undefined });
    expect(res.statusCode).toBe(401);
    expect(res.headers["www-authenticate"]).toBeUndefined();
    expect(res.body).toBe(unauthorizedBody);
  });
});
