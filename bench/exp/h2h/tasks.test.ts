import { describe, expect, it } from "vitest";
import type { ExpGold } from "../types.js";
import { actionTasks, selectReadTasks, workflowTasks } from "./tasks.js";

const STRATA = ["article", "challenge", "docs", "job", "listing", "product", "spa"] as const;

function gold(n: number): ExpGold[] {
  const out: ExpGold[] = [];
  for (let i = 0; i < n; i++) {
    const stratum = STRATA[i % STRATA.length]!;
    out.push({
      pageId: `${stratum}-${i}`,
      url: `https://h${i}.example.test/p/${i}`,
      split: "dev",
      stratum,
      labelledHash: "x",
      read: { key: ["a", "b", "c"] },
      data: { needle: `needle ${i}`, expectSuccess: true },
      status: { read: "agreed", data: "agreed" },
      labellers: [],
    });
  }
  return out;
}

describe("selectReadTasks", () => {
  it("takes 30 dev pages, at least 4 per page class, one per host, deterministically", () => {
    const g = gold(140);
    const a = selectReadTasks(g);
    expect(a).toHaveLength(30);
    expect(new Set(a.map((t) => t.host)).size).toBe(30);
    const per: Record<string, number> = {};
    for (const t of a) per[t.stratum] = (per[t.stratum] ?? 0) + 1;
    for (const s of STRATA) expect(per[s]).toBeGreaterThanOrEqual(4);
    expect(selectReadTasks(g).map((t) => t.id)).toEqual(a.map((t) => t.id));
    expect(a[0]!.needle).toMatch(/^needle /);
  });

  it("refuses holdout pages and skips pages with no scorable task", () => {
    const g = gold(140);
    g[0]!.split = "holdout";
    expect(() => selectReadTasks(g)).toThrow(/holdout/);
    const h = gold(140);
    h[0]!.status = { read: "excluded:x", data: "excluded:x" };
    expect(selectReadTasks(h).some((t) => t.goldPageId === h[0]!.pageId)).toBe(false);
  });

  it("a second page from a host already taken is skipped", () => {
    const g = gold(140).map((p, i) => (i < 14 ? { ...p, url: `https://same.example.test/p/${i}` } : p));
    const a = selectReadTasks(g);
    expect(a.filter((t) => t.host === "same.example.test")).toHaveLength(1);
  });
});

describe("action and workflow tasks", () => {
  it("15 action tasks over the fixture scripts and variants", () => {
    const a = actionTasks();
    expect(a).toHaveLength(15);
    expect(new Set(a.map((t) => t.id)).size).toBe(15);
    expect(a.filter((t) => t.variant === "minor")).toHaveLength(5);
    expect(a.filter((t) => t.variant === "major").every((t) => t.expect === "needs_reauthoring")).toBe(true);
    expect(a.find((t) => t.variant === "logged_out")?.expect).toBe("logged_out");
    expect(new Set(a.map((t) => t.scriptId))).toEqual(
      new Set(["x.post", "x.reply", "linkedin.post", "reddit.comment", "reddit.post", "form.contact", "login.check"]),
    );
  });

  it("5 workflows, one of them marketing, each ending in an act on a fixture", () => {
    const w = workflowTasks();
    expect(w).toHaveLength(5);
    expect(w.map((t) => t.id)).toContain("wf.marketing");
    for (const t of w) expect(t.act.scriptId || t.act.apply).toBeTruthy();
    expect(w.filter((t) => t.template).map((t) => t.template).sort()).toEqual(["niche_top_posts_to_post", "site_records"]);
  });
});
