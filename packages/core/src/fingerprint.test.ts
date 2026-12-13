import { describe, it, expect } from "vitest";
import {
  FINGERPRINT_PROFILES,
  DEFAULT_FINGERPRINT,
  profilesFor,
  sampleFingerprint,
  type FingerprintProfile,
} from "./fingerprint.js";

describe("FINGERPRINT_PROFILES", () => {
  it("has several profiles, each with every field populated", () => {
    expect(FINGERPRINT_PROFILES.length).toBeGreaterThanOrEqual(3);
    for (const p of FINGERPRINT_PROFILES) {
      expect(p.platform).toBeTruthy();
      expect(p.webglVendor).toBeTruthy();
      expect(p.webglRenderer).toBeTruthy();
      expect(p.screen.width).toBeGreaterThan(0);
      expect(p.screen.availWidth).toBeLessThanOrEqual(p.screen.width);
      expect(p.screen.availHeight).toBeLessThanOrEqual(p.screen.height);
      expect(p.hardwareConcurrency).toBeGreaterThanOrEqual(2);
      expect(p.deviceMemory).toBeGreaterThanOrEqual(4);
      expect(p.languages[0]).toBe("en-US");
    }
  });

  it("is internally consistent: a Windows platform never advertises an Apple GPU", () => {
    for (const p of FINGERPRINT_PROFILES) {
      if (p.platform.startsWith("Win")) {
        expect(p.webglRenderer).not.toMatch(/Apple|Metal/i);
      }
      if (p.platform === "MacIntel") {
        // Mac GPUs are Apple or Intel-integrated, never a Direct3D/D3D11 string.
        expect(p.webglRenderer).not.toMatch(/Direct3D|D3D11/i);
      }
    }
  });
});

describe("sampleFingerprint", () => {
  it("returns a profile from the pool", () => {
    const p = sampleFingerprint(() => 0.5);
    expect(FINGERPRINT_PROFILES).toContain(p);
  });

  it("maps rng 0 to the first profile and near-1 to the last", () => {
    expect(sampleFingerprint(() => 0)).toBe(FINGERPRINT_PROFILES[0]);
    expect(sampleFingerprint(() => 0.999)).toBe(
      FINGERPRINT_PROFILES[FINGERPRINT_PROFILES.length - 1]
    );
  });

  it("varies across draws (a fleet of distinct machines, not one repeated)", () => {
    const seen = new Set<FingerprintProfile>();
    // Sweep rng across [0,1) so every bucket is hit.
    for (let i = 0; i < FINGERPRINT_PROFILES.length; i++) {
      seen.add(sampleFingerprint(() => (i + 0.5) / FINGERPRINT_PROFILES.length));
    }
    expect(seen.size).toBe(FINGERPRINT_PROFILES.length);
  });

  it("never returns out of bounds even for rng at the boundary", () => {
    expect(FINGERPRINT_PROFILES).toContain(sampleFingerprint(() => 0.9999999));
    expect(FINGERPRINT_PROFILES).toContain(sampleFingerprint(() => 0));
  });
});

describe("DEFAULT_FINGERPRINT", () => {
  it("is one of the pool profiles", () => {
    expect(FINGERPRINT_PROFILES).toContain(DEFAULT_FINGERPRINT);
  });
});

describe("profile filtering (OS/CPU of the real browser)", () => {
  it("every profile's GPU fits its OS and CPU", () => {
    for (const p of FINGERPRINT_PROFILES) {
      if (/Apple/.test(p.webglRenderer)) expect([p.os, p.architecture]).toEqual(["macOS", "arm"]);
      if (/Direct3D|D3D11/.test(p.webglRenderer)) expect(p.os).toBe("Windows");
      if (p.os === "Linux") expect(p.platform).toBe("Linux x86_64");
      expect(p.platformVersion).toMatch(/^\d+\.\d+\.\d+$/);
    }
  });

  it("samples only profiles of the requested OS and architecture", () => {
    for (const os of ["macOS", "Windows", "Linux"] as const) {
      expect(profilesFor({ os }).length).toBeGreaterThan(0);
      for (let r = 0; r < 1; r += 0.1) expect(sampleFingerprint(() => r, { os }).os).toBe(os);
    }
    for (let r = 0; r < 1; r += 0.1) expect(sampleFingerprint(() => r, { os: "macOS", architecture: "arm" }).architecture).toBe("arm");
  });

  it("relaxes the architecture before the OS when nothing matches both", () => {
    expect(sampleFingerprint(() => 0, { os: "Linux", architecture: "arm" }).os).toBe("Linux");
  });
});
