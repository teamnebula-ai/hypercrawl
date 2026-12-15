/**
 * Anti-bot stealth: browser init scripts injected into every page BEFORE navigation
 * so headless Chromium presents like a real desktop browser.
 *
 * Hard-defended sites (PerimeterX, DataDome, etc.) serve a bot-challenge page to the
 * default headless fingerprint instead of real content — e.g. IMDb returns a ~2KB
 * challenge stub rather than the page. These masks (the `navigator.webdriver` flag,
 * a realistic plugin/language list, a Chrome runtime shim, WebGL/canvas/audio
 * fingerprint noise, realistic screen props, notification/permission and WebRTC
 * shims) close the gap so the data-layer can actually reach the page and recover the
 * data behind it. Snippets ported from Scrapling's `_stealth.py` (MIT).
 *
 * The GPU / screen / platform / cores / languages values come from a sampled
 * {@link FingerprintProfile} rather than fixed constants, so each browser context
 * presents a DISTINCT-but-internally-consistent device. A constant fingerprint
 * across every context is itself a linkage signal (every "distinct" session looks
 * like the same machine); rotating per context is what makes a fleet of sessions
 * look like a fleet of machines.
 *
 * Coherence with the real browser (see "Identity derived from the running browser"
 * below): the profile is drawn on the running browser's OS and CPU, and the UA string,
 * Sec-CH-UA* headers, navigator.userAgentData and navigator.platform all come from one
 * {@link StealthIdentity} derived from the browser's own version. Three layers apply
 * it: the context `userAgent` option (UA header + navigator.userAgent everywhere,
 * from the first request), `Emulation.setUserAgentOverride` with full metadata per
 * page ({@link applyStealthIdentity}; Chrome then emits the hints natively), and the
 * egress guard's CDP Fetch interception rewriting Sec-CH-UA* on every request it
 * continues ({@link clientHintRewriter}; covers popups' first request, workers and
 * out-of-process frames that the per-page override does not reach). The
 * userAgentData init script is the JS-side backstop for the same frames.
 *
 * Apply with `context.addInitScript(...)` so it covers every page in the context and
 * runs before any site JS. Gated by the `stealth` option / `HYPERCRAWL_STEALTH` env,
 * default ON — turn it off with `stealth: false` or `HYPERCRAWL_STEALTH=0`.
 */

import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  DEFAULT_FINGERPRINT,
  sampleFingerprint,
  type FingerprintArch,
  type FingerprintOs,
  type FingerprintProfile,
} from "./fingerprint.js";
import { acceptLanguageFor } from "./identity.js";

/**
 * Build the stealth init scripts for one fingerprint profile. Script order is
 * stable and the first entry (the webdriver mask) is profile-independent, so the
 * script count never varies with the profile. Each entry runs once per page, in
 * page context, before the site's own scripts.
 */
