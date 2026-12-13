import { describe, it, expect, vi } from "vitest";
import { currentTenant } from "@hypercrawl/mcp-server";
import { withAuth, SERVICE_UID } from "./auth-gate.js";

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

describe("withAuth", () => {
  it("bypasses auth when disabled", async () => {
    const handler = vi.fn(async () => {});
    const gated = withAuth({ disabled: true }, handler);
    await gated(makeReq() as any, makeRes() as any, { some: "body" });
    expect(handler).toHaveBeenCalledOnce();
  });

  it("returns 401 and does not call handler when the header is missing", async () => {
    const handler = vi.fn(async () => {});
    const gated = withAuth({ sharedToken: "s".repeat(64) }, handler);
    const res = makeRes();
    await gated(makeReq() as any, res as any, {});
    expect(res.statusCode).toBe(401);
    expect(res.headers["content-type"]).toBe("application/json");
    expect(res.body).toBe(unauthorizedBody);
    expect(handler).not.toHaveBeenCalled();
  });

  it("returns 401 when the header is malformed (not Bearer)", async () => {
    const handler = vi.fn(async () => {});
    const gated = withAuth({ sharedToken: "s".repeat(64) }, handler);
    const res = makeRes();
    await gated(makeReq("Basic abc123") as any, res as any, {});
    expect(res.statusCode).toBe(401);
    expect(handler).not.toHaveBeenCalled();
  });

  it("returns 401 for an unknown bearer token", async () => {
    const handler = vi.fn(async () => {});
    const gated = withAuth({ sharedToken: "s".repeat(64) }, handler);
    const res = makeRes();
    await gated(makeReq("Bearer some-other-token") as any, res as any, {});
    expect(res.statusCode).toBe(401);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("withAuth: the disabled bypass is loopback-only", () => {
  // HYPERCRAWL_AUTH_DISABLED=1 is for local dev only; a remote peer must still
  // be refused even when the process binds a public interface.

  it("serves a loopback peer unguarded", async () => {
    let ran = false;
    const gated = withAuth({ disabled: true }, async () => {
      ran = true;
    });

    const res = makeRes();
    await gated(makeReq(undefined, "127.0.0.1") as never, res as never, null);

    expect(ran).toBe(true);
    expect(res.statusCode).toBe(200);
  });

  it("serves an IPv6 loopback peer unguarded", async () => {
    let ran = false;
    const gated = withAuth({ disabled: true }, async () => {
      ran = true;
    });

    await gated(makeReq(undefined, "::1") as never, makeRes() as never, null);

    expect(ran).toBe(true);
  });

  it("serves a v4-mapped loopback peer unguarded", async () => {
    let ran = false;
    const gated = withAuth({ disabled: true }, async () => {
      ran = true;
    });

    await gated(makeReq(undefined, "::ffff:127.0.0.1") as never, makeRes() as never, null);

    expect(ran).toBe(true);
  });

  it("refuses a remote peer even though auth is disabled", async () => {
    let ran = false;
    const gated = withAuth({ disabled: true }, async () => {
      ran = true;
    });

    const res = makeRes();
    await gated(makeReq(undefined, "203.0.113.9") as never, res as never, null);

    expect(ran).toBe(false);
    expect(res.statusCode).toBe(401);
  });

  it("fails closed when the peer address is unreadable", async () => {
    let ran = false;
    const gated = withAuth({ disabled: true }, async () => {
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

describe("withAuth: shared service token", () => {
  const SHARED = "s".repeat(64);

  it("accepts the shared token and attributes the service uid", async () => {
    let seenUid;
    const gated = withAuth({ sharedToken: SHARED }, async (_q, _s, _b, uid) => {
      seenUid = uid;
    });

    const res = makeRes();
    await gated(makeReq(`Bearer ${SHARED}`) as never, res as never, null);

    expect(seenUid).toBe(SERVICE_UID);
    expect(res.statusCode).toBe(200);
  });

  it("rejects a wrong token of the same length", async () => {
    let ran = false;
    const gated = withAuth({ sharedToken: SHARED }, async () => {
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
    const gated = withAuth({ sharedToken: SHARED }, async () => {
      ran = true;
    });

    const res = makeRes();
    await gated(makeReq("Bearer short") as never, res as never, null);

    expect(ran).toBe(false);
    expect(res.statusCode).toBe(401);
  });

  it("never lets an empty configured token authenticate an empty bearer", async () => {
    let ran = false;
    const gated = withAuth({ sharedToken: "" }, async () => {
      ran = true;
    });

    const res = makeRes();
    await gated(makeReq("Bearer ") as never, res as never, null);

    expect(ran).toBe(false);
    expect(res.statusCode).toBe(401);
  });
});

describe("withAuth: OAuth access tokens", () => {
  const tokenA = `hco_${"a".repeat(64)}`;
  const tokenB = `hco_${"b".repeat(64)}`;
  const metadata = "https://hc.test/.well-known/oauth-protected-resource/mcp";
  const resolveOAuthToken = vi.fn(async (token: string) =>
    token === tokenA ? { tenantId: "A", userId: "user-A" } : token === tokenB ? { tenantId: "B", userId: "user-B" } : null);

  async function call(auth: string | undefined, opts: Partial<Parameters<typeof withAuth>[0]> = {}) {
    const seen: Array<{ tenant?: string; uid?: string }> = [];
    const gated = withAuth({ resolveOAuthToken, resourceMetadataUrl: metadata, ...opts },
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
  });

  it("rejects OAuth tokens when OAuth is not configured, and adds no header", async () => {
    const { res } = await call(`Bearer ${tokenA}`, { resolveOAuthToken: undefined, resourceMetadataUrl: undefined });
    expect(res.statusCode).toBe(401);
    expect(res.headers["www-authenticate"]).toBeUndefined();
    expect(res.body).toBe(unauthorizedBody);
  });
});
