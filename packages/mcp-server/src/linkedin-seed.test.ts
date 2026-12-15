import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Cookie } from "@hypercrawl/bridge";
import type { OpenedBrowser } from "./guided-login.js";
import { LinkedInVmProfiles } from "./linkedin-vm-profile.js";
import { buildLinkedInSessionSeeder, MAX_LINKEDIN_SEED_COOKIES, parseLinkedInSeed } from "./linkedin-seed.js";
import { buildVmProfileReader } from "./linkedin-vm-read.js";
import { handleRest, type RestFacadeDeps } from "./rest-facade.js";
import { currentTenant } from "./tenant-context.js";

const LI_AT: Cookie = { name: "li_at", value: "fixture-session", domain: ".linkedin.com", path: "/", secure: true, httpOnly: true, sameSite: "None" };
const JSESSION: Cookie = { name: "JSESSIONID", value: "\"ajax:1\"", domain: ".www.linkedin.com", path: "/", secure: true, sameSite: "None" };
const PROFILE = "https://www.linkedin.com/in/fixture-member/";
const CHROME_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true }))); });

/**
 * A fake persistent browser per profile directory. Cookies added to it stay
 * with the directory across launches, like a real profile on disk; the feed is
 * signed in exactly when the jar holds li_at and `feedOk` says LinkedIn accepts it.
 */
async function harness(opts: { feedOk?: boolean; exits?: Record<string, string> } = {}) {
  const root = await mkdtemp(join(tmpdir(), "hc-li-seed-"));
  roots.push(root);
  const jars = new Map<string, Cookie[]>();
  const exits = opts.exits ?? { A: "http://u:p@exit-a:1", B: "http://u:p@exit-b:1", C: "http://u:p@exit-c:1" };
  const launches: Array<{ userDataDir: string; proxyUrl: string; headless: boolean; userAgent?: string }> = [];
  const launch = vi.fn(async (input: { userDataDir: string; proxyUrl: string; headless: boolean; userAgent?: string }) => {
    launches.push(input);
    const jar = jars.get(input.userDataDir) ?? [];
    jars.set(input.userDataDir, jar);
    let at = "about:blank";
    const signedIn = () => (opts.feedOk ?? true) && jar.some((c) => c.name === "li_at");
    const page = {
      goto: vi.fn(async (url: string) => { at = signedIn() ? url : "https://www.linkedin.com/login?session_redirect=x"; }),
      url: () => at,
      title: async () => (signedIn() ? "Feed | LinkedIn" : "LinkedIn Login, Sign in | LinkedIn"),
      content: async () => "<html><body>fixture</body></html>",
      evaluate: async () => ({ html: "<main>fixture</main>", text: "fixture text" }),
      screenshot: vi.fn(), mouse: { click: vi.fn() }, keyboard: { type: vi.fn(), press: vi.fn() },
    };
    const browser: OpenedBrowser = {
      page: page as unknown as OpenedBrowser["page"],
      cookies: async () => [...jar],
      close: vi.fn(async () => {}),
      addCookies: vi.fn(async (cs: Cookie[]) => {
        for (const c of cs) {
          const i = jar.findIndex((j) => j.name === c.name && j.domain === c.domain && j.path === c.path);
          if (i >= 0) jar.splice(i, 1);
          jar.push(c);
        }
      }),
      removeCookies: vi.fn(async (cs: Array<Pick<Cookie, "name" | "domain" | "path">>) => {
        for (const c of cs) {
          const i = jar.findIndex((j) => j.name === c.name && j.domain === c.domain && j.path === c.path);
          if (i >= 0) jar.splice(i, 1);
        }
      }),
    };
    return browser;
  });
  const resolveExit = (tenantId: string) => {
    const exit = exits[tenantId];
    if (!exit) throw new Error("no residential proxy is configured; refusing to open LinkedIn from the server's own IP");
    return exit;
  };
  const profiles = new LinkedInVmProfiles({ root, resolveExit, launch });
  const seeder = buildLinkedInSessionSeeder(profiles, () => currentTenant() ?? "local");
  const deps = {
    resolveTenant: async (key: string) => (key === "hc_A" ? { tenantId: "A" } : key === "hc_B" ? { tenantId: "B" } : key === "hc_C" ? { tenantId: "C" } : null),
    linkedInSession: seeder,
    crawl: vi.fn(), search: vi.fn(), acquire: vi.fn(), openApiSpec: {},
  } as unknown as RestFacadeDeps;
  const post = (key: string, body: unknown) => handleRest({ method: "POST", path: "/v1/sessions", headers: { authorization: `Bearer ${key}` }, body }, deps);
  return { root, profiles, jars, launches, launch, post, deps };
}

