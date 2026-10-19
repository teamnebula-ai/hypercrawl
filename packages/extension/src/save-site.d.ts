// Types for save-site.js, which ships as plain JS so the extension loads unpacked.

export interface SiteView {
  mode: "none" | "linkedin" | "site";
  /** LinkedIn only: the Connect/Disconnect LinkedIn page-read button. */
  secondary?: string;
  button: string;
  enabled: boolean;
  hint: string;
}

export function siteView(
  domain: string | null,
  opts?: { linkedinConnected?: boolean; hasServer?: boolean; savedAt?: Record<string, number>; now?: number },
): SiteView;
export function allowSite(allow: unknown, domain: string): string[];
export function saveSite(opts: {
  cookiesApi: { getAll(q: { domain?: string; url?: string }): Promise<unknown[]> };
  storage: {
    get(keys: string[]): Promise<Record<string, unknown>>;
    set(patch: Record<string, unknown>): Promise<void>;
  };
  tabUrl: string;
  domain: string;
  fetchFn?: (url: string, init: RequestInit) => Promise<Response>;
  userAgent?: string;
  localStorage?: StoredOrigin[];
  now?: number;
}): Promise<{ message: string }>;
export interface StoredOrigin { origin: string; localStorage: Array<{ name: string; value: string }> }
export const MAX_STORAGE_KEYS: number;
export const MAX_STORAGE_BYTES: number;
export function readTabStorage(): { origin: string; items: Array<{ name: string; value: string }> };
export function collectSiteStorage(opts: {
  scripting: { executeScript(injection: unknown): Promise<Array<{ frameId: number; result?: unknown }>> } | undefined;
  tabId: number | null;
  domain: string;
}): Promise<StoredOrigin[]>;