export function buildStealthScripts(
  profile: FingerprintProfile,
  identity?: StealthIdentity,
  mode: StealthPatchMode = stealthPatchMode(),
): string[] {
  const metadata = (identity ?? deriveStealthIdentity({ version: fallbackBrowserVersion(), profile })).metadata;
  const uaData = identity?.native ? "void 0;" : userAgentDataScript(metadata);
  if (mode === "minimal") {
    // Measured (P7.4 W2): every JS getter/wrapper below is visible to detectors as a
    // non-native function or an own property on navigator (Pixelscan flagged 11 items
    // with them, 3 without). The minimal set keeps only what the browser cannot do
    // natively; webdriver, languages, platform, screen, plugins and WebRTC policy are
    // now native (launch switches, context options, CDP overrides).
    return [
      // window.chrome exists in real Chrome; only stub it where the build lacks it.
      `if (!window.chrome) { window.chrome = {}; }`,
      // Browsers core did not launch (attached over CDP, injected by the caller) may
      // lack the AutomationControlled switch and report webdriver === true. Only then
      // swap the prototype getter for one returning false; where the switch is on the
      // native getter is left untouched, so nothing new is visible.
      WEBDRIVER_GUARD,
      // Kept last: puppeteerIdentityScripts takes only this one.
      uaData,
    ];
  }
  const langs = JSON.stringify(identity?.languages ?? profile.languages);
  return [
    // Hide the WebDriver detection marker (the single biggest headless tell).
    `Object.defineProperty(navigator, 'webdriver', { get: () => undefined });`,

    // Realistic plugin list + the profile's language list.
    `Object.defineProperty(navigator, 'plugins', {
    get: () => {
      const plugins = [
        { name: 'Chrome PDF Plugin', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
        { name: 'Chrome PDF Viewer', filename: 'mhjfbmdgcfjbbpaeojofohoefgiehjai', description: '' },
        { name: 'Native Client', filename: 'internal-nacl-plugin', description: '' }
      ];
      plugins.refresh = () => {};
      return plugins;
    }
  });
  Object.defineProperty(navigator, 'languages', { get: () => ${langs} });`,

    // Minimal Chrome runtime shim.
    `if (!window.chrome) { window.chrome = {}; }
   if (!window.chrome.runtime) {
     window.chrome.runtime = { connect: function() {}, sendMessage: function() {}, id: undefined };
   }`,

    // WebGL renderer/vendor spoofing (defeats GPU fingerprinting) — per profile.
    `if (typeof WebGLRenderingContext !== 'undefined') {
     const getParam = WebGLRenderingContext.prototype.getParameter;
     WebGLRenderingContext.prototype.getParameter = function(param) {
       if (param === 37445) return ${JSON.stringify(profile.webglVendor)};
       if (param === 37446) return ${JSON.stringify(profile.webglRenderer)};
       return getParam.call(this, param);
     };
   }
   if (typeof WebGL2RenderingContext !== 'undefined') {
     const getParam2 = WebGL2RenderingContext.prototype.getParameter;
     WebGL2RenderingContext.prototype.getParameter = function(param) {
       if (param === 37445) return ${JSON.stringify(profile.webglVendor)};
       if (param === 37446) return ${JSON.stringify(profile.webglRenderer)};
       return getParam2.call(this, param);
     };
   }`,

    // Canvas fingerprint noise (on a clone, so the visible canvas is untouched).
    `const originalToDataURL = HTMLCanvasElement.prototype.toDataURL;
   HTMLCanvasElement.prototype.toDataURL = function(type) {
     if (type === 'image/png' || type === undefined) {
       const canvas = this;
       if (canvas.width > 0 && canvas.height > 0) {
         try {
           const clone = document.createElement('canvas');
           clone.width = canvas.width; clone.height = canvas.height;
           const cloneCtx = clone.getContext('2d');
           if (cloneCtx) {
             cloneCtx.drawImage(canvas, 0, 0);
             const imageData = cloneCtx.getImageData(0, 0, clone.width, clone.height);
             for (let i = 0; i < imageData.data.length; i += 4) {
               if (Math.random() < 0.01) {
                 imageData.data[i] = Math.max(0, Math.min(255, imageData.data[i] + (Math.random() * 4 - 2) | 0));
               }
             }
             cloneCtx.putImageData(imageData, 0, 0);
             return originalToDataURL.apply(clone, arguments);
           }
         } catch (e) {}
       }
     }
     return originalToDataURL.apply(this, arguments);
   };`,

    // AudioContext fingerprint noise.
    `if (typeof AnalyserNode !== 'undefined') {
     const origFloat = AnalyserNode.prototype.getFloatFrequencyData;
     AnalyserNode.prototype.getFloatFrequencyData = function(array) {
       origFloat.call(this, array);
       for (let i = 0; i < array.length; i++) array[i] += (Math.random() - 0.5) * 0.1;
     };
     const origByte = AnalyserNode.prototype.getByteFrequencyData;
     AnalyserNode.prototype.getByteFrequencyData = function(array) {
       origByte.call(this, array);
       for (let i = 0; i < array.length; i++) array[i] = Math.max(0, Math.min(255, array[i] + ((Math.random() - 0.5) * 2) | 0));
     };
   }`,

    // Realistic screen + device props + platform — per profile.
    `const spoofed = { width: ${profile.screen.width}, height: ${profile.screen.height}, availWidth: ${profile.screen.availWidth}, availHeight: ${profile.screen.availHeight}, colorDepth: 24, pixelDepth: 24 };
   for (const key of Object.keys(spoofed)) {
     Object.defineProperty(screen, key, { get: () => spoofed[key] });
   }
   Object.defineProperty(navigator, 'platform', { get: () => ${JSON.stringify(profile.platform)} });
   Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => ${profile.hardwareConcurrency} });
   Object.defineProperty(navigator, 'deviceMemory', { get: () => ${profile.deviceMemory} });
   Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 0 });`,

    // Notification permission masquerade.
    `if (window.Notification) {
     Object.defineProperty(Notification, 'permission', { get: () => 'default' });
   }
   if (navigator.permissions) {
     const originalQuery = navigator.permissions.query;
     navigator.permissions.query = function(parameters) {
       if (parameters && parameters.name === 'notifications') {
         return Promise.resolve({ state: 'prompt', onchange: null });
       }
       return originalQuery.call(this, parameters);
     };
   }`,

    // Block WebRTC IP leaks.
    `if (window.RTCPeerConnection) {
     const OriginalRTC = window.RTCPeerConnection;
     window.RTCPeerConnection = function(...args) {
       const config = args[0] || {};
       config.iceServers = [];
       const pc = new OriginalRTC(config);
       const originalCreateOffer = pc.createOffer.bind(pc);
       pc.createOffer = function(options) {
         options = options || {};
         options.offerToReceiveAudio = false;
         options.offerToReceiveVideo = false;
         return originalCreateOffer(options);
       };
       return pc;
     };
     window.RTCPeerConnection.prototype = OriginalRTC.prototype;
   }`,

    // navigator.userAgentData from the derived identity, so every frame agrees with
    // the UA string and the Sec-CH-UA headers even where the CDP override does not
    // reach (popups before they are adopted, out-of-process iframes).
    uaData,
  ];
}