describe("parseLinkedInSeed", () => {
  it("accepts linkedin.com cookies that include li_at", () => {
    const r = parseLinkedInSeed({ domain: "linkedin.com", cookies: [LI_AT, JSESSION] });
    expect(r).toEqual({ ok: true, cookies: [LI_AT, JSESSION] });
  });

  it("rejects cookies for any other site, even mixed in with LinkedIn's", () => {
    const r = parseLinkedInSeed({ domain: "linkedin.com", cookies: [LI_AT, { ...JSESSION, domain: ".evillinkedin.com" }] });
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/not LinkedIn cookies: JSESSIONID \(\.evillinkedin\.com\)/) });
    expect(parseLinkedInSeed({ domain: "example.com", cookies: [LI_AT] })).toMatchObject({ ok: false });
  });

  it("rejects a save without li_at, or with an empty one", () => {
    expect(parseLinkedInSeed({ domain: "linkedin.com", cookies: [JSESSION] })).toMatchObject({ ok: false, error: expect.stringMatching(/li_at/) });
    expect(parseLinkedInSeed({ domain: "linkedin.com", cookies: [{ ...LI_AT, value: "" }, JSESSION] })).toMatchObject({ ok: false, error: expect.stringMatching(/li_at/) });
  });

  it("caps the number and size of cookies", () => {
    const many = Array.from({ length: MAX_LINKEDIN_SEED_COOKIES + 1 }, (_, i) => ({ ...JSESSION, name: `c${i}` }));
    expect(parseLinkedInSeed({ domain: "linkedin.com", cookies: [LI_AT, ...many] })).toMatchObject({ ok: false, error: expect.stringMatching(/too many/) });
    expect(parseLinkedInSeed({ domain: "linkedin.com", cookies: [LI_AT, { ...JSESSION, value: "x".repeat(5000) }] }))
      .toMatchObject({ ok: false, error: expect.stringMatching(/over 4096/) });
  });
});

