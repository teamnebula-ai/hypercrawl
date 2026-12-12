import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OpenedBrowser } from "./guided-login.js";
import { buildCollectorReader, CollectorUnavailableError } from "./collector-client.js";
import { LinkedInVmProfiles } from "./linkedin-vm-profile.js";
import { buildVmProfileReader, looksSignedOut, withVmProfileFallback, type LinkedInPage } from "./linkedin-vm-read.js";

const url = "https://www.linkedin.com/in/fixture-member/";
const HTML = "<html><body><main>Fixture Member - Engineer</main></body></html>";

const MAIN = "<main>Fixture Member - Engineer</main>";

function fakePage(o: { finalUrl?: string; title?: string; text?: string; html?: string; main?: string; profilePath?: string; goto?: () => Promise<unknown> } = {}) {
  let current = "about:blank";
  return {
    goto: vi.fn(async (target: string) => { current = o.finalUrl ?? target; return o.goto?.(); }),
    waitForLoadState: vi.fn(async () => {}),
    url: () => current,
    title: async () => o.title ?? "Fixture Member | LinkedIn",
    content: async () => o.html ?? HTML,
    // The reader snapshots the page's <main> (or body) in one evaluate call.
    evaluate: async () => ({ html: o.main ?? MAIN, text: o.text ?? "Fixture Member - Engineer", profilePath: o.profilePath ?? null }),
  };
}

function fakeProfiles(page = fakePage()) {
  const close = vi.fn(async () => {});
  const open = vi.fn(async (_tenantId: string, _opts: unknown) => ({
    browser: { page, cookies: async () => [], close: vi.fn() } as unknown as OpenedBrowser, proxyUrl: "http://u:p@sticky:1", close,
  }));
  return { open, close, page };
}

