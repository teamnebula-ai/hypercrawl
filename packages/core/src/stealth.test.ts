import { describe, it, expect, vi } from "vitest";
import { STEALTH_SCRIPTS, stealthEnabled, applyStealth, type InitScriptTarget } from "./stealth.js";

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

describe("applyStealth", () => {
  it("injects every script via addInitScript when enabled", async () => {
    const target = { addInitScript: vi.fn().mockResolvedValue(undefined) };
    const n = await applyStealth(target, true, {});
    expect(n).toBe(STEALTH_SCRIPTS.length);
    expect(target.addInitScript).toHaveBeenCalledTimes(STEALTH_SCRIPTS.length);
    expect(target.addInitScript).toHaveBeenCalledWith(STEALTH_SCRIPTS[0]);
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
