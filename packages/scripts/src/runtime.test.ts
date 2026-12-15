import { describe, expect, it, vi } from "vitest";
import { ScriptSchema, type Script } from "./schema.js";
import { runScript, type ScriptFlag } from "./runtime.js";
import { verifyPostconditions } from "./verify.js";
import { InMemoryIdempotencyStore } from "./idempotency.js";
import type { Pacer } from "./pacer.js";
import { FakeSite } from "./__fixtures__/fake-site.js";
import { postScript } from "./__fixtures__/post-script.js";
import { PacingRefusedError } from "@hypercrawl/browser";

const script: Script = ScriptSchema.parse(postScript());

describe("dry run (default)", () => {
  it("runs reversible steps, resolves the irreversible target, and stops before it", async () => {
    const site = new FakeSite();
    const r = await runScript(script, { text: "hello" }, { driver: site });
    expect(r.status).toBe("dry_run");
    if (r.status !== "dry_run") return;
    expect(r.stoppedBefore).toBe("submit");
    expect(r.pending).toEqual(["submit", "landed", "url"]);
    expect(site.submits).toEqual([]);
    expect(site.log).toEqual(["goto /compose", "fill el:message"]);
    const submit = r.steps.find((s) => s.stepId === "submit");
    expect(submit).toMatchObject({ status: "would_perform", irreversible: true, locatorIndex: 0 });
  });

  it("writes nothing to the idempotency store", async () => {
    const store = new InMemoryIdempotencyStore();
    await runScript(script, { text: "hello" }, { driver: new FakeSite(), store });
    expect(store.size()).toBe(0);
  });
});

describe("read-only scripts", () => {
  // A script with no irreversible step has nothing to hold back: a dry run is the real run,
  // so it must verify its postconditions instead of stopping at "dry_run".
  const read = ScriptSchema.parse({
    schemaVersion: 1,
    id: "board.test:read:/compose",
    version: 1,
    site: { host: "board.test" },
    intent: "login_check",
    steps: [
      { id: "open", kind: "navigate", url: "http://board.test/compose" },
      { id: "label", kind: "extract", target: [{ by: "label", label: "Message" }], as: "field" },
      { id: "url", kind: "capture_url", as: "pageUrl" },
    ],
    postconditions: [{ kind: "url_matches", pattern: "/compose$" }],
    result: { url: "{{captured.pageUrl}}" },
  });

  it("verify in the default dry run and report succeeded", async () => {
    const site = new FakeSite();
    const r = await runScript(read, {}, { driver: site });
    expect(r.status).toBe("succeeded");
    if (r.status === "succeeded") expect(r.resultUrl).toBe("http://board.test/compose");
    expect(site.submits).toEqual([]);
  });

  it("fail in a dry run when a postcondition does not hold", async () => {
    const bad = ScriptSchema.parse({ ...read, postconditions: [{ kind: "url_matches", pattern: "/elsewhere$" }] });
    const r = await runScript(bad, {}, { driver: new FakeSite(), verifyTimeoutMs: 50 });
    expect(r.status).toBe("failed");
  });
});

describe("dry-run safety does not trust the caller's script object", () => {
  it("re-validates the script: an action script with no irreversible step is refused before touching the page", async () => {
    const unsafe = structuredClone(script) as Script;
    const submit = unsafe.steps.find((s) => s.id === "submit") as { irreversible: boolean };
    submit.irreversible = false;
    delete (unsafe as { idempotency?: unknown }).idempotency;
    const site = new FakeSite();
    const r = await runScript(unsafe, { text: "dry" }, { driver: site });
    expect(r.status).toBe("failed");
    if (r.status === "failed") expect(r.failure.kind).toBe("script_invalid");
    expect(site.log).toEqual([]);
    expect(site.submits).toEqual([]);
  });

  it("a submitting type step is irreversible: the dry run stops before it and types nothing", async () => {
    const input = postScript();
    input.steps = input.steps.filter((s) => s.id !== "submit");
    Object.assign(input.steps[2]!, { submit: true, irreversible: true });
    const s = ScriptSchema.parse(input);
    const site = new FakeSite();
    const r = await runScript(s, { text: "enter" }, { driver: site });
    expect(r.status).toBe("dry_run");
    if (r.status === "dry_run") expect(r.stoppedBefore).toBe("body");
    expect(site.log).toEqual(["goto /compose"]);
  });
});