describe("LinkedIn read through the server profile", () => {
  it("reads an allowed page in the caller's tenant profile and returns the Collector shape with source vm-profile", async () => {
    const p = fakeProfiles();
    const page = await buildVmProfileReader(p, () => "A")("https://linkedin.com/in/fixture-member");
    expect(page).toEqual({ url, title: "Fixture Member | LinkedIn", html: MAIN, text: "Fixture Member - Engineer", authenticated: true, source: "vm-profile" });
    expect(p.open).toHaveBeenCalledWith("A", { mode: "read", headless: false, wait: true });
    expect(p.page.goto).toHaveBeenCalledWith(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    expect(p.close).toHaveBeenCalledTimes(1);
  });

  it("returns only the page's main content, so a feed with megabytes of scripts still reads", async () => {
    const huge = `<html><head>${"<script>x</script>".repeat(250_000)}</head><body>${MAIN}</body></html>`;
    const p = fakeProfiles(fakePage({ html: huge }));
    const page = await buildVmProfileReader(p, () => "A")(url);
    expect(page.html).toBe(MAIN);
    expect(page).not.toHaveProperty("truncated");
  });

  it("trims a main area over the limit and marks the page truncated instead of failing", async () => {
    const big = `<main>${"<p>post</p>".repeat(300_000)}</main>`;
    const p = fakeProfiles(fakePage({ main: big, text: "post ".repeat(400_000) }));
    const page = await buildVmProfileReader(p, () => "A")(url);
    expect(page.truncated).toBe(true);
    expect(page.html.length).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(page.text.length).toBeLessThanOrEqual(1024 * 1024);
    expect(p.close).toHaveBeenCalledTimes(1);
  });

  it("opens the residential profile for a job view, and a tracking param on landing is still that job", async () => {
    const job = "https://www.linkedin.com/jobs/view/4500535107/";
    const p = fakeProfiles(fakePage({ finalUrl: `${job}?trk=public_jobs` }));
    const page = await buildVmProfileReader(p, () => "A")("https://linkedin.com/jobs/view/4500535107");
    expect(page.url).toBe(job);
    expect(page.source).toBe("vm-profile");
    expect(p.page.goto).toHaveBeenCalledWith(job, { waitUntil: "domcontentloaded", timeout: 30_000 });
    expect(p.open).toHaveBeenCalledWith("A", { mode: "read", headless: false, wait: true });
  });

  it.each(["https://www.linkedin.com/logout", "https://www.linkedin.com/feed/?x=1", "https://attacker.test/in/a/", "https://www.linkedin.com/messaging/", "https://www.linkedin.com/jobs/", "https://www.linkedin.com/jobs/view/not-an-id/", "https://www.linkedin.com/jobs/collections/recommended/admin/"])(
    "rejects %s before opening the profile", async (input) => {
      const p = fakeProfiles();
      await expect(buildVmProfileReader(p, () => "A")(input)).rejects.toThrow();
      expect(p.open).not.toHaveBeenCalled();
    });

  it.each([
    { finalUrl: "https://www.linkedin.com/authwall?trk=fixture" },
    { finalUrl: "https://www.linkedin.com/checkpoint/challenge/fixture" },
    { finalUrl: "https://www.linkedin.com/login?session_redirect=fixture" },
    { finalUrl: "https://www.linkedin.com/uas/login" },
    { title: "LinkedIn Login, Sign in | LinkedIn" },
    { title: "Security Verification | LinkedIn" },
  ])("fails loudly, asking for a fresh Save LinkedIn login, on a signed-out page %o", async (o) => {
    const p = fakeProfiles(fakePage(o));
    await expect(buildVmProfileReader(p, () => "A")(url)).rejects.toThrow(/^LinkedIn signed this session out\. Open linkedin\.com in Chrome \(sign in if needed\) and press Save LinkedIn login again\./);
    expect(p.close).toHaveBeenCalledTimes(1);
  });

  it("follows a Sales Navigator member-ID profile link to the member's named profile and returns that URL", async () => {
    const memberId = "https://www.linkedin.com/in/ACwAAAD9-8oBSxlG0GS6ar6qmcZoDF4TyJ7Za5k/";
    const p = fakeProfiles(fakePage({ finalUrl: "https://www.linkedin.com/in/fixture-member/?isSelfProfile=false" }));
    const page = await buildVmProfileReader(p, () => "A")(memberId);
    expect(page.url).toBe(url);
    expect(page.source).toBe("vm-profile");
  });

  it("finds the named profile from the page when LinkedIn serves a member-ID profile without redirecting", async () => {
    const memberId = "https://www.linkedin.com/in/ACwAAAD9-8oBSxlG0GS6ar6qmcZoDF4TyJ7Za5k/";
    const p = fakeProfiles(fakePage({ profilePath: "/in/fixture-member/overlay/contact-info/" }));
    const page = await buildVmProfileReader(p, () => "A")(memberId);
    expect(page.url).toBe(url);
  });

  it("fails loudly when a member-ID profile page names no profile", async () => {
    const memberId = "https://www.linkedin.com/in/ACwAAAD9-8oBSxlG0GS6ar6qmcZoDF4TyJ7Za5k/";
    await expect(buildVmProfileReader(fakeProfiles(fakePage({})), () => "A")(memberId)).rejects.toThrow(/named profile/);
  });

  it("still refuses a member-ID read that lands anywhere but a profile, and a named profile that redirects", async () => {
    const memberId = "https://www.linkedin.com/in/ACwAAAD9-8oBSxlG0GS6ar6qmcZoDF4TyJ7Za5k/";
    await expect(buildVmProfileReader(fakeProfiles(fakePage({ finalUrl: "https://www.linkedin.com/feed/" })), () => "A")(memberId))
      .rejects.toThrow(/redirected/);
    await expect(buildVmProfileReader(fakeProfiles(fakePage({ finalUrl: "https://www.linkedin.com/in/someone-else/" })), () => "A")(url))
      .rejects.toThrow(/redirected/);
  });

  it("refuses a redirect to some other page, and an empty page", async () => {
    const moved = fakeProfiles(fakePage({ finalUrl: "https://www.linkedin.com/in/someone-else/" }));
    await expect(buildVmProfileReader(moved, () => "A")(url)).rejects.toThrow(/redirected/);
    const empty = fakeProfiles(fakePage({ text: "  " }));
    await expect(buildVmProfileReader(empty, () => "A")(url)).rejects.toThrow(/empty page/);
    expect(empty.close).toHaveBeenCalled();
  });

  it("bounds a navigation that never settles and still closes the profile", async () => {
    const p = fakeProfiles(fakePage({ goto: () => new Promise(() => {}) }));
    await expect(buildVmProfileReader(p, () => "A", { totalMs: 20 })(url)).rejects.toThrow(/timed out/);
    expect(p.close).toHaveBeenCalledTimes(1);
  });

  it("recognizes signed-out pages without flagging content pages", () => {
    expect(looksSignedOut("https://www.linkedin.com/authwall", "")).toBe(true);
    expect(looksSignedOut("not a url", "")).toBe(true);
    expect(looksSignedOut(url, "Fixture Member | LinkedIn")).toBe(false);
    expect(looksSignedOut("https://www.linkedin.com/feed/", "Feed | LinkedIn")).toBe(false);
  });
});

describe("LinkedIn server profile reads with the real profile store", () => {
  const roots: string[] = [];
  afterEach(async () => { await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true }))); });

  async function store() {
    const root = await mkdtemp(join(tmpdir(), "hc-li-read-"));
    roots.push(root);
    let active = 0;
    let maxActive = 0;
    const dirs: string[] = [];
    const launch = vi.fn(async (input: { userDataDir: string }) => {
      active++; maxActive = Math.max(maxActive, active); dirs.push(input.userDataDir);
      const page = fakePage({ goto: () => new Promise((r) => setTimeout(r, 5)) });
      return { page, cookies: async () => [], close: async () => { active--; } } as unknown as OpenedBrowser;
    });
    const profiles = new LinkedInVmProfiles({ root, resolveExit: () => "http://u:p@sticky:1", launch });
    return { profiles, launch, dirs, max: () => maxActive };
  }

  it("routes a job view through the pinned residential exit without changing its geo", async () => {
    const proxy = "http://user:pw_country-us_state-california_session-abc12345_lifetime-7d@geo.metered-proxy.test:12321";
    const root = await mkdtemp(join(tmpdir(), "hc-li-job-"));
    roots.push(root);
    const launch = vi.fn(async (input: { proxyUrl: string }) => {
      const page = fakePage({ finalUrl: "https://www.linkedin.com/jobs/view/4500535107/?trk=public_jobs" });
      return { page, cookies: async () => [], close: async () => {} } as unknown as OpenedBrowser;
    });
    const profiles = new LinkedInVmProfiles({ root, resolveExit: () => proxy, launch });
    await (await profiles.open("A", { mode: "login", headless: false, wait: false })).close();
    const job = "https://www.linkedin.com/jobs/view/4500535107/";
    const page = await buildVmProfileReader(profiles, () => "A")(job);
    expect(page).toMatchObject({ url: job, source: "vm-profile" });
    const exits = launch.mock.calls.map(call => call[0].proxyUrl);
    expect(exits.length).toBeGreaterThan(0);
    expect(exits.every(exit => exit === proxy)).toBe(true);
    expect(exits.at(-1)).toContain("state-california");
  });

  it("tenant B cannot read through tenant A's signed-in profile", async () => {
    const s = await store();
    await (await s.profiles.open("A", { mode: "login", headless: false, wait: false })).close();
    await expect(buildVmProfileReader(s.profiles, () => "B")(url)).rejects.toThrow(/no LinkedIn sign-in for this tenant/);
    const page = await buildVmProfileReader(s.profiles, () => "A")(url);
    expect(page.source).toBe("vm-profile");
    expect(s.dirs.every((d) => d === s.profiles.dirFor("A"))).toBe(true);
  });

  it("serializes concurrent reads of one tenant's profile", async () => {
    const s = await store();
    await (await s.profiles.open("A", { mode: "login", headless: false, wait: false })).close();
    const read = buildVmProfileReader(s.profiles, () => "A");
    const pages = await Promise.all([read(url), read(url), read("https://www.linkedin.com/feed/")]);
    expect(pages.map((p) => p.source)).toEqual(["vm-profile", "vm-profile", "vm-profile"]);
    expect(s.launch).toHaveBeenCalledTimes(4);
    expect(s.max()).toBe(1);
  });
});

