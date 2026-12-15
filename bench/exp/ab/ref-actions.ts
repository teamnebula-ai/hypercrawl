/**
 * HyperCrawl ref steps (HYPERCRAWL_SNAPSHOT=1) on the h2h action tasks, driven by the SAME
 * fixed role/name plan as the agent-browser driver (abActionSpec): open a session,
 * observe, then one hypercrawl_act action=step per plan step by role+name from the
 * latest snapshotId. An irreversible step returns needs_confirmation; the driver repeats
 * it once with confirm:true (counted). A target missing from the page is looked up once
 * more after a fresh observe; still missing, the driver stops and claims nothing.
 * The session is always closed. Loopback fixtures only.
 */
import type { Claim } from "../h2h/outcome.js";
import type { ToolResult } from "../h2h/session.js";
import type { ActionTask } from "../h2h/tasks.js";
import { abActionSpec } from "./actions.js";

export interface RefSession {
  call(tool: string, args: Record<string, unknown>, timeoutMs: number): Promise<ToolResult>;
}

export interface RefActionOutcome {
  claim: Claim;
  /** Tool calls, open and close included. */
  calls: number;
  /** hypercrawl_act action=step calls (a confirmed repeat counts). */
  steps: number;
  /** needs_confirmation answers that were repeated with confirm:true. */
  confirmations: number;
  /** Characters of every tool result the driver read. */
  outputChars: number;
  error?: string;
}

export interface ObserveView {
  snapshotId: string;
  url: string;
  text: string;
}

/** The header line `snapshotId: <id> · <url> · ...` and the tree under it. */
export function parseObserve(text: string): ObserveView | null {
  const nl = text.indexOf("\n");
  const head = nl === -1 ? text : text.slice(0, nl);
  const m = /^snapshotId: (\S+) · (\S+) · /.exec(head);
  if (!m) return null;
  return { snapshotId: m[1]!, url: m[2]!, text: nl === -1 ? "" : text.slice(nl + 1) };
}

/** A snapshot read: the whole text on success; a refused read's code and error. */
export function parseSnapshotRead(r: { isError: boolean; text: string }): { text: string | null; error?: string } {
  if (!r.isError) return { text: r.text };
  try {
    const b = JSON.parse(r.text) as { code?: string; error?: string };
    return { text: null, error: [b.code, b.error].filter(Boolean).join(": ") || r.text.slice(0, 300) };
  } catch {
    return { text: null, error: r.text.slice(0, 300) };
  }
}

class Stop extends Error {
  constructor(readonly status: string, msg: string) {
    super(msg);
  }
}

const parse = (t: string): Record<string, unknown> => {
  try {
    return JSON.parse(t) as Record<string, unknown>;
  } catch {
    return {};
  }
};

export async function runRefAction(
  task: ActionTask, given: Record<string, unknown>, session: RefSession, opts: { timeoutMs?: number } = {},
): Promise<RefActionOutcome> {
  const spec = abActionSpec(task, given);
  const timeout = opts.timeoutMs ?? 60_000;
  let calls = 0;
  let steps = 0;
  let confirmations = 0;
  let outputChars = 0;
  const call = async (tool: string, args: Record<string, unknown>) => {
    calls++;
    let r: ToolResult;
    try {
      r = await session.call(tool, args, timeout);
    } catch (e) {
      r = { isError: true, text: e instanceof Error ? e.message : String(e) };
    }
    outputChars += r.text.length;
    return r;
  };

  let sessionId: string | undefined;
  let view: ObserveView = { snapshotId: "", url: spec.startUrl, text: "" };
  /** The last step already reported a navigation (an agent reading it would not wait again). */
  let navigated = false;
  const observe = async () => {
    const r = await call("hypercrawl_act", { action: "observe", sessionId });
    const v = r.isError ? null : parseObserve(r.text);
    if (!v) throw new Stop("observe_failed", `observe failed: ${r.text.slice(0, 200)}`);
    view = v;
  };
  const step = async (req: Record<string, unknown>, retried = false): Promise<void> => {
    steps++;
    const r = await call("hypercrawl_act", { action: "step", sessionId, snapshotId: view.snapshotId, ...req });
    const b = parse(r.text);
    if (!r.isError && b.ok === true) {
      view = { ...view, snapshotId: String(b.snapshotId), url: String(b.url ?? view.url) };
      navigated = b.urlChanged === true;
      return;
    }
    const code = typeof b.code === "string" ? b.code : "error";
    if (code === "needs_confirmation" && req.confirm !== true) {
      confirmations++;
      return step({ ...req, confirm: true }, retried);
    }
    if ((code === "not_found" || code === "stale_ref") && !retried) {
      await observe();
      return step(req, true);
    }
    throw new Stop(code, `${String(req.op)} ${req.role ? `${String(req.role)} "${String(req.name)}"` : ""}: ${String(b.message ?? r.text).slice(0, 200)}`);
  };

  let claim: Claim = {};
  let error: string | undefined;
  try {
    const open = await call("hypercrawl_session", { action: "open", url: spec.startUrl });
    const id = parse(open.text).sessionId;
    if (open.isError || typeof id !== "string") throw new Stop("open_failed", `open failed: ${open.text.slice(0, 200)}`);
    sessionId = id;
    await observe();
    if (spec.login) {
      const l = spec.login;
      const has = (role: string, name: string) => view.text.includes(role === "heading" ? `# ${name}` : `${role} "${name}"`);
      const state = has(l.inRole, l.inName) ? "logged_in" : has(l.outRole, l.outName) ? "logged_out" : undefined;
      claim = state ? { done: true, status: "checked", loginState: state } : { done: false, status: "unknown" };
    } else {
      for (const st of spec.steps) {
        switch (st.op) {
          case "fill": await step({ op: "fill", role: st.role, name: st.name, text: st.value }); break;
          case "click": await step({ op: "click", role: st.role, name: st.name }); break;
          case "check": await step({ op: "click", role: st.role, name: st.name }); break;
          case "select": await step({ op: "select", role: st.role, name: st.name, value: st.value }); break;
          case "waitText": await step({ op: "wait", text: st.text }); break;
          case "waitNav": if (!navigated) await step({ op: "wait", urlChange: true }); break;
        }
      }
      await observe();
      const verified = spec.verifyText ? view.text.includes(spec.verifyText) : true;
      const done = verified && view.url !== spec.startUrl;
      claim = { done, status: done ? "succeeded" : "unverified", url: view.url };
    }
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
    claim = { done: false, status: e instanceof Stop ? e.status : "error" };
  } finally {
    if (sessionId) await call("hypercrawl_session", { action: "close", sessionId });
  }
  return { claim, calls, steps, confirmations, outputChars, ...(error ? { error } : {}) };
}
