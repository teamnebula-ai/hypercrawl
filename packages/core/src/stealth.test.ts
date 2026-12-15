import { describe, it, expect, vi } from "vitest";
import {
  STEALTH_SCRIPTS,
  buildStealthScripts,
  stealthEnabled,
  applyStealth,
  applyEvalShim,
  applyStealthIdentity,
  clientHintRewriter,
  deriveStealthIdentity,
  fallbackBrowserVersion,
  formatBrandHeader,
  greasedBrands,
  parseChromeVersion,
  readBrowserVersion,
  resolveStealthIdentity,
  userAgentOverride,
  stealthPatchMode,
  puppeteerIdentityScripts,
  type InitScriptTarget,
} from "./stealth.js";
import { DEFAULT_FINGERPRINT, FINGERPRINT_PROFILES } from "./fingerprint.js";

describe("STEALTH_SCRIPTS", () => {
  it("is a non-empty list of JS snippet strings", () => {
    expect(STEALTH_SCRIPTS.length).toBeGreaterThan(0);
    for (const s of STEALTH_SCRIPTS) expect(typeof s).toBe("string");
  });

  it("legacy mode still masks the webdriver flag with a JS getter", () => {
    expect(buildStealthScripts(DEFAULT_FINGERPRINT, undefined, "legacy").join("\n")).toContain("navigator, 'webdriver'");
  });
});