describe("Collector first, server profile second", () => {
  const vmPage: LinkedInPage = { url, title: "t", html: HTML, text: "x", authenticated: true, source: "vm-profile" };
  const chromePage: LinkedInPage = { ...vmPage, source: "chrome-profile" };

  it("uses the Collector when it answers and never opens the profile", async () => {
    const vm = vi.fn(async () => vmPage);
    expect(await withVmProfileFallback(async () => chromePage, vm)(url)).toBe(chromePage);
    expect(vm).not.toHaveBeenCalled();
  });

  it("falls back only when the Collector is not configured or unreachable", async () => {
    const vm = vi.fn(async () => vmPage);
    const unconfigured = buildCollectorReader({}, () => "A", vi.fn());
    expect(await withVmProfileFallback(unconfigured, vm)(url)).toBe(vmPage);
    const env = { HYPERCRAWL_COLLECTOR_URL: "http://127.0.0.1:9868", HYPERCRAWL_COLLECTOR_TOKEN: "fixture", HYPERCRAWL_COLLECTOR_TENANT: "A" };
    const down = buildCollectorReader(env, () => "A", async () => { throw new TypeError("fetch failed"); });
    expect(await withVmProfileFallback(down, vm)(url)).toBe(vmPage);
    const tunnelDown = buildCollectorReader(env, () => "A", async () => new Response("", { status: 502 }));
    expect(await withVmProfileFallback(tunnelDown, vm)(url)).toBe(vmPage);
    const otherTenant = buildCollectorReader(env, () => "B", vi.fn());
    expect(await withVmProfileFallback(otherTenant, vm)(url)).toBe(vmPage);
    expect(vm).toHaveBeenCalledTimes(4);
  });

  it("keeps a Collector that answered badly a failure, and the Collector error when there is no server profile", async () => {
    const vm = vi.fn(async () => vmPage);
    const env = { HYPERCRAWL_COLLECTOR_URL: "http://127.0.0.1:9868", HYPERCRAWL_COLLECTOR_TOKEN: "fixture", HYPERCRAWL_COLLECTOR_TENANT: "A" };
    const forbidden = buildCollectorReader(env, () => "A", async () => new Response("", { status: 403 }));
    await expect(withVmProfileFallback(forbidden, vm)(url)).rejects.toThrow(/403/);
    expect(vm).not.toHaveBeenCalled();
    await expect(withVmProfileFallback(buildCollectorReader({}, () => "A"), undefined)(url)).rejects.toBeInstanceOf(CollectorUnavailableError);
  });
});
