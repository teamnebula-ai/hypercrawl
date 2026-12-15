import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { DEFAULT_USER_AGENT } from "../browser.js";
import { createBrowserIdentity, defaultBrowserIdentity } from "../identity.js";
import type { Page } from "puppeteer";

/**
 * PuppeteerBackend.open() mapping tests — all via fakes, NO real browser.
 *
 * The backend imports `puppeteer-extra` (default), registers the stealth plugin at module
 * load via `.use(StealthPlugin())`, and for the stealth:false path lazily `import("puppeteer")`.
 * We mock all three so `open()` runs against a fake launcher → fake browser → fake page, and we
 * assert the three things Batch 1 is responsible for translating from the neutral spec into
 * Puppeteer's API:
 *   1. storageState.cookies  -> page.setCookie(...args) (normalized: sameSite casing, expires sentinel)
 *   2. storageState.origins  -> page.evaluateOnNewDocument(<per-origin localStorage init script>)
 *   3. proxyUrl              -> launch arg `--proxy-server=...` (+ page.authenticate for user:pass)
 * plus the realistic fingerprint (UA/viewport/Accept-Language) and stealth-on/off launcher choice.
 *
 * vi.hoisted() builds the shared fake state ABOVE the hoisted vi.mock factories so both the
 * factories and the test body read the same recording fakes.
 */

const h = vi.hoisted(() => {
  // A fake Puppeteer Page that records every call the backend makes against it.
  function makeFakePage() {
    return {
      authenticateCalls: [] as Array<{ username: string; password: string }>,
      userAgent: undefined as string | undefined,
      userAgentOptions: undefined as { userAgent?: string; userAgentMetadata?: { brands: Array<{ brand: string; version: string }>; platform: string }; platform?: string } | undefined,
      viewport: undefined as { width: number; height: number } | undefined,
      headers: undefined as Record<string, string> | undefined,
      initScripts: [] as string[],
      setCookieArgs: [] as unknown[],
      cdp: [] as Array<{ method: string; params?: Record<string, unknown> }>,
      createCDPSession: vi.fn(async function (this: ReturnType<typeof makeFakePage>) {
        const sends = this.cdp;
        return { send: async (method: string, params?: Record<string, unknown>) => void sends.push({ method, params }) };
      }),
      timezone: undefined as string | undefined,
      emulateTimezone: vi.fn(async function (this: ReturnType<typeof makeFakePage>, tz: string) {
        this.timezone = tz;
      }),

      authenticate: vi.fn(async function (this: ReturnType<typeof makeFakePage>, c: { username: string; password: string }) {
        this.authenticateCalls.push(c);
      }),
      setUserAgent: vi.fn(async function (
        this: ReturnType<typeof makeFakePage>,
        ua: string | { userAgent?: string; userAgentMetadata?: { brands: Array<{ brand: string; version: string }>; platform: string }; platform?: string },
      ) {
        this.userAgent = typeof ua === "string" ? ua : ua.userAgent;
        this.userAgentOptions = typeof ua === "string" ? undefined : ua;
      }),
      setViewport: vi.fn(async function (this: ReturnType<typeof makeFakePage>, v: { width: number; height: number }) {
        this.viewport = v;
      }),
      setExtraHTTPHeaders: vi.fn(async function (this: ReturnType<typeof makeFakePage>, hdrs: Record<string, string>) {
        this.headers = hdrs;
      }),
      evaluateOnNewDocument: vi.fn(async function (this: ReturnType<typeof makeFakePage>, s: string) {
        this.initScripts.push(s);
      }),
      setCookie: vi.fn(async function (this: ReturnType<typeof makeFakePage>, ...cookies: unknown[]) {
        this.setCookieArgs.push(...cookies);
      }),
    };
  }

  type FakePage = ReturnType<typeof makeFakePage>;

  // Shared, reset-per-test recording state.
  const state: {
    page: FakePage;
    launchCalls: Array<{ headless?: boolean; args?: string[] }>;
    closeCalls: number;
    lastLauncher: "extra" | "bare" | null;
  } = {
    page: makeFakePage(),
    launchCalls: [],
    closeCalls: [],
    lastLauncher: null,
  } as unknown as typeof state;
  state.launchCalls = [];
  state.closeCalls = 0;
  state.lastLauncher = null;

  function makeBrowser() {
    return {
      newPage: vi.fn(async () => state.page),
      close: vi.fn(async () => {
        state.closeCalls += 1;
      }),
    };
  }

  // The stealth (puppeteer-extra) launcher.
  const extraLauncher = {
    use: vi.fn(function () {
      return extraLauncher; // .use() returns the same plugin host (the backend captures it)
    }),
    launch: vi.fn(async (o: { headless?: boolean; args?: string[] }) => {
      state.lastLauncher = "extra";
      state.launchCalls.push(o);
      return makeBrowser();
    }),
    executablePath: vi.fn(() => "/fake/cache/chrome"),
  };

  // The bare puppeteer launcher (stealth:false path, lazily imported).
  const bareLauncher = {
    launch: vi.fn(async (o: { headless?: boolean; args?: string[] }) => {
      state.lastLauncher = "bare";
      state.launchCalls.push(o);
      return makeBrowser();
    }),
    executablePath: vi.fn(() => "/fake/cache/chrome"),
  };

  return { state, extraLauncher, bareLauncher, makeFakePage };
});

