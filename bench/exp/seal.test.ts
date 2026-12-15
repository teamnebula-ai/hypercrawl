import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { entryHoldout, expRoot, holdoutDir, holdoutNameOf, isHoldoutPath, openHoldout } from "./seal.js";

function tmpLedger(): string {
  return join(mkdtempSync(join(tmpdir(), "seal-")), "holdout-ledger.json");
}

describe("seal: data root", () => {
  it("defaults to ~/Stash/hypercrawl-exp and honours HYPERCRAWL_EXP_DIR", () => {
    expect(expRoot({ HOME: "/fixture/x" })).toBe("/fixture/x/Stash/hypercrawl-exp");
    expect(expRoot({ HYPERCRAWL_EXP_DIR: "/data/exp" })).toBe("/data/exp");
    expect(holdoutDir({ HYPERCRAWL_EXP_DIR: "/data/exp" })).toBe("/data/exp/holdout");
  });
});

describe("seal: openHoldout", () => {
  it("throws without HYPERCRAWL_EXP_HOLDOUT=1 and writes nothing", () => {
    const ledgerPath = tmpLedger();
    expect(() => openHoldout("score", { env: {}, ledgerPath, gitSha: "abc" })).toThrow(/HYPERCRAWL_EXP_HOLDOUT/);
    expect(() => openHoldout("score", { env: { HYPERCRAWL_EXP_HOLDOUT: "0" }, ledgerPath, gitSha: "abc" })).toThrow();
    expect(existsSync(ledgerPath)).toBe(false);
  });

  it("creates the ledger and appends one entry per call", () => {
    const ledgerPath = tmpLedger();
    const env = { HYPERCRAWL_EXP_HOLDOUT: "1" };
    const now = () => new Date("2026-12-13T10:00:00.000Z");
    openHoldout("first look", { env, ledgerPath, gitSha: "deadbeef", now });
    openHoldout("second", { env, ledgerPath, gitSha: "cafe", now });
    const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
    expect(ledger).toEqual([
      { at: "2026-12-13T10:00:00.000Z", gitSha: "deadbeef", purpose: "first look", user: "exp", holdout: "unknown" },
      { at: "2026-12-13T10:00:00.000Z", gitSha: "cafe", purpose: "second", user: "exp", holdout: "unknown" },
    ]);
  });

  it("preserves existing ledger entries", () => {
    const ledgerPath = tmpLedger();
    writeFileSync(ledgerPath, JSON.stringify([{ at: "x", gitSha: "y", purpose: "z", user: "exp" }]));
    openHoldout("p", { env: { HYPERCRAWL_EXP_HOLDOUT: "1" }, ledgerPath, gitSha: "s" });
    expect(JSON.parse(readFileSync(ledgerPath, "utf8"))).toHaveLength(2);
  });

  it("refuses to overwrite a corrupt ledger", () => {
    const ledgerPath = tmpLedger();
    writeFileSync(ledgerPath, "{not json");
    expect(() => openHoldout("p", { env: { HYPERCRAWL_EXP_HOLDOUT: "1" }, ledgerPath, gitSha: "s" })).toThrow();
    expect(readFileSync(ledgerPath, "utf8")).toBe("{not json");
  });
});

describe("seal: ledger purpose is path-redacted", () => {
  it("replaces the data root and the home directory so no local path is committed", () => {
    const ledgerPath = tmpLedger();
    const env = { HYPERCRAWL_EXP_HOLDOUT: "1", HOME: "/fixture/someone", HYPERCRAWL_EXP_DIR: "/fixture/someone/data/exp" };
    const e = openHoldout("analyze /fixture/someone/data/exp/holdout/live vs /fixture/someone/other", { env, ledgerPath, gitSha: "abc" });
    expect(e.purpose).toBe("analyze $EXP/holdout/live vs ~/other");
    expect(readFileSync(ledgerPath, "utf8")).not.toContain("/fixture/someone");
  });
});

describe("seal: several holdouts", () => {
  it("holdoutDir names a holdout set; the default stays the original holdout", () => {
    const env = { HYPERCRAWL_EXP_DIR: "/data/exp" };
    expect(holdoutDir(env)).toBe("/data/exp/holdout");
    expect(holdoutDir(env, "holdout2")).toBe("/data/exp/holdout2");
    expect(() => holdoutDir(env, "dev")).toThrow();
  });

  it("holdoutNameOf / isHoldoutPath find the holdout set a path belongs to", () => {
    expect(holdoutNameOf("/data/exp/holdout/gold.json")).toBe("holdout");
    expect(holdoutNameOf("/data/exp/holdout2/live/round-1.jsonl")).toBe("holdout2");
    expect(holdoutNameOf("analyze $EXP/holdout2/live")).toBe("holdout2");
    expect(holdoutNameOf("/data/exp/dev/gold.json")).toBeNull();
    expect(holdoutNameOf("/data/exp/holdouts/x")).toBeNull();
    expect(isHoldoutPath("/d/holdout2/gold.json")).toBe(true);
    expect(isHoldoutPath("/d/holdout/gold.json")).toBe(true);
    expect(isHoldoutPath("/d/dev/gold.json")).toBe(false);
  });

  it("each ledger entry records which holdout it opened", () => {
    const ledgerPath = tmpLedger();
    const env = { HYPERCRAWL_EXP_HOLDOUT: "1", HYPERCRAWL_EXP_DIR: "/data/exp" };
    expect(openHoldout("analyze /data/exp/holdout2/live", { env, ledgerPath, gitSha: "a" }).holdout).toBe("holdout2");
    expect(openHoldout("gate x vs y", { env, ledgerPath, gitSha: "a", holdout: "holdout2" }).holdout).toBe("holdout2");
    expect(openHoldout("analyze /data/exp/holdout/live", { env, ledgerPath, gitSha: "a" }).holdout).toBe("holdout");
    const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
    expect(ledger.map((e: { holdout: string }) => e.holdout)).toEqual(["holdout2", "holdout2", "holdout"]);
  });

  it("opening holdout2 is sealed by the same switch", () => {
    const ledgerPath = tmpLedger();
    expect(() => openHoldout("p", { env: {}, ledgerPath, gitSha: "a", holdout: "holdout2" })).toThrow(/HYPERCRAWL_EXP_HOLDOUT/);
    expect(existsSync(ledgerPath)).toBe(false);
  });

  it("entries written before several holdouts existed belong to the original holdout", () => {
    expect(entryHoldout({ at: "x", gitSha: "y", purpose: "analyze $EXP/holdout/live", user: "exp" })).toBe("holdout");
    expect(entryHoldout({ at: "x", gitSha: "y", purpose: "z", user: "exp", holdout: "holdout2" })).toBe("holdout2");
  });
});
