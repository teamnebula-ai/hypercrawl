/**
 * Playwright storageState shape shared across core, registry, and CLI.
 * Cookie values stay opaque (`unknown[]`) at this boundary; typed cookies
 * belong in callers that build them (see StorageStateCookie).
 */
export interface StorageState {
  cookies: unknown[];
  origins: unknown[];
}

/** One cookie entry when a caller builds a StorageState from bridge cookies. */
export interface StorageStateCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: "Lax" | "Strict" | "None";
}
