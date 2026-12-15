/**
 * HYPERCRAWL_HUMANIZE_ESCALATION (Phase 8 C5): how friction raises a host's pacing floor
 * under HYPERCRAWL_HUMANIZE=auto. sticky (the default) sends the host straight to safe on
 * the first incident; stepwise raises the floor one level per incident (fast -> careful ->
 * safe), never below the policy minimum (account-bound, safe-host, full-host, commit).
 */

import { describe, it, expect } from "vitest";
import { loadEnvConfig } from "@hypercrawl/shared";
import { decidePacing, type PacingContext } from "./pacing-auto.js";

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

describe("HYPERCRAWL_HUMANIZE_ESCALATION parsing", () => {
  it("defaults to sticky; stepwise and sticky parse", () => {
    expect(loadEnvConfig({}).values.HYPERCRAWL_HUMANIZE_ESCALATION).toBe("sticky");
    expect(loadEnvConfig({ HYPERCRAWL_HUMANIZE_ESCALATION: "stepwise" }).values.HYPERCRAWL_HUMANIZE_ESCALATION).toBe("stepwise");
    expect(loadEnvConfig({ HYPERCRAWL_HUMANIZE_ESCALATION: "sticky" }).values.HYPERCRAWL_HUMANIZE_ESCALATION).toBe("sticky");
  });

  it("an unknown value is an error and falls back to sticky", () => {
    const cfg = loadEnvConfig({ HYPERCRAWL_HUMANIZE_ESCALATION: "gradual" });
    expect(cfg.values.HYPERCRAWL_HUMANIZE_ESCALATION).toBe("sticky");
    expect(cfg.issues.some((i) => i.name === "HYPERCRAWL_HUMANIZE_ESCALATION" && i.level === "error")).toBe(true);
  });
});

describe("decidePacing: sticky (default) is unchanged", () => {
  it("one incident sends the host straight to safe, with or without escalation set", () => {
    for (const escalation of [undefined, "sticky"] as const) {
      const d = decidePacing(ctx({ friction: ["challenge"], incidents: 1, ...(escalation ? { escalation } : {}) }));
      expect(d.mode).toBe("full");
      expect(d.reason).toContain("challenge");
    }
  });

  it("sticky gives exactly the same choice as no escalation field across contexts", () => {
    const cases: Array<Partial<PacingContext>> = [
      {},
      { commit: true },
      { accountBound: true },
      { accountBound: true, host: "www.linkedin.com" },
      { fullHosts: ["shop.example.test"] },
      { friction: ["rate_limit"], incidents: 3 },
      { friction: ["unverified"], accountBound: true },
    ];
    for (const c of cases) expect(decidePacing(ctx({ ...c, escalation: "sticky" }))).toEqual(decidePacing(ctx(c)));
  });
});

describe("decidePacing: stepwise", () => {
  it("raises the floor one level per incident: fast -> careful -> safe, and stays at safe", () => {
    const at = (incidents: number, friction: PacingContext["friction"] = incidents ? ["challenge"] : []) =>
      decidePacing(ctx({ escalation: "stepwise", friction, incidents, action: "scroll" }));
    expect(at(0).mode).toBe("off");
    expect(at(1).mode).toBe("light");
    expect(at(1).reason).toMatch(/challenge/);
    expect(at(1).reason).toMatch(/1 friction incident/);
    expect(at(2).mode).toBe("full");
    expect(at(2).reason).toMatch(/2 friction incidents/);
    expect(at(5).mode).toBe("full");
  });

  it("counts incidents, not distinct kinds: the same kind twice is two incidents", () => {
    expect(decidePacing(ctx({ escalation: "stepwise", friction: ["challenge"], incidents: 2 })).mode).toBe("full");
  });

  it("without an incident count, distinct friction kinds stand in for it", () => {
    expect(decidePacing(ctx({ escalation: "stepwise", friction: ["challenge"] })).mode).toBe("light");
    expect(decidePacing(ctx({ escalation: "stepwise", friction: ["challenge", "rate_limit"] })).mode).toBe("full");
  });

  it("never goes below the policy minimum", () => {
    // Account-bound page on a safe host: policy is safe, so one incident cannot make it careful.
    const safeAcct = decidePacing(ctx({ escalation: "stepwise", host: "www.linkedin.com", accountBound: true, friction: ["challenge"], incidents: 1 }));
    expect(safeAcct.mode).toBe("full");
    expect(safeAcct.reason).toMatch(/HYPERCRAWL_HUMANIZE_SAFE_HOSTS/);
    // FULL_HOSTS: safe from the start.
    expect(decidePacing(ctx({ escalation: "stepwise", fullHosts: ["shop.example.test"], friction: ["challenge"], incidents: 1 })).mode).toBe("full");
    // Account-bound elsewhere: careful with no friction, careful after one, safe after two.
    expect(decidePacing(ctx({ escalation: "stepwise", accountBound: true })).mode).toBe("light");
    expect(decidePacing(ctx({ escalation: "stepwise", accountBound: true, friction: ["unverified"], incidents: 1 })).mode).toBe("light");
    expect(decidePacing(ctx({ escalation: "stepwise", accountBound: true, friction: ["unverified"], incidents: 2 })).mode).toBe("full");
    // A commit is careful at least, with or without friction.
    expect(decidePacing(ctx({ escalation: "stepwise", commit: true })).mode).toBe("light");
    expect(decidePacing(ctx({ escalation: "stepwise", commit: true, friction: ["challenge"], incidents: 1 })).mode).toBe("light");
  });

  it("with no friction it decides exactly as sticky does", () => {
    const cases: Array<Partial<PacingContext>> = [{}, { commit: true }, { accountBound: true }, { accountBound: true, host: "x.com" }];
    for (const c of cases) expect(decidePacing(ctx({ ...c, escalation: "stepwise" }))).toEqual(decidePacing(ctx(c)));
  });
});