/**
 * Conditional navigator.webdriver fix: a no-op when the flag is already false (the
 * launch switch), else a getter on Navigator.prototype (not an own property on
 * navigator) that returns false.
 */
export const WEBDRIVER_GUARD = `(() => { try {
  if (navigator.webdriver !== true) return;
  const P = Object.getPrototypeOf(navigator);
  const get = Object.getOwnPropertyDescriptor({ get webdriver() { return false; } }, 'webdriver').get;
  Object.defineProperty(P, 'webdriver', { get, configurable: true, enumerable: true });
} catch (e) {} })();`;

/**
 * Which stealth init scripts run. "minimal" (default): the window.chrome stub, the
 * conditional webdriver guard (no-op under the launch switch) and
 * the userAgentData backstop; everything else is native. "legacy": the full hand-rolled
 * set (webdriver/plugins/languages getters, WebGL/canvas/audio/WebRTC wrappers, screen
 * and hardware getters), kept for comparison runs.
 */
export type StealthPatchMode = "minimal" | "legacy";

export function stealthPatchMode(env: NodeJS.ProcessEnv = process.env): StealthPatchMode {
  return env.HYPERCRAWL_STEALTH_PATCHES?.trim().toLowerCase() === "legacy" ? "legacy" : "minimal";
}

/** Init script presenting `metadata` through NavigatorUAData (brands + high-entropy values). */
export function userAgentDataScript(metadata: UserAgentMetadata): string {
  return `(() => {
  if (typeof NavigatorUAData === 'undefined') return;
  const d = ${JSON.stringify(metadata)};
  const P = NavigatorUAData.prototype;
  const low = () => ({ brands: d.brands.map((b) => ({ brand: b.brand, version: b.version })), mobile: d.mobile, platform: d.platform });
  const define = (key, get) => { try { Object.defineProperty(P, key, { get, configurable: true, enumerable: true }); } catch (e) {} };
  define('brands', () => low().brands);
  define('mobile', () => d.mobile);
  define('platform', () => d.platform);
  const high = {
    architecture: d.architecture, bitness: d.bitness, model: d.model, platformVersion: d.platformVersion,
    uaFullVersion: d.fullVersion, wow64: d.wow64, formFactors: ['Desktop'],
    fullVersionList: d.fullVersionList,
  };
  P.getHighEntropyValues = function getHighEntropyValues(hints) {
    const out = low();
    for (const h of Array.from(hints || [])) {
      if (!(h in high)) continue;
      const v = high[h];
      out[h] = Array.isArray(v) ? v.map((x) => (typeof x === 'object' ? { brand: x.brand, version: x.version } : x)) : v;
    }
    return Promise.resolve(out);
  };
  P.toJSON = function toJSON() { return low(); };
})();`;
}

/** Minimal surface for injecting init scripts (Playwright's BrowserContext satisfies it). */
export interface InitScriptTarget {
  addInitScript(script: string): Promise<void> | void;
}

// A CDP-attached browser reuses its default context. Avoid registering the same
// property-defining scripts again when that context serves another page.
const stealthAppliedTargets = new WeakSet<InitScriptTarget>();
const evalShimAppliedTargets = new WeakSet<InitScriptTarget>();

/**
 * Define a no-op esbuild `__name` helper in page context. Functions passed to
 * page.evaluate are rewritten by esbuild/tsx with `__name(fn,"fn")` refs that don't exist
 * in the browser (ReferenceError); an identity `globalThis.__name` lets those serialized
 * functions run. Production runs via tsx, so this is required for any evaluate-with-named-
 * function (e.g. the agent's read_page snapshot). Guarded no-op on a target lacking
 * addInitScript (test fakes).
 */
export async function applyEvalShim(target: InitScriptTarget | undefined): Promise<void> {
  if (!target || typeof target.addInitScript !== "function") return;
  if (evalShimAppliedTargets.has(target)) return;
  await target.addInitScript("globalThis.__name=globalThis.__name||function(f){return f};");
  evalShimAppliedTargets.add(target);
}

/**
 * Whether stealth is enabled. An explicit `option` wins; otherwise `HYPERCRAWL_STEALTH`
 * ("0"/"false"/"" disables); default ON so the engine reaches hard-defended front ends
 * out of the box.
 */
export function stealthEnabled(option?: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  if (option !== undefined) return option;
  const flag = env.HYPERCRAWL_STEALTH;
  if (flag !== undefined) {
    return !(flag === "0" || flag.toLowerCase() === "false" || flag === "");
  }
  return true;
}

