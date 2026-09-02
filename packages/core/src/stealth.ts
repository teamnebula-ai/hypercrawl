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
 * Apply with `context.addInitScript(...)` so it covers every page in the context and
 * runs before any site JS. Gated by the `stealth` option / `HYPERCRAWL_STEALTH` env,
 * default ON — turn it off with `stealth: false` or `HYPERCRAWL_STEALTH=0`.
 */

import {
  DEFAULT_FINGERPRINT,
  sampleFingerprint,
  type FingerprintProfile,
} from "./fingerprint.js";

/**
 * Build the stealth init scripts for one fingerprint profile. Script order is
 * stable and the first entry (the webdriver mask) is profile-independent, so the
 * script count never varies with the profile. Each entry runs once per page, in
 * page context, before the site's own scripts.
 */
export function buildStealthScripts(profile: FingerprintProfile): string[] {
  const langs = JSON.stringify(profile.languages);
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
  ];
}

/**
 * The scripts for the default profile. Kept as a stable exported constant for
 * callers and tests that want one concrete, deterministic fingerprint; the live
 * path (applyStealth) samples a fresh profile per context instead.
 */
export const STEALTH_SCRIPTS: readonly string[] = buildStealthScripts(DEFAULT_FINGERPRINT);

/** Minimal surface for injecting init scripts (Playwright's BrowserContext satisfies it). */
export interface InitScriptTarget {
  addInitScript(script: string): Promise<void> | void;
}

// Contexts that already got these init scripts registered. A CDP-attached browser
// reuses its existing default context across repeated `withDrivablePage` calls (it's
// the person's real profile, never closed) — re-registering the same
// `Object.defineProperty` scripts on it throws `TypeError: Cannot redefine property`
// on every subsequent page, including tabs the person opens themselves. Freshly
// created contexts are new objects each time, so this is a no-op for them.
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
): Promise<number> {
  if (!stealthEnabled(option, env)) return 0;
  if (!target || typeof target.addInitScript !== "function") return 0;
  if (stealthAppliedTargets.has(target)) return 0;
  const scripts = buildStealthScripts(sampleFingerprint(rng));
  let n = 0;
  for (const script of scripts) {
    await target.addInitScript(script);
    n++;
  }
  stealthAppliedTargets.add(target);
  return n;
}