// puppeteer-extra default export is the plugin host; .use() returns it (captured at module load).
vi.mock("puppeteer-extra", () => ({ default: h.extraLauncher }));
// The stealth plugin is registered via .use(StealthPlugin()); StealthPlugin() value is opaque here.
vi.mock("puppeteer-extra-plugin-stealth", () => ({ default: () => ({ name: "stealth" }) }));
// Bare puppeteer (stealth:false path + executablePath fallback in the real backend uses extra).
vi.mock("puppeteer", () => ({ default: h.bareLauncher }));

// Import the backend AFTER the mocks are declared (vi.mock is hoisted, so this is safe).
import { newPuppeteerTab, PuppeteerBackend, PUPPETEER_REPLACED_EVASIONS } from "./puppeteer.js";

beforeEach(() => {
  // Reset shared recording state + the page fake between tests.
  h.state.page = h.makeFakePage();
  h.state.launchCalls = [];
  h.state.closeCalls = 0;
  h.state.lastLauncher = null;
  vi.clearAllMocks();
});

afterEach(() => vi.unstubAllEnvs());

describe("PuppeteerBackend.open — realistic fingerprint", () => {
  it("applies the default UA, viewport, and Accept-Language header", async () => {
    const backend = new PuppeteerBackend();
    await backend.open({});

    const page = h.state.page;
    // Default realistic desktop-Chrome UA (shared with the Playwright path), not Headless.
    expect(page.userAgent).toBe(DEFAULT_USER_AGENT);
    expect(page.userAgent).not.toMatch(/Headless/i);
    // The UA travels with matching userAgentMetadata: same major in UA and brands.
    const major = /Chrome\/(\d+)\./.exec(page.userAgent!)![1];
    const brands = page.userAgentOptions!.userAgentMetadata!.brands;
    expect(brands.find((b) => b.brand === "Google Chrome")?.version).toBe(major);
    expect(brands.find((b) => b.brand === "Chromium")?.version).toBe(major);
    expect(page.userAgentOptions!.platform).toBeTruthy();
    // Default viewport is the default identity's (shared with the Playwright path).
    const d = defaultBrowserIdentity();
    expect(page.viewport).toEqual({ ...d.viewport, deviceScaleFactor: d.deviceScaleFactor });
    // Accept-Language defaults to en-US with the q-weighted fallback the Playwright path sends.
    expect(page.headers).toEqual({ "Accept-Language": "en-US,en;q=0.9" });
  });

  it("honors an overridden userAgent and locale-derived Accept-Language", async () => {
    const backend = new PuppeteerBackend();
    await backend.open({ userAgent: "Custom/9", locale: "fr-FR" });

    const page = h.state.page;
    expect(page.userAgent).toBe("Custom/9");
    // An explicit locale keeps the established "<locale>,en;q=0.9" header (other packages
    // depend on it) and navigator.languages follows the same list.
    expect(page.headers).toEqual({ "Accept-Language": "fr-FR,en;q=0.9" });
  });

  it("passes an explicit viewport through unchanged (vision-loop coordinates stay 1:1)", async () => {
    await new PuppeteerBackend().open({ viewport: { width: 900, height: 700 } });
    expect(h.state.page.viewport).toEqual({ width: 900, height: 700 });
  });

  it("presents the identity's screen natively (new headless reports 800x600 otherwise) and its languages without q-values", async () => {
    const identity = createBrowserIdentity({ id: "acct-3", os: "macOS", architecture: "arm", geo: { country: "de" } });
    await new PuppeteerBackend().open({ identity });
    const cdp = h.state.page.cdp;
    const metrics = cdp.filter((c) => c.method === "Emulation.setDeviceMetricsOverride").at(-1)?.params;
    expect(metrics).toMatchObject({
      width: identity.viewport.width,
      height: identity.viewport.height,
      deviceScaleFactor: 2,
      mobile: false,
      screenWidth: identity.screen.width,
      screenHeight: identity.screen.height,
    });
    const ua = cdp.find((c) => c.method === "Emulation.setUserAgentOverride")?.params;
    expect(ua?.acceptLanguage).toBe("de-DE,de,en-US,en");
    expect(cdp.find((c) => c.method === "Emulation.setLocaleOverride")?.params).toEqual({ locale: "de-DE" });
  });

  it("drops the stealth plugin evasions that lie about values the identity sets natively", () => {
    // hardwareConcurrency=4 contradicted the worker scope (host cores); languages are native.
    for (const e of ["navigator.hardwareConcurrency", "navigator.languages", "user-agent-override", "webgl.vendor"]) {
      expect(PUPPETEER_REPLACED_EVASIONS).toContain(e);
    }
  });

  it("applies a browser identity: timezone, viewport with DPR, Accept-Language", async () => {
    const identity = createBrowserIdentity({ id: "acct-2", os: "macOS", architecture: "arm", geo: { country: "us", region: "tx" } });
    await new PuppeteerBackend().open({ identity });
    const page = h.state.page;
    expect(page.timezone).toBe("America/Chicago");
    expect(page.viewport).toEqual({ ...identity.viewport, deviceScaleFactor: 2 });
    expect(page.headers).toEqual({ "Accept-Language": "en-US,en;q=0.9" });
  });

  it("injects the esbuild __name identity shim before navigation", async () => {
    const backend = new PuppeteerBackend();
    await backend.open({});
    // The first init script is the __name shim (so future in-page evaluate of named fns works).
    expect(h.state.page.initScripts.some((s) => s.includes("__name"))).toBe(true);
  });
});