describe("POST /v1/sessions for LinkedIn seeds the tenant's server profile", () => {
  it("adds the cookies to the tenant's persistent profile behind its sticky exit, confirms the feed, and pins the exit", async () => {
    const h = await harness();
    const res = await h.post("hc_A", { domain: "linkedin.com", cookies: [LI_AT, JSESSION] });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ saved: { domain: "linkedin.com", cookieCount: 2, droppedOversized: [], storedIn: "server-linkedin-profile" } });
    expect(h.launches).toEqual([{ userDataDir: h.profiles.dirFor("A"), proxyUrl: "http://u:p@exit-a:1", headless: false, identity: expect.objectContaining({ id: "A:linkedin.com:vm-profile" }) }]);
    expect(h.jars.get(h.profiles.dirFor("A"))!.map((c) => c.name).sort()).toEqual(["JSESSIONID", "li_at"]);
    await stat(`${h.profiles.dirFor("A")}.exit.json`);
    // The read fallback now works for A.
    const page = await buildVmProfileReader(h.profiles, () => "A")(PROFILE);
    expect(page.source).toBe("vm-profile");
  });

  it("launches the seed and every later read with the Chrome user agent it was saved with, and keeps li_a", async () => {
    const h = await harness();
    const LI_A: Cookie = { name: "li_a", value: "sales-nav", domain: ".linkedin.com", path: "/", secure: true, sameSite: "None" };
    const res = await h.post("hc_A", { domain: "linkedin.com", cookies: [LI_AT, LI_A, JSESSION], userAgent: CHROME_UA });
    expect(res.status).toBe(200);
    await buildVmProfileReader(h.profiles, () => "A")(PROFILE);
    expect(h.launches.map((l) => l.userAgent)).toEqual([CHROME_UA, CHROME_UA]);
    expect(h.jars.get(h.profiles.dirFor("A"))!.find((c) => c.name === "li_a")!.value).toBe("sales-nav");
    expect((await h.post("hc_A", { domain: "linkedin.com", cookies: [LI_AT], userAgent: "x\n" })).status).toBe(400);
  });

  it("a refresh updates the cookies in place and keeps the rest of the profile", async () => {
    const h = await harness();
    const bcookie: Cookie = { name: "bcookie", value: "device", domain: ".linkedin.com", path: "/" };
    await h.post("hc_A", { domain: "linkedin.com", cookies: [LI_AT, bcookie], userAgent: CHROME_UA });
    const res = await h.post("hc_A", { domain: "linkedin.com", cookies: [{ ...LI_AT, value: "rotated" }], userAgent: CHROME_UA });
    expect(res.status).toBe(200);
    const jar = h.jars.get(h.profiles.dirFor("A"))!;
    expect(jar.map((c) => `${c.name}=${c.value}`).sort()).toEqual(["bcookie=device", "li_at=rotated"]);
  });

  it("tenant B can neither seed into nor read through tenant A's profile", async () => {
    const h = await harness();
    expect((await h.post("hc_A", { domain: "linkedin.com", cookies: [LI_AT] })).status).toBe(200);
    expect((await h.post("hc_B", { domain: "linkedin.com", cookies: [{ ...LI_AT, value: "b-session" }] })).status).toBe(200);
    // B's save landed in B's directory and left A's session alone.
    expect(h.launches.map((l) => l.userDataDir)).toEqual([h.profiles.dirFor("A"), h.profiles.dirFor("B")]);
    expect(h.jars.get(h.profiles.dirFor("A"))!.find((c) => c.name === "li_at")!.value).toBe("fixture-session");
    // C never seeded, so C cannot read through anyone's profile.
    await expect(buildVmProfileReader(h.profiles, () => "C")(PROFILE)).rejects.toThrow(/no LinkedIn sign-in for this tenant/);
  });

  it("refuses non-LinkedIn cookies and a missing li_at with 400, without opening a browser", async () => {
    const h = await harness();
    expect((await h.post("hc_A", { domain: "linkedin.com", cookies: [LI_AT, { ...JSESSION, domain: ".example.com" }] })).status).toBe(400);
    expect((await h.post("hc_A", { domain: "linkedin.com", cookies: [JSESSION] })).status).toBe(400);
    expect(h.launch).not.toHaveBeenCalled();
  });

  it("refuses with 503 when the tenant has no residential exit, and never launches from the server's own IP", async () => {
    const h = await harness({ exits: { A: "http://u:p@exit-a:1" } });
    const res = await h.post("hc_B", { domain: "linkedin.com", cookies: [LI_AT] });
    expect(res.status).toBe(503);
    expect((res.json as { error: string }).error).toMatch(/no residential proxy/);
    expect(h.launch).not.toHaveBeenCalled();
  });

  it("fails loudly on a login wall, removes the cookies it added and pins nothing", async () => {
    const h = await harness({ feedOk: false });
    const res = await h.post("hc_A", { domain: "linkedin.com", cookies: [LI_AT, JSESSION] });
    expect(res.status).toBe(422);
    expect((res.json as { error: string }).error).toMatch(/LinkedIn did not accept this login/);
    expect(h.jars.get(h.profiles.dirFor("A"))).toEqual([]);
    await expect(stat(`${h.profiles.dirFor("A")}.exit.json`)).rejects.toThrow();
    await expect(buildVmProfileReader(h.profiles, () => "A")(PROFILE)).rejects.toThrow(/no LinkedIn sign-in/);
  });

  it("answers 503 when the server has no LinkedIn profile directory, and never stores LinkedIn in the generic session store", async () => {
    const h = await harness();
    const save = vi.fn();
    const deps = { ...h.deps, linkedInSession: undefined, sessions: { save, list: vi.fn(), remove: vi.fn() } } as unknown as RestFacadeDeps;
    const res = await handleRest({ method: "POST", path: "/v1/sessions", headers: { authorization: "Bearer hc_A" }, body: { domain: "www.linkedin.com", cookies: [LI_AT] } }, deps);
    expect(res.status).toBe(503);
    expect(save).not.toHaveBeenCalled();
  });
});
