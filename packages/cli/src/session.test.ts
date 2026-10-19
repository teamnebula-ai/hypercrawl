import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomBytes } from "node:crypto";
import type { Cookie } from "@hypercrawl/bridge";
import {
  startRegistryTestDb,
  stopRegistryTestDb,
  hasContainerRuntime,
  type RegistryTestEnv,
} from "@hypercrawl/registry/test-helpers";
import { getSession } from "@hypercrawl/registry";
import { cookiesToStorageState, authSave, authList, storeSessionCookies, authDelete, markSessionProfile } from "./session.js";

// authSave/authList hit Postgres (testcontainers); skip where no container
// runtime is reachable. cookiesToStorageState is pure and still runs.
const RUN = hasContainerRuntime();
let env: RegistryTestEnv;

if (RUN) {
  beforeAll(async () => {
    env = await startRegistryTestDb(["sess-save", "sess-list", "sess-empty", "sess-push", "sess-push-other", "sess-del", "sess-two"]);
    process.env.SESSION_ENC_KEY = randomBytes(32).toString("hex");
  }, 180_000);

  afterAll(async () => {
    await stopRegistryTestDb(env);
    delete process.env.SESSION_ENC_KEY;
  });
}

describe("cookiesToStorageState", () => {
  it("maps a fully-specified cookie", () => {
    const cookies: Cookie[] = [
      {
        name: "sid",
        value: "abc",
        domain: ".example.com",
        path: "/",
        expires: 1700000000,
        httpOnly: true,
        secure: true,
        sameSite: "Strict",
      },
    ];
    const state = cookiesToStorageState(cookies);
    expect(state.origins).toEqual([]);
    expect(state.cookies).toHaveLength(1);
    expect(state.cookies[0]!).toEqual({
      name: "sid",
      value: "abc",
      domain: ".example.com",
      path: "/",
      expires: 1700000000,
      httpOnly: true,
      secure: true,
      sameSite: "Strict",
    });
  });

  it("defaults missing expires to -1 (session cookie)", () => {
    const state = cookiesToStorageState([
      { name: "n", value: "v", domain: "x.com", path: "/" },
    ]);
    expect((state.cookies[0] as { expires: number }).expires).toBe(-1);
  });

  it("maps sameSite 'unspecified' to 'Lax'", () => {
    const state = cookiesToStorageState([
      { name: "n", value: "v", domain: "x.com", path: "/", sameSite: "unspecified" },
    ]);
    expect((state.cookies[0] as { sameSite: string }).sameSite).toBe("Lax");
  });

  it("maps undefined sameSite to 'Lax'", () => {
    const state = cookiesToStorageState([
      { name: "n", value: "v", domain: "x.com", path: "/" },
    ]);
    expect((state.cookies[0] as { sameSite: string }).sameSite).toBe("Lax");
  });

  it("preserves Lax/Strict/None", () => {
    const state = cookiesToStorageState([
      { name: "a", value: "1", domain: "x.com", path: "/", sameSite: "Lax" },
      { name: "b", value: "2", domain: "x.com", path: "/", sameSite: "None" },
    ]);
    expect((state.cookies[0] as { sameSite: string }).sameSite).toBe("Lax");
    expect((state.cookies[1] as { sameSite: string }).sameSite).toBe("None");
  });

  it("coerces httpOnly/secure to booleans", () => {
    const state = cookiesToStorageState([
      { name: "n", value: "v", domain: "x.com", path: "/" },
    ]);
    const c = state.cookies[0] as { httpOnly: boolean; secure: boolean };
    expect(c.httpOnly).toBe(false);
    expect(c.secure).toBe(false);
    expect(typeof c.httpOnly).toBe("boolean");
    expect(typeof c.secure).toBe("boolean");
  });
});

describe.skipIf(!RUN)("authSave", () => {
  it("captures cookies via injected pullCookies and persists them encrypted per-tenant", async () => {
    const tenant = "sess-save";
    const pullCookies = async (domain: string): Promise<Cookie[]> => {
      expect(domain).toBe("example.com");
      return [
        { name: "session", value: "tok", domain: ".example.com", path: "/", httpOnly: true, secure: true },
        { name: "JSESSIONID", value: "j", domain: ".example.com", path: "/" },
      ];
    };
    const result = await authSave({ HYPERCRAWL_TENANT_ID: tenant }, "example.com", { pullCookies });
    expect(result.domain).toBe("example.com");
    expect(result.cookieCount).toBe(2);

    // Read it back through the encrypted store — round-trips the cookies.
    const got = await getSession(tenant, "example.com");
    expect(got).not.toBeNull();
    expect(got!.cookies).toHaveLength(2);
    expect((got!.cookies[0] as { expires: number }).expires).toBe(-1);
    expect((got!.cookies[0] as { sameSite: string }).sameSite).toBe("Lax");
  });
});

