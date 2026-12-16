// Types for server.js, which ships as plain JS so the extension loads unpacked.

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;
export function failure(reason: string, message: string): Error & { reason: string };
export const TIMEOUT_MS: number;
export const RETRY_MS: number;
export function postJson(url: string, opts: {
  apiKey: string;
  body: unknown;
  explain(status: number, detail: string): string;
  retry?: boolean;
  fetchFn?: FetchFn;
  timeoutMs?: number;
  retryMs?: number;
}): Promise<Record<string, unknown>>;