describe("confirm mode", () => {
  it("performs the irreversible step and returns a verified result URL", async () => {
    const site = new FakeSite();
    const r = await runScript(script, { text: "hello" }, { driver: site, mode: "confirm", store: new InMemoryIdempotencyStore() });
    expect(site.submits).toEqual(["hello"]);
    expect(r.status).toBe("succeeded");
    if (r.status !== "succeeded") return;
    expect(r.resultUrl).toBe("http://board.test/post/1");
    expect(r.captured).toMatchObject({ postUrl: "http://board.test/post/1", postId: "1" });
    expect(r.structure[0]).toMatchObject({ pageId: "compose", decision: "reuse" });
  });

  it("fails with a typed error when inputs are invalid, before touching the page", async () => {
    const site = new FakeSite();
    const r = await runScript(script, { text: "" , nope: 1 } as never, { driver: site, mode: "confirm", store: new InMemoryIdempotencyStore() });
    expect(r.status).toBe("failed");
    if (r.status === "failed") expect(r.failure.kind).toBe("input_invalid");
    expect(site.log).toEqual([]);
  });

  it("refuses to navigate off the script's host", async () => {
    const other = ScriptSchema.parse(postScript({ host: "elsewhere.test" }));
    const site = new FakeSite();
    const r = await runScript(other, { text: "hi" }, { driver: site, mode: "confirm", store: new InMemoryIdempotencyStore() });
    expect(r.status).toBe("failed");
    if (r.status === "failed") expect(r.failure.kind).toBe("host_mismatch");
    expect(site.log).toEqual([]);
  });
});

describe("idempotency cannot be switched off by omission", () => {
  it("confirm mode refuses a script with an idempotency key when no store is given, before touching the page", async () => {
    const site = new FakeSite();
    const r = await runScript(script, { text: "same" }, { driver: site, mode: "confirm" });
    expect(r.status).toBe("failed");
    if (r.status === "failed") {
      expect(r.failure.kind).toBe("idempotency_store_required");
      expect(r.irreversiblePerformed).toBe(false);
    }
    expect(site.log).toEqual([]);
    // the reviewer's probe: two store-less confirm runs must never post twice
    await runScript(script, { text: "same" }, { driver: site, mode: "confirm" });
    expect(site.submits).toEqual([]);
  });

  it("a dry run needs no store", async () => {
    const r = await runScript(script, { text: "same" }, { driver: new FakeSite() });
    expect(r.status).toBe("dry_run");
  });
});

describe("verifier", () => {
  it("passes when every postcondition holds", async () => {
    const site = new FakeSite();
    await runScript(script, { text: "hi" }, { driver: site, mode: "confirm", store: new InMemoryIdempotencyStore() });
    const v = await verifyPostconditions(script, site, { inputs: { text: "hi" }, captured: { postUrl: "http://board.test/post/1" } });
    expect(v).toMatchObject({ ok: true, resultUrl: "http://board.test/post/1" });
  });

  it("fails typed when the posted text is not on the page, and the run reports it", async () => {
    const site = new FakeSite({ dropPosts: true });
    const store = new InMemoryIdempotencyStore();
    const r = await runScript(script, { text: "lost" }, { driver: site, mode: "confirm", store, verifyTimeoutMs: 500 });
    expect(site.submits).toEqual(["lost"]);
    expect(r.status).toBe("failed");
    if (r.status !== "failed") return;
    expect(r.failure).toMatchObject({ kind: "postcondition_failed", postcondition: 1 });
    expect(r.irreversiblePerformed).toBe(true);
    // the record stays, so a retry cannot post a second time
    expect((await store.get("default", r.idempotencyKey!))?.status).toBe("unverified");
  });

  it("text still sitting in the composer is not proof: an unsubmitted draft does not verify", async () => {
    const site = new FakeSite();
    await site.goto("http://board.test/compose");
    const box = await site.query({ by: "label", label: "Message" });
    await site.fill(box!.handle, "never posted", { clear: true, submit: false });
    for (const target of [
      [{ by: "text" as const, text: "{{inputs.text}}" }],
      [{ by: "css" as const, selector: "#message" }],
      [{ by: "role" as const, role: "textbox", name: "Message" }],
    ]) {
      // no result template, so the verdict rests on the postcondition alone
      const s = ScriptSchema.parse({ ...postScript(), result: undefined, postconditions: [{ kind: "element_present", target, containsText: "{{inputs.text}}" }] });
      const v = await verifyPostconditions(s, site, { inputs: { text: "never posted" }, captured: {}, timeoutMs: 200 });
      expect(v.ok).toBe(false);
    }
    expect(site.submits).toEqual([]);
  });

  it("fails url_matches when the page is somewhere else", async () => {
    const site = new FakeSite();
    await site.goto("http://board.test/compose");
    const v = await verifyPostconditions(script, site, { inputs: { text: "x" }, captured: {}, timeoutMs: 200 });
    expect(v).toMatchObject({ ok: false, failure: { kind: "postcondition_failed", postcondition: 0 } });
  });
});

