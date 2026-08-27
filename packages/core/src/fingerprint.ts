/**
 * Browser fingerprint profiles — a small pool of realistic, internally
 * CONSISTENT desktop identities that the stealth layer rotates per browser
 * context.
 *
 * Why this exists: the stealth scripts already spoof WebGL, screen, hardware,
 * and WebRTC — but with FIXED constants (always "Intel Inc.", always 1920x1080,
 * always 8 cores). A constant fingerprint across every context is itself a
 * linkage signal: every "distinct" session, and every pooled account, presents
 * an identical device. Sampling a profile per context makes sessions look like
 * different machines, which is the property Apify's fingerprint-suite provides
 * and the prerequisite the account-pool design calls out.
 *
 * Consistency is the point: each profile pairs a platform with a GPU, screen,
 * and core/memory count that actually occur together (a Win32 box never
 * advertises an Apple GPU), so no single field contradicts another.
 */

export interface FingerprintProfile {
  /** navigator.platform */
  platform: string;
  /** UNMASKED_VENDOR_WEBGL (param 37445) */
  webglVendor: string;
  /** UNMASKED_RENDERER_WEBGL (param 37446) */
  webglRenderer: string;
  screen: { width: number; height: number; availWidth: number; availHeight: number };
  hardwareConcurrency: number;
  deviceMemory: number;
  languages: string[];
}

/**
 * The rotation pool. Each entry is a coherent real-world desktop configuration.
 * Kept small and hand-curated (not generated) so every combination is plausible;
 * grow it as needed rather than widening any single field independently.
 */
export const FINGERPRINT_PROFILES: readonly FingerprintProfile[] = [
  {
    // Apple Silicon MacBook Pro 14"
    platform: "MacIntel",
    webglVendor: "Google Inc. (Apple)",
    webglRenderer: "ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)",
    screen: { width: 1512, height: 982, availWidth: 1512, availHeight: 944 },
    hardwareConcurrency: 8,
    deviceMemory: 8,
    languages: ["en-US", "en"],
  },
  {
    // Intel MacBook Pro 13"
    platform: "MacIntel",
    webglVendor: "Google Inc. (Intel)",
    webglRenderer: "ANGLE (Intel, Intel(R) Iris(TM) Plus Graphics OpenGL Engine, OpenGL 4.1)",
    screen: { width: 1440, height: 900, availWidth: 1440, availHeight: 860 },
    hardwareConcurrency: 8,
    deviceMemory: 8,
    languages: ["en-US", "en"],
  },
  {
    // NVIDIA desktop, Windows
    platform: "Win32",
    webglVendor: "Google Inc. (NVIDIA)",
    webglRenderer:
      "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)",
    screen: { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040 },
    hardwareConcurrency: 12,
    deviceMemory: 16,
    languages: ["en-US", "en"],
  },
  {
    // AMD desktop, Windows
    platform: "Win32",
    webglVendor: "Google Inc. (AMD)",
    webglRenderer: "ANGLE (AMD, AMD Radeon RX 6700 XT Direct3D11 vs_5_0 ps_5_0, D3D11)",
    screen: { width: 2560, height: 1440, availWidth: 2560, availHeight: 1400 },
    hardwareConcurrency: 16,
    deviceMemory: 16,
    languages: ["en-US", "en"],
  },
  {
    // Intel integrated laptop, Windows
    platform: "Win32",
    webglVendor: "Google Inc. (Intel)",
    webglRenderer: "ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)",
    screen: { width: 1366, height: 768, availWidth: 1366, availHeight: 728 },
    hardwareConcurrency: 4,
    deviceMemory: 8,
    languages: ["en-US", "en"],
  },
];

/** The default profile used where a fixed, deterministic fingerprint is wanted. */
export const DEFAULT_FINGERPRINT: FingerprintProfile = FINGERPRINT_PROFILES[0]!;

/**
 * Pick a profile from the pool. `rng` defaults to Math.random; inject a
 * deterministic one in tests. Rotating per browser context is what turns a fleet
 * of "identical" sessions into a fleet of distinct machines.
 */
export function sampleFingerprint(rng: () => number = Math.random): FingerprintProfile {
  const i = Math.floor(rng() * FINGERPRINT_PROFILES.length);
  const bounded = Math.min(Math.max(i, 0), FINGERPRINT_PROFILES.length - 1);
  return FINGERPRINT_PROFILES[bounded]!;
}
