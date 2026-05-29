import { describe, it, expect, vi } from "vitest";
import { authToken, makeSignIn } from "./token.js";

describe("authToken", () => {
  it("resolves creds from injected loadSecret and returns the signed-in token", async () => {
    const loadSecret = vi.fn(async (id: string) =>
      ({
        HYPERCRAWL_FIREBASE_API_KEY: "api-key-123",
        HYPERCRAWL_AUTH_EMAIL: "svc@example.com",
        HYPERCRAWL_AUTH_PASSWORD: "p4ss",
      })[id] ?? (() => { throw new Error(`unexpected secret ${id}`); })(),
    );
    const signIn = vi.fn(async () => ({ idToken: "ID_TOKEN", expiresInSec: 3600 }));

    const out = await authToken({}, { loadSecret, signIn });

    expect(out).toEqual({ idToken: "ID_TOKEN", expiresInSec: 3600 });
    expect(signIn).toHaveBeenCalledWith("api-key-123", "svc@example.com", "p4ss");
    expect(loadSecret).toHaveBeenCalledTimes(3);
  });

  it("prefers env vars over Secret Manager (loadSecret untouched when env present)", async () => {
    const loadSecret = vi.fn(async () => { throw new Error("should not be called"); });
    const signIn = vi.fn(async () => ({ idToken: "T", expiresInSec: 3600 }));
    const env = {
      HYPERCRAWL_FIREBASE_API_KEY: "envkey",
      HYPERCRAWL_AUTH_EMAIL: "env@example.com",
      HYPERCRAWL_AUTH_PASSWORD: "envpw",
    };

    await authToken(env, { loadSecret, signIn });

    expect(loadSecret).not.toHaveBeenCalled();
    expect(signIn).toHaveBeenCalledWith("envkey", "env@example.com", "envpw");
  });
});

describe("makeSignIn", () => {
  it("posts to Identity Toolkit and returns idToken + expiry on success", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ idToken: "ID", refreshToken: "R", expiresIn: "3600" }),
    })) as unknown as typeof fetch;

    const signIn = makeSignIn(fetchImpl);
    const out = await signIn("KEY", "a@b.com", "pw");

    expect(out).toEqual({ idToken: "ID", expiresInSec: 3600 });
    const call = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const [url, init] = call;
    expect(String(url)).toContain("accounts:signInWithPassword?key=KEY");
    expect(JSON.parse((init as RequestInit).body as string)).toMatchObject({
      email: "a@b.com",
      password: "pw",
      returnSecureToken: true,
    });
  });

  it("throws a typed error carrying the Firebase reason on failure (never silently empty)", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 400,
      json: async () => ({ error: { message: "INVALID_PASSWORD" } }),
    })) as unknown as typeof fetch;

    const signIn = makeSignIn(fetchImpl);
    await expect(signIn("KEY", "a@b.com", "bad")).rejects.toThrow(/firebase_signin_failed.*INVALID_PASSWORD/);
  });

  it("does not log the password or token", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchImpl = vi.fn(async () => ({
      ok: true, status: 200, json: async () => ({ idToken: "SECRET_ID", expiresIn: "3600" }),
    })) as unknown as typeof fetch;
    await makeSignIn(fetchImpl)("KEY", "a@b.com", "pw-secret");
    const logged = [...spy.mock.calls, ...errSpy.mock.calls].flat().join(" ");
    expect(logged).not.toContain("pw-secret");
    expect(logged).not.toContain("SECRET_ID");
    spy.mockRestore();
    errSpy.mockRestore();
  });
});