describe("redesign detection", () => {
  it("regenerate: returns needs_reauthoring, flags the script and does not act", async () => {
    const site = new FakeSite({ variant: "redesign" });
    const flags: ScriptFlag[] = [];
    const r = await runScript(script, { text: "hi" }, { driver: site, mode: "confirm", store: new InMemoryIdempotencyStore(), onFlag: (f) => void flags.push(f) });
    expect(r.status).toBe("needs_reauthoring");
    if (r.status === "needs_reauthoring") {
      expect(r.pageId).toBe("compose");
      expect(r.decision.decision).toBe("regenerate");
    }
    expect(flags).toEqual([expect.objectContaining({ scriptId: script.id, version: 1, reason: "regenerate" })]);
    expect(site.log).toEqual(["goto /compose"]);
    expect(site.submits).toEqual([]);
  });

  it("heal: runs with locator fallbacks, re-verifies, and reports which locator healed", async () => {
    const site = new FakeSite({ variant: "healable" });
    const flags: ScriptFlag[] = [];
    const r = await runScript(script, { text: "hi" }, { driver: site, mode: "confirm", store: new InMemoryIdempotencyStore(), onFlag: (f) => void flags.push(f) });
    // a successful heal still flags the script so its fingerprint/locators get refreshed
    expect(flags).toEqual([expect.objectContaining({ reason: "healed", pageId: "compose" })]);
    expect(r.status).toBe("succeeded");
    if (r.status !== "succeeded") return;
    expect(r.healed).toBe(true);
    expect(r.structure[0]).toMatchObject({ pageId: "compose", decision: "heal" });
    expect(r.steps.find((s) => s.stepId === "submit")).toMatchObject({ status: "done", locatorIndex: 1 });
    expect(site.submits).toEqual(["hi"]);
  });

  it("reuse: uses only the primary locator, so a missing primary is a typed selector failure", async () => {
    const site = new FakeSite({ variant: "renamed" }); // structure identical, button text changed
    const flags: ScriptFlag[] = [];
    const r = await runScript(script, { text: "hi" }, { driver: site, mode: "confirm", store: new InMemoryIdempotencyStore(), onFlag: (f) => void flags.push(f) });
    expect(r.status).toBe("failed");
    if (r.status !== "failed") return;
    expect(r.failure).toMatchObject({ kind: "selector_missing", stepId: "submit" });
    expect(r.irreversiblePerformed).toBe(false);
    expect(site.submits).toEqual([]);
    expect(flags.map((f) => f.reason)).toEqual(["selector_missing"]);
  });
});