/**
 * Inject the stealth scripts into a context/page when enabled, using a fingerprint
 * profile SAMPLED for this call — so each browser context presents a distinct,
 * internally-consistent device. Returns the number of scripts injected. Safe no-op
 * (returns 0) when disabled or when the target lacks addInitScript (e.g. a unit-test
 * fake context). Call before navigation. `rng` is injectable for deterministic tests.
 */
export async function applyStealth(
  target: InitScriptTarget | undefined,
  option?: boolean,
  env: NodeJS.ProcessEnv = process.env,
  rng: () => number = Math.random,
  identity?: StealthIdentity,
): Promise<number> {
  if (!stealthEnabled(option, env)) return 0;
  if (!target || typeof target.addInitScript !== "function") return 0;
  if (stealthAppliedTargets.has(target)) return 0;
  // With an identity, its profile was already drawn on the real browser's OS/CPU.
  const mode = stealthPatchMode(env);
  const scripts = identity ? buildStealthScripts(identity.profile, identity, mode) : buildStealthScripts(sampleFingerprint(rng), undefined, mode);
  let n = 0;
  for (const script of scripts) {
    await target.addInitScript(script);
    n++;
  }
  stealthAppliedTargets.add(target);
  return n;
}


// ---------------------------------------------------------------------------
// Identity derived from the running browser
//
// Every value a site can cross-check — the User-Agent header and navigator.userAgent,
// Sec-CH-UA / -Full-Version-List / -Platform / -Mobile (and the high-entropy hints),
// navigator.userAgentData, navigator.platform and the WebGL vendor/renderer — comes
// from ONE StealthIdentity, and that identity is derived from the browser that is
// actually running (browser.version(), CDP Browser.getVersion). Nothing here names a
// Chrome version: the major/full version on the wire is the engine's own, so feature
// detection, TLS/HTTP2 fingerprints and the claimed version agree.

/** A brand/version pair as `navigator.userAgentData` and `Sec-CH-UA` carry it. */
export interface UaBrandVersion {
  brand: string;
  version: string;
}

/** CDP `Emulation.UserAgentMetadata` (also what Puppeteer's setUserAgent takes). */
export interface UserAgentMetadata {
  brands: UaBrandVersion[];
  fullVersionList: UaBrandVersion[];
  fullVersion: string;
  platform: FingerprintOs;
  platformVersion: string;
  architecture: FingerprintArch;
  model: string;
  mobile: boolean;
  bitness: string;
  wow64: boolean;
}

/** What the running browser says about itself. */
export interface BrowserVersionInfo {
  /** Full version, e.g. "131.0.6778.85" (a "HeadlessChrome/…" product string is accepted). */
  fullVersion: string;
  /** The browser's own User-Agent, used for its OS. */
  userAgent?: string;
  /** CPU architecture when known (a browser launched on this host). */
  architecture?: FingerprintArch;
}

export interface StealthIdentity {
  /** The User-Agent header and navigator.userAgent. */
  userAgent: string;
  /** False when a caller-supplied UA is not a Chrome UA (hints then left to Chrome). */
  chromeLike: boolean;
  fullVersion: string;
  major: number;
  os: FingerprintOs;
  /** navigator.platform. */
  navigatorPlatform: string;
  /** Accept-Language (header and CDP override; Chrome derives navigator.languages from it). */
  acceptLanguage: string;
  /** navigator.languages (the browser identity's, else the profile's). */
  languages: string[];
  metadata: UserAgentMetadata;
  /** Every Sec-CH-UA* request header Chrome would send for this identity (lower-case names). */
  clientHints: Record<string, string>;
  /** The per-context device profile (GPU, screen, cores), drawn on this OS/CPU. */
  profile: FingerprintProfile;
  /** A person's real browser: UA, hints and userAgentData are left as the browser has them. */
  native: boolean;
}

/**
 * Chrome's frozen platform tokens under User-Agent reduction (Chrome 110+): the UA
 * string carries only the OS family, never its version. These are part of the UA
 * format, not version claims.
 */
const UA_PLATFORM_TOKEN: Record<FingerprintOs, string> = {
  macOS: "Macintosh; Intel Mac OS X 10_15_7",
  Windows: "Windows NT 10.0; Win64; x64",
  Linux: "X11; Linux x86_64",
};

/** Extract the dotted full version from "131.0.6778.85", "HeadlessChrome/131.0.6778.85" or a UA. */
export function parseChromeVersion(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const m = /(?:Chrome|Chromium|HeadlessChrome)\/(\d+(?:\.\d+){1,3})/.exec(raw) ?? /^(\d+(?:\.\d+){1,3})$/.exec(raw.trim());
  if (!m) return null;
  const parts = m[1]!.split(".");
  while (parts.length < 4) parts.push("0");
  return parts.join(".");
}

