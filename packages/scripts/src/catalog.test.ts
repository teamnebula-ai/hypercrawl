/**
 * Authored scripts are versioned (Phase 8 C3). The catalog keeps every version of a
 * script: authoring the same script again changes nothing, a changed script becomes a
 * new version, a healed run is written back as a new version (fallback locator
 * promoted, page fingerprint refreshed) and the earlier version stays so it can be
 * rolled back.
 */
import { describe, expect, it } from "vitest";
import { ScriptSchema, type Script } from "./schema.js";
import { runScript } from "./runtime.js";
import { InMemoryIdempotencyStore } from "./idempotency.js";
import { InMemoryScriptCatalog } from "./scripts/library.js";
import { healScript, rollbackScript, saveScriptVersion } from "./catalog.js";
import { FakeSite, composeHtml } from "./__fixtures__/fake-site.js";
import { postScript } from "./__fixtures__/post-script.js";

const v1: Script = ScriptSchema.parse(postScript());

describe("InMemoryScriptCatalog versions", () => {
  it("get returns the latest version and every version stays readable", async () => {
    const c = new InMemoryScriptCatalog();
    await c.put(v1);
    await c.put({ ...v1, version: 2, description: "second" });
    expect((await c.get(v1.id))?.version).toBe(2);
    expect(await c.versions(v1.id)).toEqual([1, 2]);
    expect((await c.getVersion(v1.id, 1))?.description).toBe(v1.description);
    expect(await c.getVersion(v1.id, 9)).toBeUndefined();
    expect(await c.ids()).toEqual([v1.id]);
  });
});

describe("saveScriptVersion", () => {
  it("stores a new script at its own version, and the same content again is not a new version", async () => {
    const c = new InMemoryScriptCatalog();
    expect((await saveScriptVersion(c, v1)).version).toBe(1);
    expect((await saveScriptVersion(c, v1)).version).toBe(1);
    expect(await c.versions(v1.id)).toEqual([1]);
  });

  it("changed content becomes the next version and keeps the previous one", async () => {
    const c = new InMemoryScriptCatalog();
    await saveScriptVersion(c, v1);
    const changed = ScriptSchema.parse(postScript({ authoredHtml: composeHtml("healable") }));
    const saved = await saveScriptVersion(c, changed);
    expect(saved.version).toBe(2);
    expect(await c.versions(v1.id)).toEqual([1, 2]);
    expect((await c.getVersion(v1.id, 1))?.pages[0]?.fingerprint).toEqual(v1.pages[0]?.fingerprint);
  });
});

describe("runtime page observation", () => {
  it("onPageChecked receives the HTML of each page whose structure was checked", async () => {
    const seen: Array<[string, string]> = [];
    const site = new FakeSite();
    await runScript(v1, { text: "observe" }, { driver: site, mode: "dry_run", onPageChecked: (pageId, html) => void seen.push([pageId, html]) });
    expect(seen.map(([id]) => id)).toEqual(["compose"]);
    expect(seen[0]![1]).toContain('id="compose-form"');
  });
});

describe("healScript", () => {
  async function healedRun() {
    const site = new FakeSite({ variant: "healable" });
    const pages = new Map<string, string>();
    const r = await runScript(v1, { text: "heal me" }, {
      driver: site, mode: "confirm", store: new InMemoryIdempotencyStore(), onPageChecked: (id, html) => void pages.set(id, html),
    });
    return { site, r, pages };
  }

  it("a run on matching structure and primary locators heals nothing", async () => {
    const site = new FakeSite();
    const pages = new Map<string, string>();
    const r = await runScript(v1, { text: "plain" }, { driver: site, mode: "confirm", store: new InMemoryIdempotencyStore(), onPageChecked: (id, html) => void pages.set(id, html) });
    expect(r.status).toBe("succeeded");
    expect(healScript(v1, r, pages)).toBeNull();
  });

  it("a healed run gives the next version: the matched fallback becomes primary and the page fingerprint is refreshed", async () => {
    const { r, pages } = await healedRun();
    expect(r.status).toBe("succeeded");
    const healed = healScript(v1, r, pages);
    expect(healed).not.toBeNull();
    expect(healed!.version).toBe(2);
    const submit = healed!.steps.find((s) => s.id === "submit") as Extract<Script["steps"][number], { kind: "click" }>;
    expect(submit.target[0]).toEqual({ by: "text", text: "Publish", exact: true });
    expect(submit.target).toHaveLength(3);
    expect(healed!.pages[0]!.fingerprint).not.toEqual(v1.pages[0]!.fingerprint);
    // The original is untouched.
    expect((v1.steps.find((s) => s.id === "submit") as typeof submit).target[0]).toMatchObject({ by: "role" });
  });

  it("the healed version runs on the changed page with its primary locators and needs no further heal", async () => {
    const { site, r, pages } = await healedRun();
    const healed = healScript(v1, r, pages)!;
    const again = await runScript(healed, { text: "after heal" }, { driver: site, mode: "confirm", store: new InMemoryIdempotencyStore() });
    expect(again.status, JSON.stringify(again)).toBe("succeeded");
    expect(again.structure[0]).toMatchObject({ pageId: "compose", decision: "reuse" });
    expect(again.healed).toBe(false);
    expect(again.steps.find((s) => s.stepId === "submit")).toMatchObject({ locatorIndex: 0 });
  });

  it("saving the healed script keeps the old version, which can be rolled back to as a new version", async () => {
    const c = new InMemoryScriptCatalog();
    await saveScriptVersion(c, v1);
    const { r, pages } = await healedRun();
    const saved = await saveScriptVersion(c, healScript(v1, r, pages)!);
    expect(saved.version).toBe(2);
    expect(await c.versions(v1.id)).toEqual([1, 2]);

    const back = await rollbackScript(c, v1.id, 1);
    expect(back.version).toBe(3);
    expect((await c.get(v1.id))?.steps).toEqual(v1.steps);
    expect(await c.versions(v1.id)).toEqual([1, 2, 3]);
    await expect(rollbackScript(c, v1.id, 7)).rejects.toThrow(/version 7/);
  });
});