describe("PuppeteerBackend.open — storageState -> setCookie mapping", () => {
  it("maps cookies into setCookie args, normalizing sameSite casing and dropping the expires sentinel", async () => {
    const backend = new PuppeteerBackend();
    await backend.open({
      storageState: {
        cookies: [
          // Fully-specified cookie with lowercase sameSite (must normalize to "Lax").
          {
            name: "sid",
            value: "abc",
            domain: ".example.com",
            path: "/",
            secure: true,
            httpOnly: true,
            sameSite: "lax",
            expires: 1893456000,
          },
          // Session cookie: Playwright uses -1 as the expires sentinel; it must be DROPPED, not forwarded.
          { name: "tmp", value: "z", expires: -1, sameSite: "None" },
          // Malformed entries must be filtered out (no name / not an object).
          { value: "novalue-key-missing" },
          null,
        ],
        origins: [],
      },
    });

    const cookies = h.state.page.setCookieArgs as Array<Record<string, unknown>>;
    expect(cookies).toHaveLength(2);

    const sid = cookies.find((c) => c.name === "sid")!;
    expect(sid).toMatchObject({
      name: "sid",
      value: "abc",
      domain: ".example.com",
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "Lax", // normalized from "lax"
      expires: 1893456000,
    });

    const tmp = cookies.find((c) => c.name === "tmp")!;
    expect(tmp).toMatchObject({ name: "tmp", value: "z", sameSite: "None" });
    // The -1 session sentinel is dropped, not forwarded as a real expiry.
    expect(tmp).not.toHaveProperty("expires");
  });

  it("does not call setCookie when there are no cookies", async () => {
    const backend = new PuppeteerBackend();
    await backend.open({ storageState: { cookies: [], origins: [] } });
    expect(h.state.page.setCookie).not.toHaveBeenCalled();
  });
});

