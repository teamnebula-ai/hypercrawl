import { describe, expect, it } from "vitest";
import { parseScript, ScriptSchema, validateInputs } from "./schema.js";
import { deriveIdempotencyKey, renderTemplate } from "./template.js";
import { postScript } from "./__fixtures__/post-script.js";

function issues(input: unknown): string[] {
  const r = parseScript(input);
  return r.ok ? [] : r.issues;
}

describe("Script schema", () => {
  it("accepts the hand-written post script and fills defaults", () => {
    const r = parseScript(postScript());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const s = r.script;
    expect(s.status).toBe("draft");
    expect(s.steps.find((x) => x.id === "submit")).toMatchObject({ irreversible: true, timeoutMs: 2000 });
    // per-step default timeout
    expect(s.steps.find((x) => x.id === "body")?.timeoutMs).toBeGreaterThan(0);
    expect(s.pages[0]!.fingerprint.v).toBe(1);
  });

  it("requires an idempotency key when any step is irreversible", () => {
    const s = postScript();
    delete s.idempotency;
    expect(issues(s).join("\n")).toMatch(/idempotency/);
  });

  it("requires postconditions for action intents", () => {
    const s = postScript();
    s.postconditions = [];
    expect(issues(s).join("\n")).toMatch(/postcondition/);
  });

  it("an action intent must mark the acting step irreversible (otherwise a dry run would really post)", () => {
    const s = postScript();
    (s.steps[3] as { irreversible?: boolean }).irreversible = false;
    delete s.idempotency;
    const r = parseScript(s);
    expect(r.ok).toBe(false);
    expect(issues(s).join("\n")).toMatch(/irreversible/);
  });

  it("a type step that submits (presses Enter) must be irreversible", () => {
    const s = postScript();
    (s.steps[2] as { submit?: boolean }).submit = true;
    expect(issues(s).join("\n")).toMatch(/submit.*irreversible/);
    (s.steps[2] as { irreversible?: boolean }).irreversible = true;
    expect(parseScript(s).ok).toBe(true);
  });

  it("a script with an irreversible step must check page structure before acting", () => {
    // reviewer probe D: no pages, no expectPage
    const d = postScript();
    d.pages = [];
    delete (d.steps[0] as { expectPage?: string }).expectPage;
    expect(issues(d).join("\n")).toMatch(/structure|expectPage/);

    // a navigation in an acting script must say which page it lands on
    const nav = postScript();
    nav.steps.splice(1, 0, { id: "again", kind: "navigate", url: "http://board.test/compose" });
    expect(issues(nav).join("\n")).toMatch(/expectPage/);
  });

  it("site.host must be a concrete hostname, not a bare suffix, wildcard or URL (probe E)", () => {
    for (const host of ["test", "com", "*.board.test", ".board.test", "http://board.test", "board.test/compose", "board..test", "board.test:8080"]) {
      expect(parseScript(postScript({ host })).ok, host).toBe(false);
      const alias = postScript();
      alias.site!.hostAliases = [host];
      expect(parseScript(alias).ok, `alias ${host}`).toBe(false);
    }
    for (const host of ["board.test", "www.board.test", "127.0.0.1", "localhost"]) expect(parseScript(postScript({ host })).ok, host).toBe(true);
  });

  it("a read script needs no irreversible step", () => {
    const s = postScript();
    s.intent = "read";
    s.steps = s.steps.filter((x) => x.id === "open" || x.id === "url");
    delete s.idempotency;
    s.postconditions = [];
    delete s.result;
    expect(parseScript(s).ok).toBe(true);
  });

  it("rejects templates that reference undeclared inputs or not-yet-captured values", () => {
    const a = postScript();
    (a.steps[2] as { text: string }).text = "{{inputs.body}}";
    expect(issues(a).join("\n")).toMatch(/inputs\.body/);
    const b = postScript();
    (b.steps[2] as { text: string }).text = "{{captured.postUrl}}"; // captured only at the last step
    expect(issues(b).join("\n")).toMatch(/captured\.postUrl/);
  });

  it("rejects duplicate step ids, unknown pages, bad regexes and empty locator lists", () => {
    const dup = postScript();
    dup.steps[1]!.id = "open";
    expect(issues(dup).join("\n")).toMatch(/duplicate step id/);

    const page = postScript();
    (page.steps[0] as { expectPage?: string }).expectPage = "nope";
    expect(issues(page).join("\n")).toMatch(/unknown page/);

    const re = postScript();
    re.postconditions![0] = { kind: "url_matches", pattern: "(" };
    expect(issues(re).join("\n")).toMatch(/regex/);

    const empty = postScript();
    (empty.steps[2] as { target: unknown[] }).target = [];
    expect(parseScript(empty).ok).toBe(false);

    const unknownBy = postScript();
    (unknownBy.steps[2] as { target: unknown[] }).target = [{ by: "xpath", path: "//a" }];
    expect(parseScript(unknownBy).ok).toBe(false);
  });

  it("only allows irreversible on acting steps, and wait_for needs exactly one condition", () => {
    const nav = postScript();
    (nav.steps[0] as Record<string, unknown>).irreversible = true;
    expect(parseScript(nav).ok).toBe(false);

    const w = postScript();
    w.steps[4] = { id: "landed", kind: "wait_for" } as never;
    expect(issues(w).join("\n")).toMatch(/wait_for/);
  });

  it("rejects an unknown intent and a script without steps", () => {
    expect(parseScript({ ...postScript(), intent: "delete_everything" }).ok).toBe(false);
    expect(parseScript({ ...postScript(), steps: [] }).ok).toBe(false);
  });

  it("exposes the zod schema for embedding", () => {
    expect(ScriptSchema.safeParse(postScript()).success).toBe(true);
  });
});

describe("inputs and templates", () => {
  const script = ScriptSchema.parse(postScript());

  it("validates required inputs, types and maxLength", () => {
    expect(validateInputs(script, { text: "hi" })).toEqual({ ok: true, inputs: { text: "hi" } });
    expect(validateInputs(script, {}).ok).toBe(false);
    expect(validateInputs(script, { text: 5 }).ok).toBe(false);
    expect(validateInputs(script, { text: "x".repeat(281) }).ok).toBe(false);
    expect(validateInputs(script, { text: "hi", extra: "?" }).ok).toBe(false);
  });

  it("renders templates and refuses unknown references", () => {
    expect(renderTemplate("a {{inputs.text}} b {{captured.u}}", { inputs: { text: "T" }, captured: { u: "U" } })).toBe("a T b U");
    expect(() => renderTemplate("{{inputs.nope}}", { inputs: {}, captured: {} })).toThrow(/nope/);
  });

  it("derives a stable idempotency key from the inputs, script id and scope", () => {
    const k1 = deriveIdempotencyKey(script, { text: "hello" });
    expect(k1).toMatch(/^[0-9a-f]{64}$/);
    expect(deriveIdempotencyKey(script, { text: "hello" })).toBe(k1);
    expect(deriveIdempotencyKey(script, { text: "hello!" })).not.toBe(k1);
    expect(deriveIdempotencyKey(script, { text: "hello" }, "tenant-b")).not.toBe(k1);
    expect(deriveIdempotencyKey({ ...script, id: "other" }, { text: "hello" })).not.toBe(k1);
    // the version is NOT part of the key: re-authoring a script must not re-post
    expect(deriveIdempotencyKey({ ...script, version: 2 }, { text: "hello" })).toBe(k1);
  });
});
