/**
 * The action script library without a browser: every entry builds a valid
 * script for its live site and for a loopback fixture, action entries commit
 * through exactly one irreversible step with an idempotency key, and LinkedIn
 * acting stays blocked unless the owner explicitly allows it.
 */
import { describe, expect, it } from "vitest";
import { structureFingerprint } from "@hypercrawl/core";
import { ACTION_INTENTS, ScriptSchema } from "../schema.js";
import { runScript } from "../runtime.js";
import { FakeSite } from "../__fixtures__/fake-site.js";
import { InMemoryIdempotencyStore } from "../idempotency.js";
import { SCRIPT_LIBRARY, authorScript, buildScript, libraryEntry, InMemoryScriptCatalog, MissingFingerprintError, type LibraryEntry } from "./index.js";

const FP = structureFingerprint("<html><body><main><p>x</p></main></body></html>");
const fingerprints = (e: LibraryEntry) => Object.fromEntries(e.pages.map((p) => [p.id, FP]));

describe("action script library", () => {
  it("has the seven P7.3 scripts with unique ids", () => {
    expect(SCRIPT_LIBRARY.map((e) => e.id).sort()).toEqual(
      ["form.contact", "linkedin.post", "login.check", "reddit.comment", "reddit.post", "x.post", "x.reply"],
    );
  });

  it.each(SCRIPT_LIBRARY.map((e) => [e.id, e] as const))("%s builds a valid script for a fixture host and its live host", (_id, entry) => {
    const fixture = buildScript(entry, { base: "http://127.0.0.1:9", host: "127.0.0.1", fingerprints: fingerprints(entry) });
    expect(ScriptSchema.safeParse(fixture).success).toBe(true);
    expect(fixture.intent).toBe(entry.intent);
    if (entry.live) {
      const live = buildScript(entry, { base: entry.live.base, host: entry.live.host, fingerprints: fingerprints(entry) });
      expect(live.site.host).toBe(entry.live.host);
    }
  });

  it.each(SCRIPT_LIBRARY.filter((e) => ACTION_INTENTS.has(e.intent)).map((e) => [e.id, e] as const))(
    "%s commits through one irreversible step, keyed and verified",
    (_id, entry) => {
      const s = buildScript(entry, { base: "http://127.0.0.1:9", host: "127.0.0.1", fingerprints: fingerprints(entry) });
      expect(s.steps.filter((st) => "irreversible" in st && st.irreversible)).toHaveLength(1);
      expect(s.idempotency?.key).toBeTruthy();
      expect(s.postconditions.some((p) => p.kind === "url_matches")).toBe(true);
      expect(s.result?.url).toMatch(/\{\{captured\./);
      // Every acting step has a non-CSS fallback, so a renamed class or test id can heal.
      for (const st of s.steps) if ("target" in st && st.target && st.kind !== "duplicate_check" && st.kind !== "assert") {
        expect(st.target.some((l) => l.by !== "css"), `${entry.id}:${st.id}`).toBe(true);
      }
    },
  );

  it("refuses to build without authored fingerprints", () => {
    const entry = libraryEntry("x.post")!;
    expect(() => buildScript(entry, { base: "https://x.com", host: "x.com", fingerprints: {} })).toThrow(MissingFingerprintError);
  });

  it("the login check is read-only", () => {
    const s = buildScript(libraryEntry("login.check")!, { base: "http://127.0.0.1:9", host: "127.0.0.1", fingerprints: fingerprints(libraryEntry("login.check")!) });
    expect(s.steps.some((st) => "irreversible" in st && st.irreversible)).toBe(false);
    expect(s.steps.every((st) => st.kind === "navigate" || st.kind === "extract" || st.kind === "capture_url")).toBe(true);
  });

  it("LinkedIn acting on the live host is refused by default, even as a dry run", async () => {
    const entry = libraryEntry("linkedin.post")!;
    const s = buildScript(entry, { base: entry.live!.base, host: entry.live!.host, fingerprints: fingerprints(entry) });
    const site = new FakeSite({ origin: "https://www.linkedin.com" });
    for (const mode of ["dry_run", "confirm"] as const) {
      const r = await runScript(s, { text: "hello" }, { driver: site, mode, store: new InMemoryIdempotencyStore() });
      expect(r.status).toBe("failed");
      if (r.status === "failed") expect(r.failure.kind).toBe("policy_blocked");
    }
    expect(site.log).toEqual([]);
  });

  it("authoring never navigates off the script's site, whatever URL the inputs carry", async () => {
    const entry = libraryEntry("x.reply")!;
    for (const statusUrl of ["https://www.linkedin.com/posts/status/123", "https://evil.example/x/status/1", "javascript:alert(1)"]) {
      const site = new FakeSite({ origin: "https://x.com" });
      await expect(authorScript(entry, site, { base: "https://x.com", host: "x.com", hostAliases: ["twitter.com"], inputs: { statusUrl } })).rejects.toThrow(/outside/);
      expect(site.log).toEqual([]);
    }
  });

  it("authoring refuses a page that redirected off the script's site", async () => {
    const entry = libraryEntry("x.post")!;
    const site = new FakeSite({ origin: "https://x.com" });
    const goto = site.goto.bind(site);
    site.goto = async () => goto("https://elsewhere.example/home");
    await expect(authorScript(entry, site, { base: "https://x.com", host: "x.com" })).rejects.toThrow(/outside/);
  });

  it("a catalog stores and returns authored scripts", async () => {
    const entry = libraryEntry("x.post")!;
    const cat = new InMemoryScriptCatalog();
    await cat.put(buildScript(entry, { base: "https://x.com", host: "x.com", fingerprints: fingerprints(entry) }));
    expect(await cat.ids()).toEqual(["x.post"]);
    expect((await cat.get("x.post"))?.site.host).toBe("x.com");
    expect(await cat.get("nope")).toBeUndefined();
  });
});