/** The OS family a User-Agent names; `fallback` when it names none. */
export function osFromUserAgent(ua: string | undefined, fallback: FingerprintOs = hostOs()): FingerprintOs {
  if (!ua) return fallback;
  if (/Windows/i.test(ua)) return "Windows";
  if (/Macintosh|Mac OS X/i.test(ua)) return "macOS";
  if (/Linux|X11|CrOS/i.test(ua)) return "Linux";
  return fallback;
}

/** This host's OS family. */
export function hostOs(platform: NodeJS.Platform = process.platform): FingerprintOs {
  if (platform === "darwin") return "macOS";
  if (platform === "win32") return "Windows";
  return "Linux";
}

/** This host's CPU architecture as Sec-CH-UA-Arch names it. */
export function hostArch(arch: string = process.arch): FingerprintArch {
  return arch === "arm64" || arch === "arm" ? "arm" : "x86";
}

/**
 * Chrome's GREASE brand list (components/embedder_support/user_agent_utils.cc):
 * seeded by the major version, a fake "Not?A?Brand" entry with a rotating
 * punctuation pair and version, permuted with the Chromium and product brands.
 * Reproducing Chrome's own algorithm keeps the list identical to a real Chrome of
 * the same major version (a fixed or hand-written list is a tell).
 */
export function greasedBrands(
  major: number,
  fullVersion: string,
  brand = "Google Chrome",
): { brands: UaBrandVersion[]; fullVersionList: UaBrandVersion[] } {
  const chars = [" ", "(", ":", "-", ".", "/", ")", ";", "=", "?", "_"];
  const greaseVersions = ["8", "99", "24"];
  const greaseBrand = `Not${chars[major % chars.length]}A${chars[(major + 1) % chars.length]}Brand`;
  const greaseVersion = greaseVersions[major % greaseVersions.length]!;
  const orders = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ] as const;
  const order = orders[major % orders.length]!;
  const build = (version: (kind: "grease" | "real") => string): UaBrandVersion[] => {
    const list: UaBrandVersion[] = new Array(3);
    list[order[0]] = { brand: greaseBrand, version: version("grease") };
    list[order[1]] = { brand: "Chromium", version: version("real") };
    list[order[2]] = { brand, version: version("real") };
    return list;
  };
  return {
    brands: build((k) => (k === "grease" ? greaseVersion : String(major))),
    fullVersionList: build((k) => (k === "grease" ? `${greaseVersion}.0.0.0` : fullVersion)),
  };
}

/** Serialize a brand list the way the Sec-CH-UA structured header does. */
export function formatBrandHeader(list: UaBrandVersion[]): string {
  return list.map((b) => `"${b.brand}";v="${b.version}"`).join(", ");
}

/** Every Sec-CH-UA* header value for `metadata` (lower-case names). */
export function clientHintHeaders(metadata: UserAgentMetadata): Record<string, string> {
  const q = (v: string): string => `"${v}"`;
  return {
    "sec-ch-ua": formatBrandHeader(metadata.brands),
    "sec-ch-ua-mobile": metadata.mobile ? "?1" : "?0",
    "sec-ch-ua-platform": q(metadata.platform),
    "sec-ch-ua-platform-version": q(metadata.platformVersion),
    "sec-ch-ua-arch": q(metadata.architecture),
    "sec-ch-ua-bitness": q(metadata.bitness),
    "sec-ch-ua-full-version": q(metadata.fullVersion),
    "sec-ch-ua-full-version-list": formatBrandHeader(metadata.fullVersionList),
    "sec-ch-ua-model": q(metadata.model),
    "sec-ch-ua-wow64": metadata.wow64 ? "?1" : "?0",
  };
}

export interface DeriveIdentityOptions {
  /** What the running browser reports. */
  version: BrowserVersionInfo;
  /** A caller-chosen User-Agent; wins over the derived string, hints follow its version. */
  userAgent?: string;
  /** Use this device profile instead of sampling one (a browser identity's seeded profile). */
  profile?: FingerprintProfile;
  /** navigator.languages / Accept-Language source; defaults to the profile's. */
  languages?: readonly string[];
  rng?: () => number;
  /**
   * The browser is a real person's browser (CDP attach): its own UA, hints and
   * userAgentData are genuine, so nothing overrides them; only the device profile is
   * matched to its OS.
   */
  native?: boolean;
}

/**
 * Derive one coherent identity from the running browser. The UA is Chrome's reduced
 * UA for the real OS with the real major version; the brand list is Chrome's own
 * GREASE list for that major; the full version list carries the real full version;
 * the device profile (navigator.platform, WebGL, screen, cores) is drawn on the real
 * OS and CPU. A caller-supplied Chrome UA keeps its version and OS and the hints
 * follow it, so the header and the hints still agree.
 */
