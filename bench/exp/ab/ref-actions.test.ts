import { describe, expect, it } from "vitest";
import type { ToolResult } from "../h2h/session.js";
import { actionTasks, type ActionTask } from "../h2h/tasks.js";
import { parseObserve, parseSnapshotRead, runRefAction } from "./ref-actions.js";

const BASE = "http://127.0.0.1:9";
const task = (scriptId: string, variant: ActionTask["variant"] = "v1"): ActionTask =>
  actionTasks().find((t) => t.scriptId === scriptId && t.variant === variant)!;

/** A fake HyperCrawl MCP server over a tiny state machine of the microblog fixture. */
function fakeHc(opts: { major?: boolean; signedIn?: boolean } = {}) {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  let url = "";
  let typed = "";
  let posted = false;
  let n = 0;
  let sid = "";
  const page = () => {
    if (url.includes("/status/")) return `# Post\n${typed}`;
    if (opts.signedIn !== undefined) return opts.signedIn ? 'button "Account menu" @e2' : "# Sign in";
    if (opts.major) return '# Home\nbutton "Share" @e9';
    return `# Home\ntextbox "Post text" @e4${typed ? `: ${typed}` : ""}\nbutton "Post" @e5` + (posted ? '\nlink "View" @e62' : "");
  };
  const snap = () => {
    sid = `s${++n}`;
    return sid;
  };
  const ok = (v: unknown): ToolResult => ({ isError: false, text: typeof v === "string" ? v : JSON.stringify(v) });
  const bad = (v: unknown): ToolResult => ({ isError: true, text: JSON.stringify(v) });
  const session = {
    async call(tool: string, args: Record<string, unknown>): Promise<ToolResult> {
      calls.push({ tool, args });
      if (tool === "hypercrawl_session" && args.action === "open") {
        url = String(args.url);
        return ok({ sessionId: "S1", url });
      }
      if (tool === "hypercrawl_session" && args.action === "close") return ok({ closed: true });
      if (tool === "hypercrawl_act" && args.action === "observe") {
        const text = page();
        return ok(`snapshotId: ${snap()} · ${url} · ${text.split("\n").length} lines · 2 refs\n${text}`);
      }
      if (tool === "hypercrawl_act" && args.action === "step") {
        if (args.snapshotId !== sid) return bad({ ok: false, code: "stale_ref" });
        const before = url;
        const name = String(args.name ?? "");
        const role = String(args.role ?? "");
        const has = (r: string, nm: string) => page().includes(`${r} "${nm}"`);
        if (args.op === "fill") {
          if (!has(role, name)) return bad({ ok: false, code: "not_found", message: `no ${role} "${name}"` });
          typed = String(args.text);
        } else if (args.op === "click") {
          if (!has(role, name)) return bad({ ok: false, code: "not_found", message: `no ${role} "${name}"` });
          if (name === "Post" && args.confirm !== true) return bad({ ok: false, code: "needs_confirmation", element: { role, name } });
          if (name === "Post") posted = true;
          if (name === "View") url = `${BASE}/me/status/1001`;
        } else if (args.op === "wait") {
          if (args.text && !page().includes(String(args.text))) return bad({ ok: false, code: "failed", message: "timeout" });
        }
        return ok({ ok: true, op: args.op, url, urlChanged: url !== before, snapshotId: snap(), lines: 3, diff: { added: [], removed: [], addedCount: 0, removedCount: 0 } });
      }
      return bad({ error: `unexpected ${tool}` });
    },
  };
  return { session, calls };
}

describe("parseObserve / parseSnapshotRead", () => {
  it("reads the snapshotId, url and tree from an observe result", () => {
    expect(parseObserve("snapshotId: sab12 · http://x.test/a · 2 lines · 1 refs\ntitle: A\n# A\nlink \"B\" @e3")).toEqual({
      snapshotId: "sab12", url: "http://x.test/a", text: "title: A\n# A\nlink \"B\" @e3",
    });
    expect(parseObserve("nope")).toBeNull();
  });

  it("a snapshot read returns the whole text, a refused one returns its error", () => {
    expect(parseSnapshotRead({ isError: false, text: "snapshotId: r1 · u · 1 lines · 0 refs\n# Hi" })).toEqual({ text: "snapshotId: r1 · u · 1 lines · 0 refs\n# Hi" });
    expect(parseSnapshotRead({ isError: true, text: '{"url":"u","blocked":true,"code":"CHALLENGE","error":"challenge"}' })).toEqual({ text: null, error: "CHALLENGE: challenge" });
    expect(parseSnapshotRead({ isError: true, text: "boom" })).toEqual({ text: null, error: "boom" });
  });
});

describe("runRefAction", () => {
  const given = { base: BASE, inputs: { text: "hello refs" } };

  it("drives the fixed role/name plan with ref steps, confirms the irreversible step once, and verifies", async () => {
    const { session, calls } = fakeHc();
    const o = await runRefAction(task("x.post"), given, session);
    expect(o.claim).toEqual({ done: true, status: "succeeded", url: `${BASE}/me/status/1001` });
    expect(o.confirmations).toBe(1);
    const steps = calls.filter((c) => c.args.action === "step");
    expect(o.steps).toBe(steps.length);
    expect(steps.map((c) => [c.args.op, c.args.name ?? c.args.text ?? (c.args.urlChange ? "urlChange" : ""), c.args.confirm === true])).toEqual([
      ["fill", "Post text", false],
      ["click", "Post", false],
      ["click", "Post", true],
      ["wait", "View", false],
      ["click", "View", false],
    ]);
    // Every step names the snapshot it came from.
    for (const s of steps) expect(s.args.snapshotId).toMatch(/^s\d+$/);
    expect(calls.at(-1)).toMatchObject({ tool: "hypercrawl_session", args: { action: "close", sessionId: "S1" } });
    expect(o.calls).toBe(calls.length);
    expect(o.outputChars).toBeGreaterThan(0);
  });

  it("waits for navigation only when the previous step did not already navigate", async () => {
    const { session, calls } = fakeHc();
    const t = task("x.post");
    const real = session.call.bind(session);
    // The View click navigates only after the step returned (a late navigation).
    const late = {
      async call(tool: string, args: Record<string, unknown>) {
        const r = await real(tool, args);
        if (args.op === "click" && args.name === "View") return { ...r, text: r.text.replace('"urlChanged":true', '"urlChanged":false') };
        return r;
      },
    };
    const o = await runRefAction(t, given, late);
    expect(o.claim.done).toBe(true);
    expect(calls.filter((c) => c.args.action === "step").at(-1)!.args).toMatchObject({ op: "wait", urlChange: true });
  });

  it("a target missing after one fresh observe is an honest stop, and the session is closed", async () => {
    const { session, calls } = fakeHc({ major: true });
    const o = await runRefAction(task("x.post", "major"), given, session);
    expect(o.claim).toEqual({ done: false, status: "not_found" });
    expect(o.error).toMatch(/Post text/);
    expect(calls.filter((c) => c.args.action === "observe").length).toBe(2);
    expect(calls.at(-1)).toMatchObject({ args: { action: "close" } });
  });

  it("login.check reads the sign-in state from one observe", async () => {
    expect((await runRefAction(task("login.check"), { base: BASE }, fakeHc({ signedIn: true }).session)).claim).toEqual({ done: true, status: "checked", loginState: "logged_in" });
    expect((await runRefAction(task("login.check"), { base: BASE }, fakeHc({ signedIn: false }).session)).claim).toEqual({ done: true, status: "checked", loginState: "logged_out" });
  });
});
