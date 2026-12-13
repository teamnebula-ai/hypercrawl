// Types for capture.js, which ships as plain JS so the extension loads unpacked.

export interface CollectorCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Lax" | "Strict" | "None" | "unspecified";
}

export function mapCookie(c: unknown): CollectorCookie;
export function isLinkedInDomain(domain: unknown): boolean;
export function refuseLinkedInCookies(domain: unknown, cookies?: { domain?: unknown }[]): void;
export function sessionDomainForUrl(url: string): string | null;
export function checkServerUrl(raw: string): string;
export function collectSiteCookies(
  cookiesApi: { getAll(q: { domain?: string; url?: string }): Promise<unknown[]> },
  pageUrl: string,
  domain: string,
): Promise<CollectorCookie[]>;
export function pushSession(opts: {
  serverUrl: string;
  apiKey: string;
  domain: string;
  cookies: CollectorCookie[];
  userAgent?: string;
  localStorage?: Array<{ origin: string; localStorage: Array<{ name: string; value: string }> }>;
  enrollPool?: boolean;
  fetchFn?: (url: string, init: RequestInit) => Promise<Response>;
}): Promise<{ domain: string; cookieCount: number; droppedOversized: string[]; profile?: { account: string; storedIn: string }; pool?: { platform: string; label: string } }>;