describe("PuppeteerBackend.open — storageState origins -> localStorage init script", () => {
  it("seeds only the initial tab while child and grandchild tabs inherit live context storage", async () => {
    const backend = new PuppeteerBackend();
    await backend.open({
      storageState: {
        cookies: [{ name: "sid", value: "initial", domain: "app.example.com" }],
        origins: [{ origin: "https://app.example.com", localStorage: [{ name: "token", value: "initial" }] }],
      },
    });
    const source = h.state.page;
    const child = h.makeFakePage();
    const grandchild = h.makeFakePage();
    const context = { newPage: vi.fn().mockResolvedValueOnce(child).mockResolvedValueOnce(grandchild) };
    const rawSource = Object.assign(source, { browserContext: () => context }) as unknown as Page;
    Object.assign(child, { browserContext: () => context });

    await newPuppeteerTab(rawSource);
    await newPuppeteerTab(child as unknown as Page);

    expect(source.setCookieArgs).toHaveLength(1);
    expect(source.initScripts.some((script) => script.includes("localStorage.setItem"))).toBe(true);
    for (const tab of [child, grandchild]) {
      expect(tab.setCookie).not.toHaveBeenCalled();
      expect(tab.initScripts).toContain("globalThis.__name=globalThis.__name||function(f){return f};");
      expect(tab.initScripts.some((script) => script.includes("localStorage.setItem"))).toBe(false);
    }
  });

  it("emits a per-origin init script guarded on location.origin that seeds the entries", async () => {
    const backend = new PuppeteerBackend();
    await backend.open({
      storageState: {
        cookies: [],
        origins: [
          {
            origin: "https://app.example.com",
            localStorage: [
              { name: "token", value: "jwt-123" },
              { name: "theme", value: "dark" },
            ],
          },
        ],
      },
    });

    // The localStorage init script is the one carrying setItem (the __name shim is separate).
    const lsScript = h.state.page.initScripts.find((s) => s.includes("localStorage.setItem"));
    expect(lsScript).toBeDefined();
    // Guarded so it only writes on the matching origin (present before site scripts run).
    expect(lsScript).toContain("location.origin");
    expect(lsScript).toContain("https://app.example.com");
    // Both entries are embedded in the script payload.
    expect(lsScript).toContain("token");
    expect(lsScript).toContain("jwt-123");
    expect(lsScript).toContain("theme");
    expect(lsScript).toContain("dark");
  });

  it("skips origins with no usable localStorage entries (no script emitted)", async () => {
    const backend = new PuppeteerBackend();
    await backend.open({
      storageState: {
        cookies: [],
        origins: [
          { origin: "https://empty.example.com", localStorage: [] },
          { origin: "https://bad.example.com", localStorage: [{ name: "k" }] }, // missing value -> filtered
          { notAnOrigin: true },
        ],
      },
    });
    // Only the __name shim should have been injected; no localStorage init script.
    expect(h.state.page.initScripts.some((s) => s.includes("localStorage.setItem"))).toBe(false);
  });
});

