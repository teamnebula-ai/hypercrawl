import { describe, expect, it, vi } from "vitest";
import { fetchWithLoginFallback, type LoginCandidate } from "./session-fallback.js";

const login = (account: string): LoginCandidate => ({
  domain: "x.com",
  account,
  state: { cookies: [{ name: "auth_token", value: account }], origins: [] },
});
const tokenOf = (s: { cookies: unknown[] } | undefined) => (s?.cookies[0] as { value: string } | undefined)?.value;

describe("fetchWithLoginFallback", () => {
  it("uses the first login when it works and marks nothing", async () => {
    const markFailed = vi.fn(async () => {});
    const fetch = vi.fn(async (_u: string) => ({ html: "feed", finalUrl: "https://x.com/garrytan" }));
    const page = await fetchWithLoginFallback("https://x.com/garrytan", {
      candidates: async () => [login("1"), login("2")],
      fetch,
      markFailed,
      onError: () => {},
    });
    expect(page.html).toBe("feed");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(markFailed).not.toHaveBeenCalled();
  });

  it("moves to the next account on a login wall and marks only the one that failed", async () => {
    const markFailed = vi.fn(async (_c: LoginCandidate) => {});
    const used: Array<string | undefined> = [];
    const page = await fetchWithLoginFallback("https://x.com/garrytan", {
      candidates: async () => [login("1"), login("2")],
      fetch: async (_u, state) => {
        used.push(tokenOf(state));
        return tokenOf(state) === "1"
          ? { html: "login", finalUrl: "https://x.com/i/flow/login?redirect_after_login=%2Fgarrytan" }
          : { html: "feed", finalUrl: "https://x.com/garrytan" };
      },
      markFailed,
      onError: () => {},
    });
    expect(page.html).toBe("feed");
    expect(used).toEqual(["1", "2"]);
    expect(markFailed.mock.calls.map(([c]) => c.account)).toEqual(["1"]);
  });

  it("returns the last login page when every account is signed out", async () => {
    const markFailed = vi.fn(async () => {});
    const page = await fetchWithLoginFallback("https://www.instagram.com/garrytan/", {
      candidates: async () => [login("1"), login("2")],
      fetch: async () => ({ html: "login", finalUrl: "https://www.instagram.com/accounts/login/" }),
      markFailed,
      onError: () => {},
    });
    expect(page.html).toBe("login");
    expect(markFailed).toHaveBeenCalledTimes(2);
  });

  it("fetches once without a login when none is saved", async () => {
    const fetch = vi.fn(async () => ({ html: "public", finalUrl: "https://example.com/" }));
    await fetchWithLoginFallback("https://example.com/", {
      candidates: async () => [],
      fetch,
      markFailed: async () => {},
    });
    expect(fetch).toHaveBeenCalledWith("https://example.com/", undefined);
  });

  it("keeps going when marking a login failed errors", async () => {
    const page = await fetchWithLoginFallback("https://x.com/a", {
      candidates: async () => [login("1"), login("2")],
      fetch: async (_u, state) =>
        tokenOf(state) === "1" ? { html: "login", finalUrl: "https://x.com/login" } : { html: "ok", finalUrl: "https://x.com/a" },
      markFailed: async () => { throw new Error("db down"); },
      onError: () => {},
    });
    expect(page.html).toBe("ok");
  });
});
