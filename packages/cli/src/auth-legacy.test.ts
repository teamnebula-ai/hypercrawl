import { describe, expect, it } from "vitest";
import { authorizeLegacyRest } from "./auth-gate.js";

/** A request from `remoteAddress` carrying an optional bearer token. */
const req = (remoteAddress: string, token?: string) =>
  ({ headers: token ? { authorization: `Bearer ${token}` } : {}, socket: { remoteAddress }, method: "POST" }) as never;

const KEY = `hc_${"a".repeat(48)}`;
const resolveApiKey = async (key: string) => (key === KEY ? { tenantId: "t1", userId: "u1", permissions: [] } : null);

describe("legacy /crawl and /apply auth", () => {
  it("refuses an unauthenticated loopback peer when no token is configured (no loopback trust)", async () => {
    expect(await authorizeLegacyRest({ restToken: "" }, req("127.0.0.1"))).toBeNull();
    expect(await authorizeLegacyRest({ restToken: "" }, req("::1"))).toBeNull();
    expect(await authorizeLegacyRest({ restToken: "", sharedToken: "" }, req("::ffff:127.0.0.1", "anything"))).toBeNull();
  });

  it("accepts HYPERCRAWL_REST_TOKEN with a constant-time compare and refuses near misses", async () => {
    const opts = { restToken: "rest-secret" };
    expect(await authorizeLegacyRest(opts, req("203.0.113.9", "rest-secret"))).toEqual({ uid: "svc:rest-token", scopes: ["read", "run", "admin"] });
    expect(await authorizeLegacyRest(opts, req("127.0.0.1", "rest-secre"))).toBeNull();
    expect(await authorizeLegacyRest(opts, req("127.0.0.1", "rest-secret2"))).toBeNull();
    expect(await authorizeLegacyRest(opts, req("127.0.0.1"))).toBeNull();
  });

  it("accepts the same credentials as the MCP gate", async () => {
    const opts = { restToken: "", sharedToken: "mcp-shared", resolveApiKey };
    expect(await authorizeLegacyRest(opts, req("198.51.100.1", "mcp-shared"))).toMatchObject({ uid: "svc:shared-token" });
    expect(await authorizeLegacyRest(opts, req("198.51.100.1", KEY))).toEqual({ tenantId: "t1", uid: "u1", scopes: ["read", "run", "admin"] });
    expect(await authorizeLegacyRest(opts, req("198.51.100.1", `hc_${"b".repeat(48)}`))).toBeNull();
  });

  it("HYPERCRAWL_AUTH_DISABLED admits loopback peers only, as for /mcp", async () => {
    expect(await authorizeLegacyRest({ disabled: true }, req("127.0.0.1"))).toEqual({ scopes: ["read", "run", "admin"] });
    expect(await authorizeLegacyRest({ disabled: true }, req("192.0.2.10"))).toBeNull();
    expect(await authorizeLegacyRest({ disabled: true }, req(""))).toBeNull();
  });
});