describe("PuppeteerBackend.open — proxy arg construction + authenticate", () => {
  it("honors the configured proxy bypass list", async () => {
    vi.stubEnv("HYPERCRAWL_PROXY_BYPASS", ".gov,internal.example.test");
    await new PuppeteerBackend().open({ proxyUrl: "http://proxy.example.test:8080" });
    expect(h.state.launchCalls[0]!.args).toContain("--proxy-bypass-list=.gov,internal.example.test");
  });

  it("does not add bypass hosts when the configured bypass list is empty", async () => {
    vi.stubEnv("HYPERCRAWL_PROXY_BYPASS", "");
    await new PuppeteerBackend().open({ proxyUrl: "http://proxy.example.test:8080" });
    expect(h.state.launchCalls[0]!.args!.some((arg) => arg.startsWith("--proxy-bypass-list="))).toBe(false);
  });

  it("adds --proxy-server=<server> as a launch arg (scheme+host+port only, no creds)", async () => {
    const backend = new PuppeteerBackend();
    await backend.open({ proxyUrl: "http://resi:p%40ss@gw.residential.io:8080" });

    const proxyArg = h.state.launchCalls[0]!.args!.find((a) => a.startsWith("--proxy-server="))!;
    // The proxy server is passed on the launch line — host:port with scheme, NEVER the userinfo.
    expect(proxyArg).toBe("--proxy-server=http://gw.residential.io:8080");
    // No userinfo leaks into the arg: neither the user@ delimiter nor the decoded password.
    expect(proxyArg).not.toContain("@");
    expect(proxyArg).not.toContain("resi:"); // user:pass separator absent
    expect(proxyArg).not.toContain("p@ss");
  });

  it("authenticates with the decoded user:pass before navigation when the proxy URL carries creds", async () => {
    const backend = new PuppeteerBackend();
    await backend.open({ proxyUrl: "http://resi:p%40ss@gw.residential.io:8080" });

    // Credentials go through page.authenticate (URL-decoded), not the launch arg.
    expect(h.state.page.authenticate).toHaveBeenCalledTimes(1);
    expect(h.state.page.authenticateCalls[0]).toEqual({ username: "resi", password: "p@ss" });
  });

  it("does not add a proxy arg or authenticate when no proxy URL is given", async () => {
    const backend = new PuppeteerBackend();
    await backend.open({});

    const launch = h.state.launchCalls[0]!;
    expect((launch.args ?? []).some((a) => a.startsWith("--proxy-server"))).toBe(false);
    expect(h.state.page.authenticate).not.toHaveBeenCalled();
  });

  it("adds the proxy arg but skips authenticate for a credential-less proxy URL", async () => {
    const backend = new PuppeteerBackend();
    await backend.open({ proxyUrl: "http://gw.datacenter.io:3128" });

    const launch = h.state.launchCalls[0]!;
    expect(launch.args).toContain("--proxy-server=http://gw.datacenter.io:3128");
    // No userinfo -> no authenticate call.
    expect(h.state.page.authenticate).not.toHaveBeenCalled();
  });
});

describe("PuppeteerBackend.open — launcher selection + lifecycle", () => {
  it("launches via puppeteer-extra (stealth host) by default", async () => {
    const backend = new PuppeteerBackend();
    await backend.open({});
    expect(h.state.lastLauncher).toBe("extra");
    expect(h.extraLauncher.launch).toHaveBeenCalledTimes(1);
    expect(h.bareLauncher.launch).not.toHaveBeenCalled();
  });

  it("launches via bare puppeteer when stealth:false (plugin evasions not applied)", async () => {
    const backend = new PuppeteerBackend();
    await backend.open({ stealth: false });
    expect(h.state.lastLauncher).toBe("bare");
    expect(h.bareLauncher.launch).toHaveBeenCalledTimes(1);
    expect(h.extraLauncher.launch).not.toHaveBeenCalled();
  });

  it("passes the headless flag through to launch (default true; false for headful)", async () => {
    const backend = new PuppeteerBackend();
    await backend.open({});
    expect(h.state.launchCalls[0]!.headless).toBe(true);

    h.state.launchCalls = [];
    await backend.open({ headless: false });
    expect(h.state.launchCalls[0]!.headless).toBe(false);
  });

  it("close() tears down the browser exactly once", async () => {
    const backend = new PuppeteerBackend();
    const { close } = await backend.open({});
    expect(h.state.closeCalls).toBe(0);
    await close();
    expect(h.state.closeCalls).toBe(1);
  });

  it("executablePath() reports PUPPETEER_EXECUTABLE_PATH, null when unset", () => {
    const backend = new PuppeteerBackend();
    const prior = process.env.PUPPETEER_EXECUTABLE_PATH;
    try {
      process.env.PUPPETEER_EXECUTABLE_PATH = "/usr/bin/chromium";
      expect(backend.executablePath()).toBe("/usr/bin/chromium");
      delete process.env.PUPPETEER_EXECUTABLE_PATH;
      expect(backend.executablePath()).toBeNull();
    } finally {
      if (prior === undefined) delete process.env.PUPPETEER_EXECUTABLE_PATH;
      else process.env.PUPPETEER_EXECUTABLE_PATH = prior;
    }
  });
});
