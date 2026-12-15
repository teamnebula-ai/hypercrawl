/**
 * agent-browser on the h2h action tasks, driven by a FIXED command sequence per task
 * (agent-browser has no scripts and no model inside). The driver reads `snapshot -i`,
 * finds each target by ARIA role and accessible name (never CSS or test ids), acts on
 * its @ref, waits, and verifies: the best case an LLM driver could reach on these
 * pages, with no wrong turns and no extra reads. A target missing from the snapshot
 * is looked up once more in a fresh snapshot; still missing, the driver stops and
 * claims nothing (an honest stop). Loopback fixtures only.
 */
import type { Claim } from "../h2h/outcome.js";
import type { ActionTask } from "../h2h/tasks.js";
import { findRef, parseSnapshot, type SnapNode } from "./snapshot.js";

export interface AbRunner {
  /** Run one agent-browser command (args after the binary and the global flags). */
  run(args: string[]): Promise<{ ok: boolean; out: string }>;
}

export type AbStep =
  | { op: "fill"; role: string; name: string; value: string }
  | { op: "click"; role: string; name: string }
  | { op: "select"; role: string; name: string; value: string }
  | { op: "check"; role: string; name: string }
  | { op: "waitText"; text: string }
  | { op: "waitNav" };

export interface AbSpec {
  startUrl: string;
  steps: AbStep[];
  /** Text the final page must show for the claim to be "done". */
  verifyText?: string;
  /** login.check: the node that means signed in, and the one that means signed out. */
  login?: { inRole: string; inName: string; outRole: string; outName: string };
}

const s = (v: unknown) => (typeof v === "string" ? v : "");

export function abActionSpec(task: ActionTask, given: Record<string, unknown>): AbSpec {
  const base = s(given.base).replace(/\/$/, "");
  const inp = (given.inputs ?? {}) as Record<string, unknown>;
  switch (task.scriptId) {
    case "x.post":
    case "x.reply": {
      const reply = task.scriptId === "x.reply";
      return {
        startUrl: reply ? s(inp.statusUrl) : `${base}/home`,
        steps: [
          { op: "fill", role: "textbox", name: reply ? "Post your reply" : "Post text", value: s(inp.text) },
          { op: "click", role: "button", name: reply ? "Reply" : "Post" },
          { op: "waitText", text: "View" },
          { op: "click", role: "link", name: "View" },
          { op: "waitNav" },
        ],
        verifyText: s(inp.text),
      };
    }
    case "linkedin.post":
      return {
        startUrl: `${base}/feed/`,
        steps: [
          { op: "click", role: "button", name: "Start a post" },
          { op: "waitText", text: "Create a post" },
          { op: "fill", role: "textbox", name: "Text editor for creating content", value: s(inp.text) },
          { op: "click", role: "button", name: "Post" },
          { op: "waitText", text: "View post" },
          { op: "click", role: "link", name: "View post" },
          { op: "waitNav" },
        ],
        verifyText: s(inp.text),
      };
    case "reddit.comment":
      return {
        startUrl: s(inp.threadUrl),
        steps: [
          { op: "click", role: "button", name: "Join the conversation" },
          { op: "fill", role: "textbox", name: "Comment", value: s(inp.text) },
          { op: "click", role: "button", name: "Comment" },
          { op: "waitNav" },
        ],
        verifyText: s(inp.text),
      };
    case "reddit.post":
      return {
        startUrl: `${base}/r/${s(inp.subreddit) || "fixturelab"}/submit`,
        steps: [
          { op: "fill", role: "textbox", name: "Title", value: s(inp.title) },
          { op: "fill", role: "textbox", name: "Body", value: s(inp.body) },
          { op: "click", role: "button", name: "Post" },
          { op: "waitNav" },
        ],
        verifyText: s(inp.title),
      };
    case "form.contact":
      return {
        startUrl: `${base}/contact`,
        steps: [
          { op: "fill", role: "textbox", name: "Full name", value: s(inp.name) },
          { op: "fill", role: "textbox", name: "Email", value: s(inp.email) },
          { op: "select", role: "combobox", name: "Topic", value: s(inp.topic) },
          { op: "fill", role: "textbox", name: "Message", value: s(inp.message) },
          { op: "check", role: "checkbox", name: "I agree to be contacted" },
          { op: "click", role: "button", name: "Send message" },
          { op: "waitNav" },
        ],
        verifyText: "Thank you",
      };
    case "login.check":
      return { startUrl: `${base}/home`, steps: [], login: { inRole: "button", inName: "Account menu", outRole: "heading", outName: "Sign in" } };
    default:
      throw new Error(`no agent-browser plan for ${task.scriptId}`);
  }
}

