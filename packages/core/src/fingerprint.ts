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

/** Operating system families, named as `Sec-CH-UA-Platform` names them. */
export type FingerprintOs = "macOS" | "Windows" | "Linux";
/** CPU architecture as `Sec-CH-UA-Arch` reports it. */
export type FingerprintArch = "arm" | "x86";

export interface FingerprintProfile {
  /** Operating system; must match the real browser's (see stealth.ts deriveStealthIdentity). */
  os: FingerprintOs;
  /** CPU architecture; must agree with the GPU (Apple GPUs are arm, Intel/AMD/NVIDIA x86). */
  architecture: FingerprintArch;
  /** `Sec-CH-UA-Platform-Version` / getHighEntropyValues().platformVersion. */
  platformVersion: string;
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
    os: "macOS",
    architecture: "arm",
    platformVersion: "15.5.0",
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
    os: "macOS",
    architecture: "x86",
    platformVersion: "14.7.6",
    platform: "MacIntel",
    webglVendor: "Google Inc. (Intel)",
    webglRenderer: "ANGLE (Intel, Intel(R) Iris(TM) Plus Graphics OpenGL Engine, OpenGL 4.1)",
    screen: { width: 1440, height: 900, availWidth: 1440, availHeight: 860 },
    hardwareConcurrency: 8,
    deviceMemory: 8,
    languages: ["en-US", "en"],
  },
  {
    // NVIDIA desktop, Windows 11
    os: "Windows",
    architecture: "x86",
    platformVersion: "15.0.0",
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
    // AMD desktop, Windows 11
    os: "Windows",
    architecture: "x86",
    platformVersion: "19.0.0",
    platform: "Win32",
    webglVendor: "Google Inc. (AMD)",
    webglRenderer: "ANGLE (AMD, AMD Radeon RX 6700 XT Direct3D11 vs_5_0 ps_5_0, D3D11)",
    screen: { width: 2560, height: 1440, availWidth: 2560, availHeight: 1400 },
    hardwareConcurrency: 16,
    deviceMemory: 16,
    languages: ["en-US", "en"],
  },
  {
    // Intel integrated laptop, Windows 10
    os: "Windows",
    architecture: "x86",
    platformVersion: "10.0.0",
    platform: "Win32",
    webglVendor: "Google Inc. (Intel)",
    webglRenderer: "ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)",
    screen: { width: 1366, height: 768, availWidth: 1366, availHeight: 728 },
    hardwareConcurrency: 4,
    deviceMemory: 8,
    languages: ["en-US", "en"],
  },
  {
    // Apple Silicon MacBook Air 13"
    os: "macOS",
    architecture: "arm",
    platformVersion: "15.6.1",
    platform: "MacIntel",
    webglVendor: "Google Inc. (Apple)",
    webglRenderer: "ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)",
    screen: { width: 1440, height: 900, availWidth: 1440, availHeight: 875 },
    hardwareConcurrency: 8,
    deviceMemory: 8,
    languages: ["en-US", "en"],
  },
  {
    // Intel integrated desktop, Linux (Mesa)
    os: "Linux",
    architecture: "x86",
    platformVersion: "6.8.0",
    platform: "Linux x86_64",
    webglVendor: "Google Inc. (Intel)",
    webglRenderer: "ANGLE (Intel, Mesa Intel(R) UHD Graphics 630 (CFL GT2), OpenGL 4.6)",
    screen: { width: 1920, height: 1080, availWidth: 1920, availHeight: 1053 },
    hardwareConcurrency: 8,
    deviceMemory: 8,
    languages: ["en-US", "en"],
  },
  {
    // NVIDIA desktop, Linux
    os: "Linux",
    architecture: "x86",
    platformVersion: "6.5.0",
    platform: "Linux x86_64",
    webglVendor: "Google Inc. (NVIDIA Corporation)",
    webglRenderer: "ANGLE (NVIDIA Corporation, NVIDIA GeForce GTX 1660/PCIe/SSE2, OpenGL 4.5.0)",
    screen: { width: 2560, height: 1440, availWidth: 2560, availHeight: 1413 },
    hardwareConcurrency: 12,
    deviceMemory: 16,
    languages: ["en-US", "en"],
  },
];

/** The default profile used where a fixed, deterministic fingerprint is wanted. */
export const DEFAULT_FINGERPRINT: FingerprintProfile = FINGERPRINT_PROFILES[0]!;

/** Which profile constraints a sample must meet; unset fields match anything. */
export interface FingerprintFilter {
  os?: FingerprintOs;
  architecture?: FingerprintArch;
}

/** The profiles that fit `filter`, or the whole pool when none does. */
export function profilesFor(filter: FingerprintFilter = {}): readonly FingerprintProfile[] {
  const byOs = FINGERPRINT_PROFILES.filter((p) => !filter.os || p.os === filter.os);
  const byArch = byOs.filter((p) => !filter.architecture || p.architecture === filter.architecture);
  if (byArch.length) return byArch;
  return byOs.length ? byOs : FINGERPRINT_PROFILES;
}

/**
 * Pick a profile from the pool. `rng` defaults to Math.random; inject a
 * deterministic one in tests. Rotating per browser context is what turns a fleet
 * of "identical" sessions into a fleet of distinct machines. `filter` keeps the
 * draw on the real browser's OS and CPU, so a macOS browser (whose fonts, codecs and
 * UA token say macOS) never claims a Windows GPU.
 */
export function sampleFingerprint(rng: () => number = Math.random, filter: FingerprintFilter = {}): FingerprintProfile {
  const pool = profilesFor(filter);
  const i = Math.floor(rng() * pool.length);
  const bounded = Math.min(Math.max(i, 0), pool.length - 1);
  return pool[bounded]!;
}