describe("structure checks cannot be skipped", () => {
  it("a hand-built script with no fingerprint is refused, even where its fallbacks would match (probe D)", async () => {
    const unchecked = structuredClone(script) as Script;
    unchecked.pages = [];
    delete (unchecked.steps[0] as { expectPage?: string }).expectPage;
    const site = new FakeSite({ variant: "renamed" });
    const r = await runScript(unchecked, { text: "x" }, { driver: site, mode: "confirm", store: new InMemoryIdempotencyStore() });
    expect(r.status).toBe("failed");
    if (r.status === "failed") expect(r.failure.kind).toBe("script_invalid");
    expect(site.submits).toEqual([]);
  });

  it("the irreversible step refuses a page that changed after its structure was checked", async () => {
    class Redirecting extends FakeSite {
      override async fill(handle: string, text: string, o: { clear: boolean; submit: boolean }): Promise<void> {
        await super.fill(handle, text, o);
        await this.goto("http://board.test/settings");
      }
    }
    for (const mode of ["dry_run", "confirm"] as const) {
      const site = new Redirecting();
      const store = new InMemoryIdempotencyStore();
      const r = await runScript(script, { text: "moved" }, { driver: site, mode, store });
      expect(r.status).toBe("failed");
      if (r.status === "failed") expect(r.failure).toMatchObject({ kind: "unexpected_page", stepId: "submit" });
      expect(site.submits).toEqual([]);
      expect(store.size()).toBe(0);
    }
  });
});

describe("site and action policy", () => {
  it("a navigation that lands on another host stops before any acting step", async () => {
    class Hijacked extends FakeSite {
      override async goto(url: string): Promise<void> {
        await super.goto(url.replace("board.test", "elsewhere.test"));
      }
    }
    const site = new Hijacked({ origin: "http://elsewhere.test" });
    const r = await runScript(script, { text: "x" }, { driver: site, mode: "confirm", store: new InMemoryIdempotencyStore() });
    expect(r.status).toBe("failed");
    if (r.status === "failed") expect(r.failure).toMatchObject({ kind: "host_mismatch", stepId: "open" });
    expect(site.log.filter((l) => !l.startsWith("goto"))).toEqual([]);
  });

  it("an acting step refuses to run once the browser was sent off-site", async () => {
    class OffSite extends FakeSite {
      override async fill(handle: string, text: string, o: { clear: boolean; submit: boolean }): Promise<void> {
        await super.fill(handle, text, o);
        await this.goto("http://elsewhere.test/compose");
      }
    }
    const site = new OffSite();
    const r = await runScript(script, { text: "x" }, { driver: site, mode: "confirm", store: new InMemoryIdempotencyStore() });
    expect(r.status).toBe("failed");
    if (r.status === "failed") expect(r.failure).toMatchObject({ kind: "host_mismatch", stepId: "submit" });
    expect(site.submits).toEqual([]);
  });

  it("acting on LinkedIn is blocked by default (needs an explicit owner decision)", async () => {
    const li = ScriptSchema.parse(postScript({ host: "linkedin.com", base: "https://www.linkedin.com" }));
    for (const mode of ["dry_run", "confirm"] as const) {
      const site = new FakeSite({ origin: "https://www.linkedin.com" });
      const store = new InMemoryIdempotencyStore();
      const r = await runScript(li, { text: "x" }, { driver: site, mode, store });
      expect(r.status).toBe("failed");
      if (r.status === "failed") expect(r.failure.kind).toBe("policy_blocked");
      expect(site.log).toEqual([]);
      expect(store.size()).toBe(0);
    }
    // an alias counts too
    const alias = postScript();
    alias.site!.hostAliases = ["www.linkedin.com"];
    const r = await runScript(ScriptSchema.parse(alias), { text: "x" }, { driver: new FakeSite(), mode: "confirm", store: new InMemoryIdempotencyStore() });
    expect(r.status === "failed" && r.failure.kind).toBe("policy_blocked");
    // the owner's explicit decision lifts it
    const site = new FakeSite({ origin: "https://www.linkedin.com" });
    const ok = await runScript(li, { text: "x" }, { driver: site, mode: "confirm", store: new InMemoryIdempotencyStore(), allowLinkedInActing: true });
    expect(ok.status).toBe("succeeded");
  });

  it("a caller policy (caps, quiet hours) is asked right before the irreversible step and can refuse", async () => {
    const seen: unknown[] = [];
    const policy = {
      beforeIrreversible: vi.fn(async (ctx: unknown) => {
        seen.push(ctx);
        return { allow: false as const, reason: "quiet hours" };
      }),
    };
    const site = new FakeSite();
    const store = new InMemoryIdempotencyStore();
    const r = await runScript(script, { text: "late" }, { driver: site, mode: "confirm", store, scope: "tenant-a", policy });
    expect(r.status).toBe("failed");
    if (r.status === "failed") {
      expect(r.failure).toMatchObject({ kind: "policy_blocked", stepId: "submit" });
      expect(r.failure.message).toMatch(/quiet hours/);
      expect(r.irreversiblePerformed).toBe(false);
    }
    expect(seen).toEqual([expect.objectContaining({ scriptId: script.id, intent: "post", scope: "tenant-a", stepId: "submit", host: "board.test" })]);
    expect(site.submits).toEqual([]);
    expect(store.size()).toBe(0);
    // a dry run does not consult it (nothing would be spent)
    await runScript(script, { text: "late" }, { driver: new FakeSite(), policy });
    expect(policy.beforeIrreversible).toHaveBeenCalledTimes(1);
  });
});