describe("one version line per host (same script id on two sites)", () => {
  const onA = ScriptSchema.parse(postScript());
  const onB = ScriptSchema.parse(postScript({ host: "other.test", base: "http://other.test" }));

  it("authoring the id on a second host starts that host's own line and leaves the first host's version in place", async () => {
    const c = new InMemoryScriptCatalog();
    expect((await saveScriptVersion(c, onA)).version).toBe(1);
    const b = await saveScriptVersion(c, onB);
    expect(b.version).toBe(1);
    expect(b.site.host).toBe("other.test");
    expect(await c.get(onA.id, "board.test")).toEqual(onA);
    expect(await c.get(onA.id, "other.test")).toEqual(onB);
    expect(await c.versions(onA.id, "board.test")).toEqual([1]);
    expect(await c.versions(onA.id, "other.test")).toEqual([1]);
    expect(await c.getVersion(onA.id, 1, "other.test")).toEqual(onB);
    expect(await c.ids()).toEqual([onA.id]);
  });

  it("each host's line advances on its own: a changed script on one host does not move the other", async () => {
    const c = new InMemoryScriptCatalog();
    await saveScriptVersion(c, onA);
    await saveScriptVersion(c, onB);
    const changedA = ScriptSchema.parse(postScript({ authoredHtml: composeHtml("healable") }));
    expect((await saveScriptVersion(c, changedA)).version).toBe(2);
    expect((await c.get(onA.id, "board.test"))?.version).toBe(2);
    expect(await c.get(onA.id, "other.test")).toEqual(onB);
    // Authoring B again with unchanged pages is still not a new version.
    expect((await saveScriptVersion(c, onB)).version).toBe(1);
    expect(await c.versions(onA.id, "other.test")).toEqual([1]);
  });

  it("a heal and a rollback stay on their own host's line", async () => {
    const c = new InMemoryScriptCatalog();
    await saveScriptVersion(c, onA);
    await saveScriptVersion(c, onB);
    const pages = new Map<string, string>();
    const r = await runScript(onB, { text: "heal on b" }, {
      driver: new FakeSite({ variant: "healable", origin: "http://other.test" }), mode: "confirm", store: new InMemoryIdempotencyStore(), onPageChecked: (id, html) => void pages.set(id, html),
    });
    const healed = healScript(onB, r, pages);
    expect(healed).not.toBeNull();
    expect((await saveScriptVersion(c, healed!)).version).toBe(2);
    expect(await c.versions(onA.id, "other.test")).toEqual([1, 2]);
    expect(await c.versions(onA.id, "board.test")).toEqual([1]);
    const back = await rollbackScript(c, onA.id, 1, "other.test");
    expect(back).toMatchObject({ version: 3, site: { host: "other.test" } });
    expect(await c.get(onA.id, "board.test")).toEqual(onA);
  });

  it("without a host, lookups keep the per-id behaviour: the highest version of the id", async () => {
    const c = new InMemoryScriptCatalog();
    await saveScriptVersion(c, onA);
    await saveScriptVersion(c, ScriptSchema.parse(postScript({ authoredHtml: composeHtml("healable") })));
    await saveScriptVersion(c, onB);
    expect(await c.get(onA.id)).toMatchObject({ version: 2, site: { host: "board.test" } });
  });
});
