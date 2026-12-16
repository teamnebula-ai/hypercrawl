// Types for scrape-page.js, which ships as plain JS so the extension loads unpacked.

type FetchFn = (url: string, init: RequestInit) => Promise<Response>;
interface Scripting { executeScript(injection: unknown): Promise<Array<{ result?: unknown }>> }
interface Storage { get(keys: string[]): Promise<Record<string, unknown>> }

export function scrapePage(opts: {
  scripting: Scripting;
  storage: Storage;
  tabId: number;
  tabUrl: string;
  fetchFn?: FetchFn;
  formatTime?: (iso: string) => string;
}): Promise<{ message: string; datasetId: string }>;
