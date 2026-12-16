// Types for linkedin-save.js, which ships as plain JS so the extension loads unpacked.

type Storage = {
  get(keys: string[]): Promise<Record<string, unknown>>;
  set(patch: Record<string, unknown>): Promise<void>;
};

export const REFRESH_MS: number;
export function saveLinkedInLogin(opts: {
  cookiesApi: { getAll(q: { domain: string }): Promise<unknown[]> };
  storage: Storage;
  userAgent: string;
  fetchFn?: (url: string, init: RequestInit) => Promise<Response>;
  now?: number;
}): Promise<{ message: string }>;
export function linkedInLoginForMac(opts: {
  cookiesApi: { getAll(q: { domain: string }): Promise<unknown[]> };
  storage: Storage;
}): Promise<Array<{ name: string; value: string; domain: string }>>;
export function createLinkedInRefresher(opts: {
  storage: Storage;
  send(): Promise<void>;
  schedule(when: number): void;
  now?: () => number;
}): {
  onChanged(change: { removed?: boolean; cookie?: { name: string; domain: string } }): Promise<void>;
  flush(): Promise<void>;
};
