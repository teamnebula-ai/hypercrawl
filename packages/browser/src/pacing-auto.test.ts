/**
 * HYPERCRAWL_HUMANIZE=auto: the pure per-action decision (decidePacing) and the
 * setting's parsing (auto default, fast / careful / safe aliases, the safe-host list).
 */

import { describe, it, expect } from "vitest";
import { loadEnvConfig } from "@hypercrawl/shared";
import { decidePacing, hostOf, type PacingContext } from "./pacing-auto.js";
import { parseHumanize } from "./pacing.js";

const SAFE = loadEnvConfig({}).values.HYPERCRAWL_HUMANIZE_SAFE_HOSTS;

const ctx = (over: Partial<PacingContext> = {}): PacingContext => ({
  host: "shop.example.test",
  accountBound: false,
  action: "click",
  commit: false,
  friction: [],
  fullHosts: [],
  safeHosts: SAFE,
  ...over,
});

describe("HYPERCRAWL_HUMANIZE=auto parsing", () => {
  it("auto is the default", () => {
    expect(loadEnvConfig({}).values.HYPERCRAWL_HUMANIZE).toBe("auto");
    expect(parseHumanize(undefined)).toBe("auto");
    expect(parseHumanize("  ")).toBe("auto");
    expect(loadEnvConfig({ HYPERCRAWL_HUMANIZE: "AUTO" }).values.HYPERCRAWL_HUMANIZE).toBe("auto");
  });

  it("accepts fast / careful / safe as aliases of off / light / full", () => {
    const cases: Array<[string, string]> = [["fast", "off"], ["careful", "light"], ["safe", "full"], [" Safe ", "full"]];
    for (const [raw, want] of cases) {
      expect(loadEnvConfig({ HYPERCRAWL_HUMANIZE: raw }).values.HYPERCRAWL_HUMANIZE).toBe(want);
      expect(parseHumanize(raw)).toBe(want);
    }
  });

  it("explicit off / light / full and the old flag words still work", () => {
    for (const [raw, want] of [["off", "off"], ["0", "off"], ["light", "light"], ["1", "light"], ["full", "full"]]) {
      expect(loadEnvConfig({ HYPERCRAWL_HUMANIZE: raw }).values.HYPERCRAWL_HUMANIZE).toBe(want);
      expect(parseHumanize(raw)).toBe(want);
    }
  });

  it("an unknown value is an error and falls back to auto", () => {
    const cfg = loadEnvConfig({ HYPERCRAWL_HUMANIZE: "medium" });
    expect(cfg.values.HYPERCRAWL_HUMANIZE).toBe("auto");
    expect(cfg.issues.some((i) => i.name === "HYPERCRAWL_HUMANIZE" && i.level === "error")).toBe(true);
    expect(() => parseHumanize("medium")).toThrow(/auto/);
  });

  it("HYPERCRAWL_HUMANIZE_SAFE_HOSTS defaults to the behaviour-scoring social sites; none clears it", () => {
    expect(SAFE).toEqual(["linkedin.com", "x.com", "twitter.com", "reddit.com", "facebook.com", "instagram.com", "tiktok.com"]);
    expect(loadEnvConfig({ HYPERCRAWL_HUMANIZE_SAFE_HOSTS: "a.test, b.test" }).values.HYPERCRAWL_HUMANIZE_SAFE_HOSTS).toEqual(["a.test", "b.test"]);
    expect(loadEnvConfig({ HYPERCRAWL_HUMANIZE_SAFE_HOSTS: "none" }).values.HYPERCRAWL_HUMANIZE_SAFE_HOSTS).toEqual([]);
  });
});

describe("decidePacing", () => {
  it("fast (off) for anonymous navigation, reading, clicks, scrolls and typing", () => {
    for (const action of ["click", "type", "scroll", "navigate", "key"] as const) {
      const d = decidePacing(ctx({ action }));
      expect(d.mode).toBe("off");
      expect(d.reason).toMatch(/anonymous/);
    }
    // An anonymous page on a safe host is still fast: the safe list is about accounts.
    expect(decidePacing(ctx({ host: "www.reddit.com" })).mode).toBe("off");
  });

  it("careful (light) for a commit action on any host, even when the base is fast", () => {
    const d = decidePacing(ctx({ commit: true }));
    expect(d.mode).toBe("light");
    expect(d.reason).toMatch(/commit/);
    expect(decidePacing(ctx({ commit: true, action: "type" })).mode).toBe("light");
  });

  it("careful (light) for an account-bound page on a host not in the safe list", () => {
    const d = decidePacing(ctx({ accountBound: true }));
    expect(d.mode).toBe("light");
    expect(d.reason).toMatch(/account/);
    expect(decidePacing(ctx({ accountBound: true, commit: true })).mode).toBe("light");
  });

  it("safe (full) for an account-bound page on a safe host (suffix on a label boundary)", () => {
    for (const host of ["www.linkedin.com", "linkedin.com", "x.com", "old.reddit.com", "m.facebook.com"]) {
      const d = decidePacing(ctx({ host, accountBound: true }));
      expect(d.mode).toBe("full");
      expect(d.reason).toMatch(/HYPERCRAWL_HUMANIZE_SAFE_HOSTS/);
    }
    expect(decidePacing(ctx({ host: "notlinkedin.com", accountBound: true })).mode).toBe("light");
    expect(decidePacing(ctx({ host: "linkedin.com.evil.test", accountBound: true })).mode).toBe("light");
    // The list is config: an empty list never escalates an account to full.
    expect(decidePacing(ctx({ host: "www.linkedin.com", accountBound: true, safeHosts: [] })).mode).toBe("light");
  });

  it("safe (full) for any action on a host in HYPERCRAWL_HUMANIZE_FULL_HOSTS, account or not", () => {
    const d = decidePacing(ctx({ host: "app.shop.example.test", fullHosts: ["shop.example.test"], action: "scroll" }));
    expect(d.mode).toBe("full");
    expect(d.reason).toMatch(/HYPERCRAWL_HUMANIZE_FULL_HOSTS/);
  });

  it("safe (full) for any action on a host where friction was seen, naming the friction", () => {
    for (const kind of ["challenge", "rate_limit", "pacing_refused", "unverified"] as const) {
      const d = decidePacing(ctx({ friction: [kind], action: "scroll" }));
      expect(d.mode).toBe("full");
      expect(d.reason).toContain(kind);
    }
  });

  it("is pure and deterministic", () => {
    const c = ctx({ accountBound: true, host: "x.com", commit: true });
    expect(decidePacing(c)).toEqual(decidePacing({ ...c }));
  });

  it("an unknown host (about:blank, unparseable) is decided on the other signals only", () => {
    expect(hostOf("about:blank")).toBe("");
    expect(hostOf("not a url")).toBe("");
    expect(hostOf("https://WWW.LinkedIn.com./feed")).toBe("www.linkedin.com");
    expect(decidePacing(ctx({ host: "" })).mode).toBe("off");
    expect(decidePacing(ctx({ host: "", accountBound: true })).mode).toBe("light");
  });
});
