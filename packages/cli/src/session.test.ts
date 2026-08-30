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
import { cookiesToStorageState, authSave, authList } from "./session.js";

// authSave/authList hit Postgres (testcontainers); skip where no container
// runtime is reachable. cookiesToStorageState is pure and still runs.
const RUN = hasContainerRuntime();
let env: RegistryTestEnv;

if (RUN) {
  beforeAll(async () => {
    env = await startRegistryTestDb(["sess-save", "sess-list", "sess-empty"]);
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
      expect(domain).toBe("linkedin.com");
      return [
        { name: "li_at", value: "tok", domain: ".linkedin.com", path: "/", httpOnly: true, secure: true },
        { name: "JSESSIONID", value: "j", domain: ".linkedin.com", path: "/" },
      ];
    };
    const result = await authSave(
      { HYPERCRAWL_TENANT_ID: "wrong" },
      "linkedin.com",
      { pullCookies, tenantId: tenant },
    );
    expect(result.domain).toBe("linkedin.com");
    expect(result.cookieCount).toBe(2);

    // Read it back through the encrypted store — round-trips the cookies.
    const got = await getSession(tenant, "linkedin.com");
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
        { name: "a", value: "1", domain: "x.com", path: "/" },
        { name: "b", value: "2", domain: "x.com", path: "/" },
      ],
    });
    const out = await authList(
      { HYPERCRAWL_TENANT_ID: "wrong" },
      { tenantId: tenant },
    );
    expect(out).toHaveLength(1);
    expect(out[0]!.domain).toBe("x.com");
    expect(out[0]!.cookieCount).toBe(2);
    expect(typeof out[0]!.savedAt).toBe("string");
    expect(Number.isNaN(Date.parse(out[0]!.savedAt))).toBe(false);
  });
});