describe("idempotency", () => {
  it("the same key never performs the irreversible step twice; the earlier result comes back", async () => {
    const site = new FakeSite();
    const store = new InMemoryIdempotencyStore();
    const first = await runScript(script, { text: "once" }, { driver: site, mode: "confirm", store });
    expect(first.status).toBe("succeeded");
    const second = await runScript(script, { text: "once" }, { driver: site, mode: "confirm", store });
    expect(second.status).toBe("duplicate");
    if (second.status === "duplicate") {
      expect(second.previous.status).toBe("succeeded");
      expect((second.previous.result as { resultUrl: string }).resultUrl).toBe("http://board.test/post/1");
    }
    expect(site.submits).toEqual(["once"]);
    // a dry run also reports the duplicate instead of planning a second post
    expect((await runScript(script, { text: "once" }, { driver: site, store })).status).toBe("duplicate");
    // different inputs -> different key -> a new post
    const third = await runScript(script, { text: "twice" }, { driver: site, mode: "confirm", store });
    expect(third.status).toBe("succeeded");
    expect(site.submits).toEqual(["once", "twice"]);
  });

  it("the duplicate-check step stops a post whose text is already on the page, with an empty store", async () => {
    const site = new FakeSite();
    site.posts.push({ id: 7, text: "already here" });
    const r = await runScript(script, { text: "already here" }, { driver: site, mode: "confirm", store: new InMemoryIdempotencyStore() });
    expect(r.status).toBe("duplicate");
    if (r.status === "duplicate") expect(r.previous.status).toBe("found_on_page");
    expect(site.submits).toEqual([]);
  });

  it("a pending claim (crash mid-action) blocks the irreversible step", async () => {
    const site = new FakeSite();
    const store = new InMemoryIdempotencyStore();
    const r0 = await runScript(script, { text: "x" }, { driver: new FakeSite(), store });
    expect(r0.status).toBe("dry_run");
    const key = r0.idempotencyKey!;
    expect(await store.claim({ scope: "default", key, scriptId: script.id, scriptVersion: 1 })).toEqual({ claimed: true });
    const r = await runScript(script, { text: "x" }, { driver: site, mode: "confirm", store });
    expect(r.status).toBe("duplicate");
    if (r.status === "duplicate") expect(r.previous.status).toBe("pending");
    expect(site.submits).toEqual([]);
  });

  it("claims are atomic: only one of two concurrent claims wins", async () => {
    const store = new InMemoryIdempotencyStore();
    const rec = { scope: "s", key: "k", scriptId: "id", scriptVersion: 1 };
    const [a, b] = await Promise.all([store.claim(rec), store.claim(rec)]);
    expect([a.claimed, b.claimed].sort()).toEqual([false, true]);
  });

  it("a failure before the irreversible step leaves no record, so a retry may run", async () => {
    const site = new FakeSite({ variant: "renamed" });
    const store = new InMemoryIdempotencyStore();
    const r = await runScript(script, { text: "retry" }, { driver: site, mode: "confirm", store });
    expect(r.status).toBe("failed");
    expect(store.size()).toBe(0);
  });
});