describe.skipIf(!RUN)("authList", () => {
  it("returns an empty array for a tenant with no sessions", async () => {
    const out = await authList({ HYPERCRAWL_TENANT_ID: "sess-empty" });
    expect(out).toEqual([]);
  });

  it("lists saved sessions with cookieCount and savedAt", async () => {
    const tenant = "sess-list";
    await authSave({ HYPERCRAWL_TENANT_ID: tenant }, "x.com", {
      pullCookies: async () => [
        { name: "auth_token", value: "1", domain: "x.com", path: "/" },
        { name: "twid", value: "u%3D42", domain: "x.com", path: "/" },
      ],
    });
    const out = await authList({ HYPERCRAWL_TENANT_ID: tenant });
    expect(out).toHaveLength(1);
    expect(out[0]!.domain).toBe("x.com");
    expect(out[0]!.account).toBe("42");
    expect(out[0]!.cookieCount).toBe(2);
    expect(typeof out[0]!.savedAt).toBe("string");
    expect(Number.isNaN(Date.parse(out[0]!.savedAt))).toBe(false);
  });

  it("lists two people's x.com logins side by side, and a signed-out save changes neither", async () => {
    const env = { HYPERCRAWL_TENANT_ID: "sess-two" };
    const login = (id: string) => [
      { name: "auth_token", value: `tok-${id}`, domain: ".x.com", path: "/" },
      { name: "twid", value: `u%3D${id}`, domain: ".x.com", path: "/" },
    ];
    await storeSessionCookies(env, "x.com", login("1"));
    await storeSessionCookies(env, "x.com", login("2"));
    await expect(
      storeSessionCookies(env, "x.com", [{ name: "guest_id", value: "g", domain: ".x.com", path: "/" }]),
    ).rejects.toThrow(/signed out.*unchanged/);
    const out = await authList(env);
    expect(out.map((e) => [e.account, e.cookieCount]).sort()).toEqual([["1", 2], ["2", 2]]);
  });

  it("reports which logins also live in a server browser profile", async () => {
    const env = { HYPERCRAWL_TENANT_ID: "sess-list" };
    await storeSessionCookies(env, "x.com", [
      { name: "auth_token", value: "p", domain: ".x.com", path: "/" },
      { name: "twid", value: "u%3D77", domain: ".x.com", path: "/" },
    ]);
    expect(await markSessionProfile(env, "x.com", "77")).toBe(1);
    const out = await authList(env);
    expect(typeof out.find((e) => e.account === "77")!.profileSeededAt).toBe("string");
    expect(out.find((e) => e.account === "42")!.profileSeededAt).toBeUndefined();
  });
});

describe.skipIf(!RUN)("storeSessionCookies (the extension push path)", () => {
  it("stores pushed cookies for the tenant, leaving oversized ones out", async () => {
    const tenant = "sess-push";
    const result = await storeSessionCookies({ HYPERCRAWL_TENANT_ID: tenant }, "example.com", [
      { name: "session", value: "tok", domain: ".example.com", path: "/", httpOnly: true, secure: true, sameSite: "None" },
      { name: "cf_blob", value: "x".repeat(5000), domain: ".example.com", path: "/" },
    ]);
    expect(result).toEqual({ domain: "example.com", account: "", cookieCount: 1, droppedOversized: ["cf_blob"] });
    const got = await getSession(tenant, "www.example.com");
    expect((got!.cookies as Array<{ name: string; sameSite: string }>).map((c) => [c.name, c.sameSite])).toEqual([
      ["session", "None"],
    ]);
    // Another tenant's crawls never see it.
    expect(await getSession("sess-push-other", "example.com")).toBeNull();
  });

  it("authDelete removes the tenant's session and reports 0 the second time", async () => {
    const env = { HYPERCRAWL_TENANT_ID: "sess-del" };
    await storeSessionCookies(env, "x.com", [{ name: "auth_token", value: "t", domain: ".x.com", path: "/" }]);
    expect(await authDelete(env, "x.com")).toBe(1);
    expect(await authDelete(env, "x.com")).toBe(0);
    expect(await getSession("sess-del", "x.com")).toBeNull();
  });
});
