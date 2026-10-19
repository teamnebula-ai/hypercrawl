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

describe("fetchWithLoginFallback with server browser profiles", () => {
  const page = (html: string, finalUrl = "https://x.com/garrytan") => ({ kind: "page" as const, html, finalUrl });

  it("prefers the login's persistent profile and injects no cookies", async () => {
    const fetch = vi.fn(async () => ({ html: "cookies", finalUrl: "https://x.com/garrytan" }));
    const profile = { fetch: vi.fn(async () => page("from-profile")) };
    const out = await fetchWithLoginFallback("https://x.com/garrytan", {
      candidates: async () => [login("1")], fetch, markFailed: vi.fn(async () => {}), profile, onError: () => {},
    });
    expect(out.html).toBe("from-profile");
    expect(profile.fetch).toHaveBeenCalledWith("https://x.com/garrytan", login("1"));
    expect(fetch).not.toHaveBeenCalled();
  });

  it("falls back to today's cookie injection only when the login has no profile", async () => {
    const fetch = vi.fn(async () => ({ html: "cookies", finalUrl: "https://x.com/garrytan" }));
    const out = await fetchWithLoginFallback("https://x.com/garrytan", {
      candidates: async () => [login("1")], fetch, markFailed: vi.fn(async () => {}),
      profile: { fetch: async () => ({ kind: "none" as const }) }, onError: () => {},
    });
    expect(out.html).toBe("cookies");
    expect(tokenOf((fetch.mock.calls[0] as unknown as [string, { cookies: unknown[] }])[1])).toBe("1");
  });

  it("moves past a signed-out profile to the next account, marking the failed row", async () => {
    const markFailed = vi.fn(async (_c: LoginCandidate) => {});
    const profile = {
      fetch: vi.fn(async (_u: string, c: LoginCandidate) =>
        c.account === "1" ? { kind: "failed" as const, message: "press Save on x.com again" } : page("second")),
    };
    const out = await fetchWithLoginFallback("https://x.com/garrytan", {
      candidates: async () => [login("1"), login("2")], fetch: vi.fn(), markFailed, profile, onError: () => {},
    });
    expect(out.html).toBe("second");
    expect(markFailed.mock.calls.map(([c]) => c.account)).toEqual(["1"]);
  });

  it("fails loudly with the re-save message when every login's profile is signed out", async () => {
    await expect(fetchWithLoginFallback("https://x.com/garrytan", {
      candidates: async () => [login("1")], fetch: vi.fn(), markFailed: vi.fn(async () => {}),
      profile: { fetch: async () => ({ kind: "failed" as const, message: "the saved x.com login stopped working on the server; press Save on x.com again" }) },
      onError: () => {},
    })).rejects.toThrow(/press Save on x\.com again/);
  });

  it("lets a busy profile's error through instead of crawling signed out", async () => {
    await expect(fetchWithLoginFallback("https://x.com/garrytan", {
      candidates: async () => [login("1")], fetch: vi.fn(), markFailed: vi.fn(async () => {}),
      profile: { fetch: async () => { throw new Error("this site's server browser profile is in use"); } },
      onError: () => {},
    })).rejects.toThrow(/in use/);
  });
});
