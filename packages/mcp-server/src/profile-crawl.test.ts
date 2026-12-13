import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Cookie } from "@hypercrawl/bridge";
import type { OpenedBrowser } from "./guided-login.js";
import { SiteProfiles, type LaunchInput, type ProfileKey } from "./site-profiles.js";
import { buildProfileCrawler, type CrawlCandidate } from "./profile-crawl.js";

const UA = "Mozilla/5.0 (fixture) Chrome/141.0.0.0";
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true }))); });

const xLogin = (account: string, tenant = "A"): CrawlCandidate & { tenant: string } => ({
  tenant, domain: "x.com", account,
  state: { cookies: [{ name: "auth_token", value: `tok-${account}`, domain: ".x.com", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" }], origins: [] },
});

/** A fake persistent browser: the jar sticks to its directory; `signedIn(dir)` decides login walls. */
async function harness(opts: { signedIn?: (jar: Cookie[]) => boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "hc-profile-crawl-"));
  roots.push(root);
  const jars = new Map<string, Cookie[]>();
  const launches: LaunchInput[] = [];
  let release: (() => void) | undefined;
  const launch = vi.fn(async (input: LaunchInput): Promise<OpenedBrowser> => {
    launches.push(input);
    const jar = jars.get(input.userDataDir) ?? [];
    jars.set(input.userDataDir, jar);
    let at = "about:blank";
    const ok = () => (opts.signedIn ?? ((j) => j.length > 0))(jar);
    const page = {
      goto: vi.fn(async (url: string) => { at = ok() ? url : "https://x.com/i/flow/login"; }),
      url: () => at,
      content: async () => (ok() ? `<html>signed in via ${input.userDataDir}</html>` : "<html>login</html>"),
      evaluate: vi.fn(),
    };
    return {
      page: page as unknown as OpenedBrowser["page"], cookies: async () => [...jar],
      close: vi.fn(async () => { await new Promise<void>((r) => { release = r; if (!holdClose) r(); }); }),
      addCookies: async (cs) => { jar.push(...cs); },
      removeCookies: async (cs) => { for (const c of cs) { const i = jar.findIndex((j) => j.name === c.name); if (i >= 0) jar.splice(i, 1); } },
    };
  });
  let holdClose = false;
  let tenant = "A";
  const profiles = new SiteProfiles({ root, launch, resolveExit: (k) => `http://exit-${k.tenantId}:1` });
  const marked: Array<[string, string, string]> = [];
  const crawler = buildProfileCrawler(profiles, {
    tenantId: () => tenant,
    markProfile: async (domain, account) => { marked.push([tenant, domain, account]); },
    waitMs: 50, onError: () => {},
  });
  const key = (account: string, t = "A"): ProfileKey => ({ tenantId: t, domain: "x.com", account });
  const seedDirect = async (account: string, t = "A") => {
    await profiles.seed(key(account, t), { cookies: xLogin(account).state.cookies as Cookie[], userAgent: UA, verify: async () => undefined });
  };
  return {
    root, profiles, jars, launches, marked, crawler, key, seedDirect,
    as: (t: string) => { tenant = t; },
    hold: () => { holdClose = true; return () => { holdClose = false; release?.(); }; },
  };
}

describe("signed-in crawls reuse the (tenant, domain, account) profile", () => {
  it("opens the existing profile headless with its sticky exit and stored user agent", async () => {
    const h = await harness();
    await h.seedDirect("42");
    const out = await h.crawler.fetch("https://x.com/garrytan", xLogin("42"));
    expect(out).toMatchObject({ kind: "page", finalUrl: "https://x.com/garrytan" });
    expect(h.launches.at(-1)).toMatchObject({ userDataDir: h.profiles.dirFor(h.key("42")), proxyUrl: "http://exit-A:1", userAgent: UA, headless: true });
    expect(h.marked).toEqual([]);
  });

  it("converts a pool login with no profile into one, once, then crawls through it", async () => {
    const h = await harness();
    const first = await h.crawler.fetch("https://x.com/home", xLogin("7"));
    expect(first.kind).toBe("page");
    expect(h.jars.get(h.profiles.dirFor(h.key("7")))!.map((c) => c.value)).toEqual(["tok-7"]);
    expect(h.marked).toEqual([["A", "x.com", "7"]]);
    await h.crawler.fetch("https://x.com/home", xLogin("7"));
    expect(h.marked).toHaveLength(1);
  });

  it("does not keep a converted profile the site rejects, and falls back to cookies", async () => {
    const h = await harness({ signedIn: () => false });
    expect(await h.crawler.fetch("https://x.com/home", xLogin("7"))).toEqual({ kind: "none" });
    expect(h.jars.get(h.profiles.dirFor(h.key("7")))).toEqual([]);
    expect(await h.profiles.status(h.key("7"))).toBe("none");
    // Once per process: a second crawl does not try to seed again.
    const launches = h.launches.length;
    expect(await h.crawler.fetch("https://x.com/home", xLogin("7"))).toEqual({ kind: "none" });
    expect(h.launches.length).toBe(launches);
  });

  it("a login wall marks the profile failed and says to press Save again, until a fresh save", async () => {
    const h = await harness();
    await h.seedDirect("42");
    h.jars.get(h.profiles.dirFor(h.key("42")))!.splice(0);
    const out = await h.crawler.fetch("https://x.com/home", xLogin("42"));
    expect(out).toEqual({ kind: "failed", message: expect.stringMatching(/press Save on x\.com again/) });
    expect(await h.profiles.status(h.key("42"))).toBe("failed");
    await expect(h.profiles.open(h.key("42"), { mode: "read", headless: true, wait: false })).rejects.toThrow(/press Save on x\.com again/);
    expect(await h.crawler.fetch("https://x.com/home", xLogin("42"))).toMatchObject({ kind: "failed" });
    await h.seedDirect("42");
    expect(await h.profiles.status(h.key("42"))).toBe("ready");
  });

  it("queues a concurrent crawl on the same profile, then fails loudly after the bounded wait", async () => {
    const h = await harness();
    await h.seedDirect("42");
    const unhold = h.hold();
    const first = h.crawler.fetch("https://x.com/a", xLogin("42"));
    await vi.waitFor(() => expect(h.launches.length).toBe(2));
    await expect(h.crawler.fetch("https://x.com/b", xLogin("42"))).rejects.toThrow(/in use/);
    unhold();
    expect((await first).kind).toBe("page");
  });

  it("tenant B never opens tenant A's profile for the same site and account", async () => {
    const h = await harness();
    await h.seedDirect("42", "A");
    h.as("B");
    await h.crawler.fetch("https://x.com/home", xLogin("42", "B"));
    const dirs = h.launches.map((l) => l.userDataDir);
    expect(dirs.at(-1)).toBe(h.profiles.dirFor(h.key("42", "B")));
    expect(dirs.at(-1)).not.toBe(h.profiles.dirFor(h.key("42", "A")));
    expect(h.launches.at(-1)!.proxyUrl).toBe("http://exit-B:1");
    expect(h.marked).toEqual([["B", "x.com", "42"]]);
  });
});

describe("profile crawl readiness", () => {
  function fakeProfiles(content: string) {
    const goto = vi.fn(async () => {});
    const markFailed = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    const profiles = {
      status: vi.fn(async () => "ready" as const),
      open: vi.fn(async () => ({
        browser: { page: { goto, url: () => "https://x.com/nasa", content: async () => content } },
        close,
      })),
      seed: vi.fn(),
      markFailed,
      failedMessage: () => "login failed",
    } as unknown as Parameters<typeof buildProfileCrawler>[0];
    return { profiles, goto, markFailed };
  }

  it("waits for the full page load by default, not just DOMContentLoaded", async () => {
    const { profiles, goto } = fakeProfiles("<html>NASA posts</html>");
    const crawler = buildProfileCrawler(profiles, { tenantId: () => "A", markProfile: vi.fn() });
    await crawler.fetch("https://x.com/nasa", xLogin("866790666"));
    expect(goto).toHaveBeenCalledWith("https://x.com/nasa", expect.objectContaining({ waitUntil: "load" }));
  });

  it("returns X's error page as a failure and does not mark the profile as failed", async () => {
    const { profiles, markFailed } = fakeProfiles("<html>Something went wrong, but don't fret</html>");
    const onError = vi.fn();
    const crawler = buildProfileCrawler(profiles, { tenantId: () => "A", markProfile: vi.fn(), onError });
    const result = await crawler.fetch("https://x.com/nasa", xLogin("866790666"));
    expect(result.kind).toBe("failed");
    expect(onError).toHaveBeenCalledWith(expect.stringMatching(/error page/));
    expect(markFailed).not.toHaveBeenCalled();
  });
});
