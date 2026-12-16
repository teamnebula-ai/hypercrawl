// Types for flow-log.js, which ships as plain JS so the extension loads unpacked.
import type { FetchFn } from "./server.js";

export const KEEP: number;
export interface FlowLog { track<T>(flow: string, site: string | null, run: () => Promise<T>): Promise<T> }
export function createFlowLog(opts: {
  storage: { get(keys: string[]): Promise<Record<string, unknown>>; set(patch: Record<string, unknown>): Promise<void> };
  version: string;
  fetchFn?: FetchFn;
  now?: () => number;
}): FlowLog;
