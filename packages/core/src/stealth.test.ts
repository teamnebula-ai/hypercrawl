import { describe, it, expect, vi } from "vitest";
import {
  STEALTH_SCRIPTS,
  buildStealthScripts,
  stealthEnabled,
  applyStealth,
  applyEvalShim,
  type InitScriptTarget,
} from "./stealth.js";
import { FINGERPRINT_PROFILES } from "./fingerprint.js";

describe("STEALTH_SCRIPTS", () => {
  it("is a non-empty list of JS snippet strings", () => {
    expect(STEALTH_SCRIPTS.length).toBeGreaterThan(0);
    for (const s of STEALTH_SCRIPTS) expect(typeof s).toBe("string");
  });

  it("masks the webdriver flag (the primary headless tell)", () => {
    expect(STEALTH_SCRIPTS.join("\n")).toContain("navigator, 'webdriver'");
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
    const joined = buildStealthScripts(win).join("\n");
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
    const a = buildStealthScripts(FINGERPRINT_PROFILES[0]!).join("\n");
    const b = buildStealthScripts(FINGERPRINT_PROFILES[2]!).join("\n");
    expect(a).not.toBe(b);
  });

  it("keeps the webdriver mask first and profile-independent", () => {
    const first0 = buildStealthScripts(FINGERPRINT_PROFILES[0]!)[0]!;
    const first3 = buildStealthScripts(FINGERPRINT_PROFILES[3]!)[0]!;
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
    await applyStealth(target, true, {}, () => 0); // -> profile[0]
    expect(scripts.join("\n")).toContain(FINGERPRINT_PROFILES[0]!.webglRenderer);
  });

  it("gives two contexts different fingerprints (per-session variation)", async () => {
    const grab = async (rng: () => number): Promise<string> => {
      const s: string[] = [];
      await applyStealth({ addInitScript: async (x: string) => void s.push(x) }, true, {}, rng);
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