describe("an error before the irreversible press is not 'possibly performed'", () => {
  /** A site whose first click (the submit) throws `err` without pressing anything. */
  const failingFirstClick = (err: Error) => {
    const site = new FakeSite();
    const click = site.click.bind(site);
    let n = 0;
    site.click = async (h) => {
      if (n++ === 0) throw err;
      return click(h);
    };
    return site;
  };
  const refusal = () =>
    new PacingRefusedError({ code: "pacing_refused", reason: "daily_cap", account: "acct", nextAllowedAt: "2026-12-14T00:00:00.000Z", message: "daily action cap reached" });

  for (const [name, err] of [
    ["a pacing refusal", refusal()],
    ["an unresolvable target", new Error("click: no resolvable target (need ref/selector/role+text or x/y)")],
    ["a target that would not take the press", new Error("click: target is covered; nothing was pressed")],
  ] as const) {
    it(`${name}: the run fails as not performed and a retry with the same inputs posts`, async () => {
      const site = failingFirstClick(err);
      const store = new InMemoryIdempotencyStore();
      const r1 = await runScript(script, { text: "hello" }, { driver: site, mode: "confirm", store });
      expect(r1.status).toBe("failed");
      if (r1.status === "failed") expect(r1.irreversiblePerformed).toBe(false);
      expect(site.submits).toEqual([]);
      expect(await store.get("default", r1.idempotencyKey!)).toBeNull();
      const r2 = await runScript(script, { text: "hello" }, { driver: site, mode: "confirm", store });
      expect(r2.status).toBe("succeeded");
      expect(site.submits).toEqual(["hello"]);
    });
  }

  it("an unknown error from the press itself still stays in doubt and is never re-posted", async () => {
    const site = failingFirstClick(new Error("Target closed"));
    const store = new InMemoryIdempotencyStore();
    const r1 = await runScript(script, { text: "hello" }, { driver: site, mode: "confirm", store });
    expect(r1.status).toBe("failed");
    if (r1.status === "failed") expect(r1.irreversiblePerformed).toBe(true);
    const r2 = await runScript(script, { text: "hello" }, { driver: site, mode: "confirm", store });
    expect(r2.status).toBe("duplicate");
    if (r2.status === "duplicate") expect(r2.previous.status).toBe("in_doubt");
    expect(site.submits).toEqual([]);
  });
});

describe("an exception while verifying after the irreversible step", () => {
  it("settles the receipt unverified and returns a failed result with irreversiblePerformed", async () => {
    const site = new FakeSite();
    const store = new InMemoryIdempotencyStore();
    const query = site.query.bind(site);
    site.query = async (l, o) => {
      if (site.submits.length) throw new Error("Page crashed!");
      return query(l, o);
    };
    const flags: ScriptFlag[] = [];
    const r = await runScript(script, { text: "hi" }, { driver: site, store, mode: "confirm", onFlag: (f) => void flags.push(f) });
    expect(r.status).toBe("failed");
    if (r.status === "failed") {
      expect(r.irreversiblePerformed).toBe(true);
      expect(r.failure.message).toMatch(/Page crashed/);
    }
    expect(site.submits).toEqual(["hi"]);
    expect((await store.get("default", r.idempotencyKey!))?.status).toBe("unverified");
    expect(flags.map((f) => f.reason)).toContain("postcondition_failed");
    // never re-posted
    expect((await runScript(script, { text: "hi" }, { driver: site, store, mode: "confirm" })).status).toBe("duplicate");
    expect(site.submits).toEqual(["hi"]);
  });
});

describe("pacer hook", () => {
  it("is called before every acting step and may take over typing and clicking", async () => {
    const site = new FakeSite();
    const calls: string[] = [];
    const pacer: Pacer = {
      beforeAction: vi.fn(async (ctx) => void calls.push(`before ${ctx.stepId}`)),
      typeText: vi.fn(async (ctx) => {
        calls.push(`type ${ctx.stepId}`);
        await ctx.driver.fill(ctx.handle, ctx.text, { clear: ctx.clear, submit: ctx.submit });
        return true;
      }),
      moveAndClick: vi.fn(async (ctx) => {
        calls.push(`click ${ctx.stepId}`);
        return false; // let the runtime click
      }),
    };
    const r = await runScript(script, { text: "paced" }, { driver: site, mode: "confirm", store: new InMemoryIdempotencyStore(), pacer });
    expect(r.status).toBe("succeeded");
    expect(calls).toEqual(["before body", "type body", "before submit", "click submit"]);
    expect(site.submits).toEqual(["paced"]);
  });
});