describe("minimal stealth patches (default)", () => {
  // Wave 0 measured Pixelscan flags 3 -> 11 with the hand-rolled patches on: every
  // navigator getter is a non-native own property and every wrapper fails
  // Function.prototype.toString. The default set keeps none of them.
  it("defines no navigator getters and wraps no native functions", () => {
    const joined = buildStealthScripts(DEFAULT_FINGERPRINT).join("\n");
    expect(joined).not.toMatch(/defineProperty\(navigator/);
    expect(joined).not.toMatch(/defineProperty\(screen/);
    for (const wrapped of ["getParameter", "toDataURL", "AnalyserNode", "RTCPeerConnection", "permissions.query"]) {
      expect(joined).not.toContain(wrapped);
    }
  });

  it("is the default and the legacy set is opt-in via HYPERCRAWL_STEALTH_PATCHES=legacy", () => {
    expect(stealthPatchMode({})).toBe("minimal");
    expect(stealthPatchMode({ HYPERCRAWL_STEALTH_PATCHES: "legacy" })).toBe("legacy");
    expect(buildStealthScripts(DEFAULT_FINGERPRINT, undefined, "legacy").length).toBeGreaterThan(buildStealthScripts(DEFAULT_FINGERPRINT).length);
  });

  it("keeps the userAgentData backstop and gives Puppeteer only that", () => {
    const id = deriveStealthIdentity({ version: { fullVersion: "131.0.6778.85", architecture: "arm" }, rng: () => 0 });
    const scripts = buildStealthScripts(id.profile, id);
    expect(scripts.at(-1)).toContain("NavigatorUAData");
    expect(puppeteerIdentityScripts(id)).toEqual([scripts.at(-1)]);
  });

  it("applyStealth follows the env's patch mode", async () => {
    const legacy: string[] = [];
    await applyStealth({ addInitScript: async (x: string) => void legacy.push(x) }, true, { HYPERCRAWL_STEALTH_PATCHES: "legacy" }, () => 0);
    expect(legacy.join("\n")).toContain("navigator, 'webdriver'");
    const minimal: string[] = [];
    await applyStealth({ addInitScript: async (x: string) => void minimal.push(x) }, true, {}, () => 0);
    expect(minimal.join("\n")).not.toContain("navigator, 'webdriver'");
  });
});

describe("stealthEnabled", () => {
  it("defaults ON when nothing is specified", () => {
    expect(stealthEnabled(undefined, {})).toBe(true);
  });

  it("an explicit option overrides everything", () => {
    expect(stealthEnabled(false, { HYPERCRAWL_STEALTH: "1" })).toBe(false);
    expect(stealthEnabled(true, { HYPERCRAWL_STEALTH: "0" })).toBe(true);
  });

  it("HYPERCRAWL_STEALTH=0/false disables when no explicit option", () => {
    expect(stealthEnabled(undefined, { HYPERCRAWL_STEALTH: "0" })).toBe(false);
    expect(stealthEnabled(undefined, { HYPERCRAWL_STEALTH: "false" })).toBe(false);
    expect(stealthEnabled(undefined, { HYPERCRAWL_STEALTH: "1" })).toBe(true);
  });
});

describe("buildStealthScripts", () => {
  it("embeds the profile's fingerprint values (GPU, screen, platform, cores)", () => {
    const win = FINGERPRINT_PROFILES.find((p) => p.platform === "Win32")!;
    const joined = buildStealthScripts(win, undefined, "legacy").join("\n");
    expect(joined).toContain(win.webglRenderer);
    expect(joined).toContain(String(win.screen.width));
    expect(joined).toContain(win.platform);
    expect(joined).toContain(String(win.hardwareConcurrency));
  });

  it("returns the same number of scripts for every profile", () => {
    const counts = FINGERPRINT_PROFILES.map((p) => buildStealthScripts(p).length);
    expect(new Set(counts).size).toBe(1);
  });

  it("different profiles yield different scripts (a varied GPU string)", () => {
    const a = buildStealthScripts(FINGERPRINT_PROFILES[0]!, undefined, "legacy").join("\n");
    const b = buildStealthScripts(FINGERPRINT_PROFILES[2]!, undefined, "legacy").join("\n");
    expect(a).not.toBe(b);
  });

  it("keeps the webdriver mask first and profile-independent (legacy)", () => {
    const first0 = buildStealthScripts(FINGERPRINT_PROFILES[0]!, undefined, "legacy")[0]!;
    const first3 = buildStealthScripts(FINGERPRINT_PROFILES[3]!, undefined, "legacy")[0]!;
    expect(first0).toContain("navigator, 'webdriver'");
    expect(first0).toBe(first3);
  });
});

describe("applyStealth", () => {
  it("injects every script via addInitScript when enabled", async () => {
    const target = { addInitScript: vi.fn().mockResolvedValue(undefined) };
    const n = await applyStealth(target, true, {});
    expect(n).toBe(STEALTH_SCRIPTS.length);
    expect(target.addInitScript).toHaveBeenCalledTimes(STEALTH_SCRIPTS.length);
    expect(target.addInitScript).toHaveBeenCalledWith(STEALTH_SCRIPTS[0]);
  });

  it("does not register scripts twice on a reused context", async () => {
    const target = { addInitScript: vi.fn().mockResolvedValue(undefined) };
    const first = await applyStealth(target, true, {});
    const shim = await applyEvalShim(target);
    const second = await applyStealth(target, true, {});
    const shimAgain = await applyEvalShim(target);
    expect(first).toBe(STEALTH_SCRIPTS.length);
    expect(second).toBe(0);
    expect(shim).toBeUndefined();
    expect(shimAgain).toBeUndefined();
    expect(target.addInitScript).toHaveBeenCalledTimes(STEALTH_SCRIPTS.length + 1);
  });

  it("injects the sampled profile's fingerprint (rng picks the profile)", async () => {
    const scripts: string[] = [];
    const target = { addInitScript: async (s: string) => void scripts.push(s) };
    await applyStealth(target, true, { HYPERCRAWL_STEALTH_PATCHES: "legacy" }, () => 0); // -> profile[0]
    expect(scripts.join("\n")).toContain(FINGERPRINT_PROFILES[0]!.webglRenderer);
  });

  it("gives two contexts different fingerprints (per-session variation)", async () => {
    const grab = async (rng: () => number): Promise<string> => {
      const s: string[] = [];
      await applyStealth({ addInitScript: async (x: string) => void s.push(x) }, true, { HYPERCRAWL_STEALTH_PATCHES: "legacy" }, rng);
      return s.join("\n");
    };
    const first = await grab(() => 0);
    const last = await grab(() => 0.999);
    expect(first).not.toBe(last);
    expect(first).toContain(FINGERPRINT_PROFILES[0]!.webglRenderer);
    expect(last).toContain(FINGERPRINT_PROFILES[FINGERPRINT_PROFILES.length - 1]!.webglRenderer);
  });

  it("is a no-op when disabled", async () => {
    const target = { addInitScript: vi.fn() };
    const n = await applyStealth(target, false, {});
    expect(n).toBe(0);
    expect(target.addInitScript).not.toHaveBeenCalled();
  });

  it("safely no-ops when the target lacks addInitScript (e.g. a test fake)", async () => {
    const n = await applyStealth({} as InitScriptTarget, true, {});
    expect(n).toBe(0);
  });

  it("safely no-ops on an undefined target", async () => {
    const n = await applyStealth(undefined, true, {});
    expect(n).toBe(0);
  });
});

describe("parseChromeVersion", () => {
  it("reads a bare version, a product string and a UA", () => {
    expect(parseChromeVersion("131.0.6778.85")).toBe("131.0.6778.85");
    expect(parseChromeVersion("HeadlessChrome/131.0.6778.85")).toBe("131.0.6778.85");
    expect(parseChromeVersion("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36")).toBe("120.0.0.0");
    expect(parseChromeVersion("Custom/9")).toBeNull();
    expect(parseChromeVersion(undefined)).toBeNull();
  });
});

describe("greasedBrands", () => {
  // Lists captured from real Chrome releases (Sec-CH-UA as sent on the wire).
  it("reproduces Chrome's own GREASE list for known majors", () => {
    expect(formatBrandHeader(greasedBrands(124, "124.0.6367.91").brands)).toBe(
      '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
    );
    expect(formatBrandHeader(greasedBrands(131, "131.0.6778.85").brands)).toBe(
      '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
    );
    // Headless shell 159 sends "HeadlessChrome";v="159", "Not/A)Brand";v="8", "Chromium";v="159".
    expect(formatBrandHeader(greasedBrands(159, "159.0.8154.6", "HeadlessChrome").brands)).toBe(
      '"HeadlessChrome";v="159", "Not/A)Brand";v="8", "Chromium";v="159"',
    );
  });

  it("carries the full version in the full-version list and pads the GREASE entry", () => {
    const { fullVersionList } = greasedBrands(131, "131.0.6778.85");
    expect(fullVersionList).toEqual([
      { brand: "Google Chrome", version: "131.0.6778.85" },
      { brand: "Chromium", version: "131.0.6778.85" },
      { brand: "Not_A Brand", version: "24.0.0.0" },
    ]);
  });
});

describe("deriveStealthIdentity", () => {
  const mac = { fullVersion: "131.0.6778.85", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.6778.85 Safari/537.36", architecture: "arm" as const };
  const linux = { fullVersion: "HeadlessChrome/128.0.6613.18", userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/128.0.6613.18 Safari/537.36", architecture: "x86" as const };
  const win = { fullVersion: "126.0.6478.57", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.6478.57 Safari/537.36" };

  it.each([
    ["macOS", mac, "Macintosh; Intel Mac OS X 10_15_7", "MacIntel"],
    ["Linux", linux, "X11; Linux x86_64", "Linux x86_64"],
    ["Windows", win, "Windows NT 10.0; Win64; x64", "Win32"],
  ] as const)("is coherent on %s", (os, version, token, navPlatform) => {
    for (const r of [0, 0.5, 0.99]) {
      const id = deriveStealthIdentity({ version, rng: () => r });
      const full = parseChromeVersion(version.fullVersion)!;
      const major = full.split(".")[0];
      expect(id.userAgent).toBe(`Mozilla/5.0 (${token}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`);
      expect(id.userAgent).not.toMatch(/Headless/);
      expect(id.os).toBe(os);
      expect(id.navigatorPlatform).toBe(navPlatform);
      expect(id.profile.os).toBe(os);
      expect(id.metadata.platform).toBe(os);
      expect(id.metadata.fullVersion).toBe(full);
      expect(id.metadata.brands.find((b) => b.brand === "Google Chrome")?.version).toBe(major);
      expect(id.metadata.fullVersionList.find((b) => b.brand === "Chromium")?.version).toBe(full);
      expect(id.metadata.architecture).toBe(id.profile.architecture);
      expect(id.clientHints["sec-ch-ua"]).toBe(formatBrandHeader(id.metadata.brands));
      expect(id.clientHints["sec-ch-ua-platform"]).toBe(`"${os}"`);
      expect(id.clientHints["sec-ch-ua-mobile"]).toBe("?0");
      const arch = (version as { architecture?: string }).architecture;
      if (arch) expect(id.profile.architecture).toBe(arch);
      // GPU plausibility: Apple GPUs only on arm Macs, Direct3D only on Windows.
      if (/Apple/.test(id.profile.webglRenderer)) expect(id.profile.architecture).toBe("arm");
      if (/Direct3D|D3D11/.test(id.profile.webglRenderer)) expect(os).toBe("Windows");
    }
  });

  it("lets a caller UA win and makes the hints follow its version and OS", () => {
    const callerUa = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
    const id = deriveStealthIdentity({ version: mac, userAgent: callerUa });
    expect(id.userAgent).toBe(callerUa);
    expect(id.os).toBe("Windows");
    expect(id.metadata.brands.find((b) => b.brand === "Chromium")?.version).toBe("141");
    expect(id.metadata.fullVersion).toBe("141.0.0.0");
    expect(id.chromeLike).toBe(true);
  });

  it("leaves hints alone for a non-Chrome caller UA", () => {
    const id = deriveStealthIdentity({ version: mac, userAgent: "Custom/9" });
    expect(id.chromeLike).toBe(false);
    expect(userAgentOverride(id)).not.toHaveProperty("userAgentMetadata");
    expect(clientHintRewriter(id)({ "User-Agent": "Custom/9", "sec-ch-ua": "x" }, "https://a.example/")).toBeNull();
  });

  it("injects the identity's userAgentData script; a native identity overrides nothing", () => {
    const id = deriveStealthIdentity({ version: mac, rng: () => 0 });
    const scripts = buildStealthScripts(id.profile, id);
    expect(scripts).toHaveLength(STEALTH_SCRIPTS.length);
    expect(scripts.at(-1)).toContain("NavigatorUAData");
    expect(scripts.at(-1)).toContain(id.fullVersion);
    const native = deriveStealthIdentity({ version: mac, rng: () => 0, native: true });
    expect(buildStealthScripts(native.profile, native).at(-1)).toBe("void 0;");
  });
});

describe("clientHintRewriter", () => {
  const id = deriveStealthIdentity({ version: { fullVersion: "131.0.6778.85", userAgent: "Mozilla/5.0 (X11; Linux x86_64)" }, rng: () => 0 });
  const rewrite = clientHintRewriter(id);

  it("replaces the hints Chrome sent on a request carrying this identity's UA", () => {
    const out = rewrite(
      { "User-Agent": id.userAgent, "sec-ch-ua": '"HeadlessChrome";v="131"', "sec-ch-ua-platform": '"Linux"', Accept: "*/*" },
      "http://public.example/x",
    );
    expect(out).toEqual({ "User-Agent": id.userAgent, "sec-ch-ua": id.clientHints["sec-ch-ua"], "sec-ch-ua-platform": '"Linux"', Accept: "*/*" });
  });

  it("adds the low-entropy hints to a secure request that lacks them", () => {
    const out = rewrite({ "User-Agent": id.userAgent }, "https://a.example/worker.js");
    expect(out).toMatchObject({ "sec-ch-ua": id.clientHints["sec-ch-ua"], "sec-ch-ua-mobile": "?0", "sec-ch-ua-platform": '"Linux"' });
    expect(out).not.toHaveProperty("sec-ch-ua-full-version-list");
  });

  it("returns null when nothing changes or the UA is someone else's", () => {
    expect(rewrite({ "User-Agent": id.userAgent, "sec-ch-ua": id.clientHints["sec-ch-ua"]! }, "http://h/")).toBeNull();
    expect(rewrite({ "User-Agent": "Other/1", "sec-ch-ua": "x" }, "https://h/")).toBeNull();
  });
});

describe("readBrowserVersion / resolveStealthIdentity", () => {
  it("reads a Playwright browser (version() + CDP Browser.getVersion)", async () => {
    const send = vi.fn().mockResolvedValue({ userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/150.0.7000.1 Safari/537.36" });
    const browser = { version: () => "150.0.7000.1", newBrowserCDPSession: async () => ({ send, detach: async () => {} }) };
    const context = { browser: () => browser };
    const id = await resolveStealthIdentity(context);
    expect(send).toHaveBeenCalledWith("Browser.getVersion");
    expect(id.userAgent).toMatch(/\(X11; Linux x86_64\).*Chrome\/150\.0\.0\.0/);
    expect(id.fullVersion).toBe("150.0.7000.1");
  });

  it("reads a Puppeteer browser (HeadlessChrome/… version + userAgent())", async () => {
    const browser = {
      version: async () => "HeadlessChrome/151.0.7100.2",
      userAgent: async () => "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/151.0.7100.2 Safari/537.36",
    };
    const id = await resolveStealthIdentity(browser);
    expect(id.os).toBe("Windows");
    expect(id.major).toBe(151);
    expect(id.userAgent).not.toMatch(/Headless/);
  });

  it("reads a context without a Browser handle over a page session (persistent profile)", async () => {
    const send = vi.fn().mockResolvedValue({ product: "HeadlessChrome/152.0.1.2", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" });
    const context = { browser: () => null, pages: () => [{}], newCDPSession: async () => ({ send, detach: async () => {} }) };
    expect((await readBrowserVersion(context))?.fullVersion).toBe("152.0.1.2");
  });

  it("falls back to the bundled Chromium version for a fake without a version", async () => {
    const id = await resolveStealthIdentity({});
    expect(id.fullVersion).toBe(parseChromeVersion(fallbackBrowserVersion().fullVersion));
    expect(id.userAgent).toMatch(/Chrome\/\d+\.0\.0\.0 Safari\/537\.36$/);
  });
});

describe("applyStealthIdentity", () => {
  it("sends the full UA override with metadata to every current and future page", async () => {
    const sends: Array<[string, unknown]> = [];
    let onPage: ((p: object) => void) | undefined;
    const context = {
      pages: () => [{}],
      on: (_e: string, l: (p: object) => void) => void (onPage = l),
      newCDPSession: async () => ({ send: async (m: string, p: unknown) => void sends.push([m, p]) }),
    };
    const id = deriveStealthIdentity({ version: { fullVersion: "131.0.6778.85" }, rng: () => 0 });
    expect(await applyStealthIdentity(context, id)).toBe(1);
    onPage!({});
    await new Promise((r) => setTimeout(r, 0));
    expect(sends).toHaveLength(2);
    expect(sends[0]![0]).toBe("Emulation.setUserAgentOverride");
    expect(sends[0]![1]).toMatchObject({ userAgent: id.userAgent, platform: id.navigatorPlatform, userAgentMetadata: id.metadata });
    // Idempotent per context.
    expect(await applyStealthIdentity(context, id)).toBe(0);
  });
});

describe("Accept-Language agreement (header vs CDP override)", () => {
  it("the CDP override carries the header's language list (Chrome adds the q-values itself)", async () => {
    const { buildContextOptions } = await import("./browser.js");
    const id = deriveStealthIdentity({ version: { fullVersion: "131.0.6778.85", architecture: "arm" }, rng: () => 0 });
    const header = (buildContextOptions({ userAgent: id.userAgent }) as { extraHTTPHeaders: Record<string, string> })
      .extraHTTPHeaders["Accept-Language"];
    expect(header).toBe("en-US,en;q=0.9");
    expect(id.acceptLanguage).toBe(header);
    // Chrome takes the override as a plain language list: it derives navigator.languages
    // from it verbatim and expands it to "en-US,en;q=0.9" on the wire. Passing q-values
    // here would surface as navigator.languages = ["en-US", "en;q=0.9"].
    expect(userAgentOverride(id).acceptLanguage).toBe("en-US,en");
  });
});


describe("deriveStealthIdentity with a browser identity", () => {
  it("takes the device profile and languages from the identity, so the header and the override agree", async () => {
    const { createBrowserIdentity } = await import("./identity.js");
    const bid = createBrowserIdentity({ id: "acct-9", os: "macOS", architecture: "arm", geo: { country: "de" } });
    const id = deriveStealthIdentity({
      version: { fullVersion: "131.0.6778.85", architecture: "arm" },
      profile: bid.profile,
      languages: bid.languages,
    });
    expect(id.profile).toEqual(bid.profile);
    expect(id.acceptLanguage).toBe(bid.acceptLanguage);
    expect(userAgentOverride(id).acceptLanguage).toBe("de-DE,de,en-US,en");
  });
});
