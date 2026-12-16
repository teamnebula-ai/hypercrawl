// Types for actions.js, which ships as plain JS so the extension loads unpacked.
import type { FlowLog } from "./flow-log.js";
import type { FetchFn } from "./server.js";

export interface Action { domain: string; state: "running" | "ok" | "err"; text: string; at: number }
export const SHOW_MS: number;
export function lastResult(action: Action | undefined, domain: string | null, now?: number): { text: string; kind: string; running: boolean } | null;
export type ActionReply = { ok: true; message: string } | { ok: false; error: string };
export function createActionHandler(api: unknown, opts: {
  log: FlowLog;
  userAgent: string;
  fetchFn?: FetchFn;
  formatTime?: (iso: string) => string;
  now?: () => number;
}): (msg: unknown, sender: { id?: string; tab?: unknown }) => Promise<ActionReply | undefined>;