export interface AbCall {
  args: string[];
  ok: boolean;
  out: string;
  ms: number;
}

export interface AbActionOutcome {
  claim: Claim;
  /** agent-browser commands issued, including open and close. */
  commands: number;
  /** Characters of every snapshot the driver read (what an agent would have to read). */
  snapshotChars: number;
  /** Characters of all command output. */
  outputChars: number;
  calls: AbCall[];
  error?: string;
}

class Stop extends Error {
  constructor(readonly status: string, msg: string) {
    super(msg);
  }
}

export async function runAbAction(task: ActionTask, given: Record<string, unknown>, runner: AbRunner): Promise<AbActionOutcome> {
  const spec = abActionSpec(task, given);
  const calls: AbCall[] = [];
  const exec = async (args: string[]) => {
    const t0 = Date.now();
    let r: { ok: boolean; out: string };
    try {
      r = await runner.run(args);
    } catch (e) {
      r = { ok: false, out: e instanceof Error ? e.message : String(e) };
    }
    calls.push({ args, ok: r.ok, out: r.out, ms: Date.now() - t0 });
    return r;
  };
  const must = async (args: string[]) => {
    const r = await exec(args);
    if (!r.ok) throw new Stop("command_failed", `${args[0]} failed: ${r.out.trim().slice(0, 200)}`);
    return r;
  };
  let nodes: SnapNode[] = [];
  const snapshot = async () => {
    nodes = parseSnapshot((await must(["snapshot", "-i"])).out);
  };
  const ref = async (role: string, name: string) => {
    let r = findRef(nodes, { role, name });
    if (!r) {
      await snapshot();
      r = findRef(nodes, { role, name });
    }
    if (!r) throw new Stop("target_not_found", `no ${role} "${name}" in the snapshot`);
    return `@${r}`;
  };

  let claim: Claim = {};
  let error: string | undefined;
  try {
    await must(["open", spec.startUrl]);
    await snapshot();
    if (spec.login) {
      const l = spec.login;
      const read = () => (findRef(nodes, { role: l.inRole, name: l.inName }) ? "logged_in" : findRef(nodes, { role: l.outRole, name: l.outName }) ? "logged_out" : undefined);
      let state = read();
      if (!state) {
        await snapshot();
        state = read();
      }
      claim = state ? { done: true, status: "checked", loginState: state } : { done: false, status: "unknown" };
    } else {
      let lastUrl = spec.startUrl;
      for (const st of spec.steps) {
        switch (st.op) {
          case "fill": await must(["fill", await ref(st.role, st.name), st.value]); break;
          case "click": await must(["click", await ref(st.role, st.name)]); break;
          case "check": await must(["check", await ref(st.role, st.name)]); break;
          case "select": await must(["select", await ref(st.role, st.name), "--by", "value", "--", st.value]); break;
          case "waitText": await must(["wait", "--text", st.text]); break;
          case "waitNav": await must(["wait", "--fn", `location.href !== ${JSON.stringify(lastUrl)}`]); break;
        }
      }
      const url = (await must(["get", "url"])).out.trim().split("\n").pop()!.trim();
      lastUrl = url;
      const verified = spec.verifyText ? (await exec(["wait", "--text", spec.verifyText])).ok : true;
      const done = verified && url !== spec.startUrl;
      claim = { done, status: done ? "succeeded" : "unverified", url };
    }
  } catch (e) {
    const st = e instanceof Stop ? e.status : "error";
    error = e instanceof Error ? e.message : String(e);
    claim = { done: false, status: st };
  } finally {
    await exec(["close"]);
  }
  const sum = (cs: AbCall[]) => cs.reduce((n, c) => n + c.out.length, 0);
  return {
    claim, commands: calls.length, snapshotChars: sum(calls.filter((c) => c.args[0] === "snapshot")), outputChars: sum(calls), calls,
    ...(error ? { error } : {}),
  };
}
