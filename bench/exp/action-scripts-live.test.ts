/**
 * The live action-script runner (blocked until test accounts exist) keeps the
 * product's guards: no LinkedIn outside the MCP server's profile session, no
 * storage state that carries LinkedIn cookies, the same caps and minimum gap,
 * and a success counts only when the permalink, re-read on a fresh page, shows
 * the posted text.
 */
import { describe, expect, it } from "vitest";
import { checkPermalink, liveRunPlan } from "./action-scripts-live.js";

const X_STATE = { cookies: [{ name: "auth", value: "v", domain: ".x.com", path: "/" }], origins: [] };

describe("live action-script runner", () => {
  it("refuses LinkedIn scripts: LinkedIn acts only in the tenant's profile session, through the MCP server", () => {
    for (const env of [{}, { HYPERCRAWL_LINKEDIN_ACT: "1" }]) {
      expect(() => liveRunPlan(["--script", "linkedin.post", "--storage-state", "s.json"], X_STATE, env)).toThrow(/profile/);
    }
  });

  it("refuses a storage state that carries LinkedIn cookies, and any base outside the script's site", () => {
    const li = { cookies: [{ name: "li_at", value: "v", domain: ".linkedin.com", path: "/" }], origins: [] };
    expect(() => liveRunPlan(["--script", "x.post", "--storage-state", "s.json"], li, {})).toThrow(/profile/);
    expect(() => liveRunPlan(["--script", "x.post", "--storage-state", "s.json", "--base", "https://www.linkedin.com"], X_STATE, {})).toThrow();
  });

  it("paces confirm runs with the product's cap and minimum gap", async () => {
    const plan = liveRunPlan(["--script", "x.post", "--storage-state", "s.json", "--confirm", "--runs", "3"], X_STATE, {});
    expect(plan).toMatchObject({ scriptId: "x.post", base: "https://x.com", runs: 3, confirm: true, limits: { dailyCap: 20, minGapMs: 60_000 } });
    const ctx = { scriptId: "x.post", scriptVersion: 1, intent: "post" as const, scope: "live", stepId: "post", host: "x.com", url: "https://x.com/home" };
    expect((await plan.policy.beforeIrreversible(ctx)).allow).toBe(true);
    expect((await plan.policy.beforeIrreversible(ctx)).allow).toBe(false);
  });

  it("a permalink counts only if a fresh page at that URL shows the posted text", async () => {
    const pages: Record<string, string> = { "https://x.com/me/status/1": "<article><p>hello world</p></article>" };
    const open = async (url: string) => ({ url, text: pages[url] ?? "" });
    expect(await checkPermalink(open, "https://x.com/me/status/1", ["hello world"])).toEqual({ ok: true });
    expect((await checkPermalink(open, "https://x.com/me/status/2", ["hello world"])).ok).toBe(false);
    const moved = async (url: string) => ({ url: "https://x.com/login", text: "hello world" });
    expect((await checkPermalink(moved, "https://x.com/me/status/1", ["hello world"])).ok).toBe(false);
  });
});
