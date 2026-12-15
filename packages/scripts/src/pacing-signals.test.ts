/**
 * What the action-script runtime tells the act driver's pacer: an irreversible (commit)
 * step is marked as a commit, and a run whose postconditions fail to verify is friction
 * on the host (under HYPERCRAWL_HUMANIZE=auto the host is then paced safe).
 */
import { describe, expect, it, vi } from "vitest";
import { ScriptSchema, type Script } from "./schema.js";
import { runScript } from "./runtime.js";
import { InMemoryIdempotencyStore } from "./idempotency.js";
import { FakeSite } from "./__fixtures__/fake-site.js";
import { postScript } from "./__fixtures__/post-script.js";
import { fromPageDriver, type ScriptPageDriver } from "./driver.js";

const script: Script = ScriptSchema.parse(postScript());

describe("runtime -> pacer signals", () => {
  it("a postcondition that fails to verify is reported as unverified friction", async () => {
    const site = new FakeSite({ dropPosts: true });
    const noteFriction = vi.fn();
    Object.assign(site, { noteFriction });
    const r = await runScript(script, { text: "lost" }, { driver: site, mode: "confirm", store: new InMemoryIdempotencyStore(), verifyTimeoutMs: 200 });
    expect(r.status).toBe("failed");
    expect(noteFriction).toHaveBeenCalledWith("unverified");
  });

  it("a verified run reports no friction", async () => {
    const site = new FakeSite();
    const noteFriction = vi.fn();
    Object.assign(site, { noteFriction });
    const r = await runScript(script, { text: "ok" }, { driver: site, mode: "confirm", store: new InMemoryIdempotencyStore() });
    expect(r.status).toBe("succeeded");
    expect(noteFriction).not.toHaveBeenCalled();
  });

  it("the irreversible click is marked as a commit; reversible steps are not", async () => {
    const site = new FakeSite();
    const click = vi.spyOn(site, "click");
    const fill = vi.spyOn(site, "fill");
    await runScript(script, { text: "c" }, { driver: site, mode: "confirm", store: new InMemoryIdempotencyStore() });
    const submit = script.steps.find((s) => s.id === "submit")!;
    expect(submit).toMatchObject({ irreversible: true });
    expect(click.mock.calls.some((c) => (c[1] as { commit?: boolean } | undefined)?.commit === true)).toBe(true);
    expect(fill.mock.calls.every((c) => (c[2] as { commit?: boolean }).commit !== true)).toBe(true);
  });
});

describe("fromPageDriver forwards the signals to the act driver", () => {
  const pd = () => {
    const noteFriction = vi.fn();
    const d = {
      navigate: vi.fn(async () => ({})),
      click: vi.fn(async () => ({})),
      type: vi.fn(async (_p: Record<string, unknown>) => ({})),
      select: vi.fn(async () => ({ ok: true })),
      upload: vi.fn(async () => ({ ok: true })),
      scroll: vi.fn(async () => ({})),
      evaluate: vi.fn(async () => ({ ok: true, text: "null" })),
      currentUrl: () => "https://board.test/compose",
      pacing: { noteFriction },
    };
    return { d: d as unknown as ScriptPageDriver, raw: d, noteFriction };
  };

  it("noteFriction goes to the driver's pacer for the current host", () => {
    const { d, noteFriction } = pd();
    fromPageDriver(d).noteFriction?.("unverified");
    expect(noteFriction).toHaveBeenCalledWith("board.test", "unverified");
  });

  it("a commit click / fill is passed on as commit:true; a plain one is unchanged", async () => {
    const { d, raw } = pd();
    const sd = fromPageDriver(d);
    await sd.click("#a");
    await sd.click("#b", { commit: true });
    await sd.fill("#c", "t", { clear: true, submit: false, commit: true });
    expect(raw.click.mock.calls[0]).toEqual([{ selector: "#a" }]);
    expect(raw.click.mock.calls[1]).toEqual([{ selector: "#b", commit: true }]);
    expect(raw.type.mock.calls[0]![0]).toMatchObject({ selector: "#c", text: "t", commit: true });
  });

  it("a driver without pacing is fine", () => {
    const { raw } = pd();
    delete (raw as { pacing?: unknown }).pacing;
    expect(() => fromPageDriver(raw as unknown as ScriptPageDriver).noteFriction?.("unverified")).not.toThrow();
  });
});
