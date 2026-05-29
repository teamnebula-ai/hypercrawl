import { describe, it, expect, vi } from "vitest";
import { withFirebaseAuth, type TokenVerifier } from "./auth-gate.js";

interface FakeReq {
  headers: Record<string, string | undefined>;
}

interface FakeRes {
  statusCode: number;
  headersSent: boolean;
  headers: Record<string, string>;
  body: string | undefined;
  setHeader(name: string, value: string): void;
  end(chunk?: string): void;
}

function makeReq(authorization?: string): FakeReq {
  return { headers: authorization === undefined ? {} : { authorization } };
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
    const gated = withFirebaseAuth({ verify }, handler);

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
    const gated = withFirebaseAuth({ verify }, handler);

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
    const gated = withFirebaseAuth({ verify }, handler);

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
    const gated = withFirebaseAuth({ verify }, handler);

    const req = makeReq("Bearer goodtoken");
    const res = makeRes();
    const body = { jsonrpc: "2.0", method: "ping" };
    await gated(req as any, res as any, body);

    expect(verify).toHaveBeenCalledWith("goodtoken");
    expect(handler).toHaveBeenCalledOnce();
    expect(res.statusCode).toBe(200);
  });
});
