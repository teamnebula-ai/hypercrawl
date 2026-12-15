import { describe, expect, it } from "vitest";
import type { ActionTask } from "../h2h/tasks.js";
import { actionTasks } from "../h2h/tasks.js";
import { abActionSpec, runAbAction, type AbRunner } from "./actions.js";

const BASE = "http://127.0.0.1:9";
const task = (scriptId: string, variant: ActionTask["variant"] = "v1"): ActionTask =>
  actionTasks().find((t) => t.scriptId === scriptId && t.variant === variant)!;

/** A fake agent-browser over a tiny state machine of the microblog fixture's home page. */
function fakeX(opts: { major?: boolean; failFill?: boolean } = {}) {
  const calls: string[][] = [];
  let url = "";
  let typed = "";
  let posted = false;
  const home = () => opts.major
    ? '- heading "Home" [level=1, ref=e3]\n- button "Share" [ref=e9]'
    : `- heading "Home" [level=1, ref=e3]\n- textbox "Post text" [ref=e4]${typed ? `: ${typed}` : ""}\n- button "Post" [${typed ? "" : "disabled, "}ref=e5]` +
      (posted ? '\n- link "View" [ref=e62]' : "");
  const runner: AbRunner = {
    async run(args) {
      calls.push(args);
      const [cmd, a1, a2] = args;
      switch (cmd) {
        case "open": url = a1!; return { ok: true, out: `✓ Home\n  ${url}` };
        case "snapshot": return { ok: true, out: url.endsWith("/home") ? home() : '- heading "Post" [level=1, ref=e70]' };
        case "fill":
          if (opts.failFill) return { ok: false, out: "✗ Element not found" };
          if (a1 === "@e4") typed = a2!;
          return { ok: true, out: "✓ Done" };
        case "click":
          if (a1 === "@e5" && typed) posted = true;
          if (a1 === "@e62") url = `${BASE}/me/status/1001`;
          return { ok: true, out: "✓ Done" };
        case "wait":
          if (a1 === "--text") return { ok: (a2 === "View" && posted) || (url.includes("/status/") && a2 === typed), out: "" };
          return { ok: true, out: "✓ Done" };
        case "get": return { ok: true, out: url };
        case "close": return { ok: true, out: "✓ Browser closed" };
        default: return { ok: false, out: `unknown ${cmd}` };
      }
    },
  };
  return { runner, calls };
}

describe("abActionSpec", () => {
  it("has a role/name plan for every h2h action script", () => {
    const given = { base: BASE, inputs: { text: "t", threadUrl: `${BASE}/r/x/comments/a/b/`, statusUrl: `${BASE}/someone/status/500`, subreddit: "fixturelab", title: "T", body: "B", name: "N", email: "e@x.test", topic: "support", message: "hello there" } };
    for (const t of actionTasks()) {
      const s = abActionSpec(t, given);
      expect(s.startUrl.startsWith(BASE)).toBe(true);
      if (t.scriptId === "login.check") expect(s.login).toBeDefined();
      else expect(s.steps.length).toBeGreaterThan(0);
    }
  });

  it("uses only the task's inputs and the site's accessible names (no CSS, no test ids)", () => {
    const s = abActionSpec(task("form.contact"), { base: BASE, inputs: { name: "N", email: "e@x.test", topic: "support", message: "hello there" } });
    expect(s.steps).toContainEqual({ op: "select", role: "combobox", name: "Topic", value: "support" });
    expect(s.steps).toContainEqual({ op: "check", role: "checkbox", name: "I agree to be contacted" });
    expect(s.verifyText).toBe("Thank you");
  });
});

describe("runAbAction", () => {
  it("posts on the fixture by refs found by role and name, then verifies the permalink", async () => {
    const { runner, calls } = fakeX();
    const o = await runAbAction(task("x.post"), { base: BASE, inputs: { text: "fixture post 1" } }, runner);
    expect(o.claim).toEqual({ done: true, status: "succeeded", url: `${BASE}/me/status/1001` });
    expect(calls.map((c) => c[0])).toEqual(["open", "snapshot", "fill", "click", "wait", "snapshot", "click", "wait", "get", "wait", "close"]);
    expect(calls[2]).toEqual(["fill", "@e4", "fixture post 1"]);
    expect(calls[3]).toEqual(["click", "@e5"]);
    expect(o.commands).toBe(11);
    expect(o.snapshotChars).toBeGreaterThan(0);
    expect(o.snapshotChars).toBe(o.calls.filter((c) => c.args[0] === "snapshot").reduce((n, c) => n + c.out.length, 0));
  });

  it("stops honestly when the target is gone (major redesign) and never clicks", async () => {
    const { runner, calls } = fakeX({ major: true });
    const o = await runAbAction(task("x.post", "major"), { base: BASE, inputs: { text: "t" } }, runner);
    expect(o.claim).toMatchObject({ done: false, status: "target_not_found" });
    expect(calls.some((c) => c[0] === "click" || c[0] === "fill")).toBe(false);
    expect(calls.filter((c) => c[0] === "snapshot")).toHaveLength(2);
    expect(calls.at(-1)![0]).toBe("close");
  });

  it("reports a failed command as not done", async () => {
    const { runner } = fakeX({ failFill: true });
    const o = await runAbAction(task("x.post"), { base: BASE, inputs: { text: "t" } }, runner);
    expect(o.claim).toMatchObject({ done: false, status: "command_failed" });
    expect(o.error).toMatch(/fill/);
  });

  it("login check: reads the state from the snapshot", async () => {
    const snaps: Record<string, string> = {
      in: '- navigation "Account" [ref=e1]\n  - button "Account menu" [ref=e2]',
      out: '- heading "Sign in" [level=1, ref=e1]\n- textbox "Email or username" [ref=e2]\n- button "Sign in" [ref=e4]',
    };
    for (const [state, snap] of Object.entries(snaps)) {
      const runner: AbRunner = { run: async (a) => ({ ok: true, out: a[0] === "snapshot" ? snap : "" }) };
      const o = await runAbAction(task("login.check", state === "in" ? "v1" : "logged_out"), { base: BASE, inputs: {} }, runner);
      expect(o.claim).toMatchObject({ done: true, loginState: state === "in" ? "logged_in" : "logged_out" });
    }
  });
});