export function deriveStealthIdentity(opts: DeriveIdentityOptions): StealthIdentity {
  const realFull = parseChromeVersion(opts.version.fullVersion) ?? parseChromeVersion(opts.version.userAgent) ?? fallbackBrowserVersion().fullVersion;
  const realMajor = Number(realFull.split(".")[0]);
  const callerFull = parseChromeVersion(opts.userAgent);
  const callerMajor = callerFull ? Number(callerFull.split(".")[0]) : null;
  const major = callerMajor ?? realMajor;
  // A reduced UA says "<major>.0.0.0"; the full version only travels in high-entropy
  // hints, where it must be the engine's real one (or the caller's major, unpadded).
  const fullVersion = callerMajor === null || callerMajor === realMajor ? realFull : `${callerMajor}.0.0.0`;
  const os = opts.userAgent && callerFull ? osFromUserAgent(opts.userAgent) : osFromUserAgent(opts.version.userAgent);
  const profile =
    opts.profile ??
    sampleFingerprint(opts.rng ?? Math.random, { os, ...(opts.version.architecture ? { architecture: opts.version.architecture } : {}) });
  const { brands, fullVersionList } = greasedBrands(major, fullVersion);
  const metadata: UserAgentMetadata = {
    brands,
    fullVersionList,
    fullVersion,
    platform: os,
    platformVersion: profile.os === os ? profile.platformVersion : "",
    architecture: profile.os === os ? profile.architecture : (opts.version.architecture ?? "x86"),
    model: "",
    mobile: false,
    bitness: "64",
    wow64: false,
  };
  const userAgent =
    opts.userAgent ??
    `Mozilla/5.0 (${UA_PLATFORM_TOKEN[os]}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  return {
    userAgent,
    chromeLike: opts.userAgent === undefined || callerFull !== null,
    fullVersion,
    major,
    os,
    navigatorPlatform: profile.os === os ? profile.platform : os === "Windows" ? "Win32" : os === "macOS" ? "MacIntel" : "Linux x86_64",
    // One formatting for the header and the CDP override, q-values included (Chrome
    // sends `en-US,en;q=0.9`; a bare `en-US,en` on one channel only is a mismatch).
    acceptLanguage: acceptLanguageFor(opts.languages ?? profile.languages),
    languages: [...(opts.languages ?? profile.languages)],
    metadata,
    clientHints: clientHintHeaders(metadata),
    profile,
    native: opts.native === true,
  };
}

let fallbackVersionCache: BrowserVersionInfo | null = null;

/**
 * The version of the Chromium build Playwright ships (its browsers.json), used only
 * when no running browser can be asked (unit-test fakes, module-level defaults). Read
 * from the installed package at runtime, so it moves with the dependency.
 */
export function fallbackBrowserVersion(): BrowserVersionInfo {
  if (fallbackVersionCache) return fallbackVersionCache;
  let fullVersion: string | null = null;
  try {
    const require = createRequire(import.meta.url);
    const pkg = require.resolve("playwright-core/package.json");
    const browsers = JSON.parse(readFileSync(join(dirname(pkg), "browsers.json"), "utf8")) as {
      browsers?: Array<{ name?: string; browserVersion?: string }>;
    };
    fullVersion = parseChromeVersion(browsers.browsers?.find((b) => b.name === "chromium")?.browserVersion);
  } catch {
    fullVersion = null;
  }
  if (!fullVersion) {
    // Second source: the Chrome build this Puppeteer release pins.
    try {
      const require = createRequire(import.meta.url);
      const dir = dirname(require.resolve("puppeteer-core/package.json"));
      const text = readFileSync(join(dir, "lib", "puppeteer", "revisions.js"), "utf8");
      fullVersion = parseChromeVersion(/chrome:\s*'([\d.]+)'/.exec(text)?.[1]);
    } catch {
      fullVersion = null;
    }
  }
  if (!fullVersion) {
    throw new Error("cannot determine a Chromium version: no running browser and no Playwright/Puppeteer browser manifest");
  }
  fallbackVersionCache = { fullVersion, architecture: hostArch() };
  return fallbackVersionCache;
}

/** The default identity for this host when no browser is at hand (see fallbackBrowserVersion). */
export function fallbackIdentity(): StealthIdentity {
  return deriveStealthIdentity({ version: fallbackBrowserVersion(), profile: sampleFingerprint(() => 0, { os: hostOs(), architecture: hostArch() }) });
}

type Sendable = { send(method: string, params?: Record<string, unknown>): Promise<unknown>; detach?(): Promise<void> };

interface VersionSource {
  version?: () => string | Promise<string>;
  userAgent?: () => Promise<string>;
  process?: () => unknown;
  newBrowserCDPSession?: () => Promise<Sendable>;
  browser?: () => unknown;
  pages?: () => unknown[];
  newCDPSession?: (page: unknown) => Promise<Sendable>;
  isConnected?: () => boolean;
}

const versionCache = new WeakMap<object, Promise<BrowserVersionInfo | null>>();

/**
 * Ask the running browser for its version: Playwright `browser.version()` plus CDP
 * `Browser.getVersion` for its own UA, Puppeteer `browser.version()`/`userAgent()`, or
 * for a context without a Browser handle (persistent profile) `Browser.getVersion`
 * over a page session. Null when nothing answers (test fakes). Cached per object.
 */
export function readBrowserVersion(target: unknown, sameHost = true): Promise<BrowserVersionInfo | null> {
  if (!target || typeof target !== "object") return Promise.resolve(null);
  const cached = versionCache.get(target);
  if (cached) return cached;
  const t = target as VersionSource;
  const run = async (): Promise<BrowserVersionInfo | null> => {
    const arch = sameHost ? { architecture: hostArch() } : {};
    if (typeof t.version === "function") {
      let raw: string | null = null;
      try {
        raw = await t.version();
      } catch {
        raw = null;
      }
      const fullVersion = parseChromeVersion(raw);
      let userAgent: string | undefined;
      try {
        if (typeof t.userAgent === "function") userAgent = await t.userAgent();
        else if (typeof t.newBrowserCDPSession === "function") {
          const session = await t.newBrowserCDPSession();
          userAgent = ((await session.send("Browser.getVersion")) as { userAgent?: string }).userAgent;
          await session.detach?.().catch(() => {});
        }
      } catch {
        userAgent = undefined;
      }
      if (fullVersion) return { fullVersion, ...(userAgent ? { userAgent } : {}), ...arch };
    }
    if (typeof t.browser === "function") {
      const browser = t.browser();
      if (browser) return readBrowserVersion(browser, sameHost);
    }
    if (typeof t.pages === "function" && typeof t.newCDPSession === "function") {
      const page = t.pages()[0];
      if (page) {
        try {
          const session = await t.newCDPSession(page);
          const v = (await session.send("Browser.getVersion")) as { product?: string; userAgent?: string };
          await session.detach?.().catch(() => {});
          const fullVersion = parseChromeVersion(v.product) ?? parseChromeVersion(v.userAgent);
          if (fullVersion) return { fullVersion, ...(v.userAgent ? { userAgent: v.userAgent } : {}), ...arch };
        } catch {
          // fall through
        }
      }
    }
    return null;
  };
  const p = run();
  versionCache.set(target, p);
  return p;
}

/**
 * The identity for a browser (or context/page): derived from what the running browser
 * reports, else from the bundled Chromium version on this host. `userAgent` is an
 * explicit caller choice and wins over the derived string.
 */
export async function resolveStealthIdentity(
  target: unknown,
  opts: {
    userAgent?: string;
    rng?: () => number;
    sameHost?: boolean;
    native?: boolean;
    profile?: FingerprintProfile;
    languages?: readonly string[];
  } = {},
): Promise<StealthIdentity> {
  const version = (await readBrowserVersion(target, opts.sameHost ?? !opts.native)) ?? fallbackBrowserVersion();
  return deriveStealthIdentity({
    version,
    ...(opts.profile ? { profile: opts.profile } : {}),
    ...(opts.languages ? { languages: opts.languages } : {}),
    ...(opts.native ? { native: true } : {}),
    ...(opts.userAgent !== undefined ? { userAgent: opts.userAgent } : {}),
    ...(opts.rng ? { rng: opts.rng } : {}),
  });
}

/** The `Emulation.setUserAgentOverride` parameters for an identity. */
export function userAgentOverride(identity: StealthIdentity): Record<string, unknown> {
  return {
    userAgent: identity.userAgent,
    // A plain language list: Chrome derives navigator.languages from it verbatim and
    // adds the q-values itself on the wire (so the header still equals acceptLanguage).
    acceptLanguage: identity.languages.join(","),
    platform: identity.navigatorPlatform,
    ...(identity.chromeLike ? { userAgentMetadata: identity.metadata } : {}),
  };
}

/**
 * A request-header rewriter that makes every Sec-CH-UA* header Chrome sends agree
 * with `identity`. It only touches requests that carry this identity's User-Agent
 * (so a context with a different UA in the same browser is left alone), replaces the
 * hints Chrome chose to send, and adds the three low-entropy hints when Chrome left
 * them off a secure request (workers whose UA was overridden without metadata).
 * Returns null when nothing changes, so the request continues untouched.
 */
export function clientHintRewriter(
  identity: StealthIdentity,
  options: {
    /**
     * Other User-Agents that also belong to this identity and are replaced by its UA:
     * the UA a context was created with before the running browser could be asked
     * (a persistent profile launches before its version is known, so its popups' and
     * workers' first requests would carry that launch UA).
     */
    userAgentAliases?: readonly string[];
  } = {},
): (headers: Record<string, string>, url: string) => Record<string, string> | null {
  if (!identity.chromeLike || identity.native) return () => null;
  const hints = identity.clientHints;
  const lowEntropy = ["sec-ch-ua", "sec-ch-ua-mobile", "sec-ch-ua-platform"];
  const aliases = new Set((options.userAgentAliases ?? []).filter((ua) => ua && ua !== identity.userAgent));
  return (headers, url) => {
    const ua = Object.entries(headers).find(([k]) => k.toLowerCase() === "user-agent")?.[1];
    const alias = ua !== undefined && aliases.has(ua);
    if (ua !== identity.userAgent && !alias) return null;
    let changed = alias;
    const out: Record<string, string> = {};
    const present = new Set<string>();
    for (const [name, value] of Object.entries(headers)) {
      const key = name.toLowerCase();
      const want = hints[key];
      if (key === "user-agent") {
        out[name] = identity.userAgent;
      } else if (want !== undefined) {
        present.add(key);
        if (want !== value) changed = true;
        out[name] = want;
      } else {
        out[name] = value;
      }
    }
    if (isPotentiallyTrustworthy(url)) {
      for (const key of lowEntropy) {
        if (!present.has(key)) {
          out[key] = hints[key]!;
          changed = true;
        }
      }
    }
    return changed ? out : null;
  };
}

/** Origins Chrome sends client hints to: https and the loopback names/addresses. */
function isPotentiallyTrustworthy(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol === "https:" || u.protocol === "wss:") return true;
    const h = u.hostname.replace(/^\[|\]$/g, "");
    return h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127\./.test(h);
  } catch {
    return false;
  }
}

type CdpPageSessionFactory = { newCDPSession?: (page: unknown) => Promise<Sendable & { on?: unknown }> };
interface PageLike {
  isClosed?: () => boolean;
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
}
interface ContextLike extends CdpPageSessionFactory {
  pages?: () => PageLike[];
  on?: (event: "page", listener: (page: PageLike) => void) => unknown;
}

const identityAdopters = new WeakMap<object, (page: PageLike) => Promise<void>>();
const adoptedPages = new WeakMap<object, Promise<void>>();

/**
 * Push the identity into Chrome itself on every page of a Playwright context (current
 * and future): `Emulation.setUserAgentOverride` with full `userAgentMetadata`, so
 * Chrome generates Sec-CH-UA headers and navigator.userAgentData natively from the same
 * values as the UA string. The CDP session is kept for the page's lifetime (the
 * override lives as long as the session). No-op on fakes without newCDPSession and for
 * a native identity (a person's browser). Returns the number of pages adopted now; a
 * page opened later is adopted from the context's "page" event — await
 * {@link stealthIdentityReady} before navigating it.
 */
export async function applyStealthIdentity(context: unknown, identity: StealthIdentity): Promise<number> {
  const ctx = context as ContextLike;
  if (identity.native || !ctx || typeof ctx.newCDPSession !== "function") return 0;
  if (identityAdopters.has(ctx)) return 0;
  const params = userAgentOverride(identity);
  const adopt = (page: PageLike): Promise<void> => {
    const existing = adoptedPages.get(page);
    if (existing) return existing;
    const run = (async () => {
      try {
        const session = await ctx.newCDPSession!(page);
        await session.send("Emulation.setUserAgentOverride", params);
      } catch {
        // The page closed before we adopted it.
      }
    })();
    adoptedPages.set(page, run);
    return run;
  };
  identityAdopters.set(ctx, adopt);
  ctx.on?.("page", (page) => void adopt(page));
  const pages = ctx.pages?.() ?? [];
  await Promise.all(pages.map(adopt));
  return pages.length;
}

/**
 * Resolves once `page` carries the context's identity override (immediately when the
 * context has none). Call right after `context.newPage()`, before the first goto.
 */
export async function stealthIdentityReady(context: unknown, page: unknown): Promise<void> {
  if (!context || typeof context !== "object" || !page || typeof page !== "object") return;
  const adopt = identityAdopters.get(context);
  if (adopt) await adopt(page as PageLike);
}

/** Init-script subset for Puppeteer (whose plugin covers the rest): WebGL, platform, uaData. */
export function puppeteerIdentityScripts(identity: StealthIdentity, mode: StealthPatchMode = stealthPatchMode()): string[] {
  const all = buildStealthScripts(identity.profile, identity, mode);
  // Minimal: the userAgentData backstop only (WebGL and navigator getters were the
  // Puppeteer path's remaining Pixelscan "Navigator" flags in Wave 0).
  if (mode === "minimal") return [all[all.length - 1]!];
  // Indices: 3 = WebGL, 6 = screen/platform/hardware, last = userAgentData.
  return [all[3]!, all[6]!, all[all.length - 1]!];
}

// Defined last: building it reads the identity helpers above at module load.
/**
 * The scripts for the default profile. Kept as a stable exported constant for
 * callers and tests that want one concrete, deterministic fingerprint; the live
 * path (applyStealth) samples a fresh profile per context instead.
 */
export const STEALTH_SCRIPTS: readonly string[] = buildStealthScripts(DEFAULT_FINGERPRINT);
