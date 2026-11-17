import { z } from "zod";

// Node clamps invalid or overflowing deadlines to 1ms.
export function isBridgeTimeout(timeoutMs: number): boolean {
  return Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2_147_483_647;
}

export const CookieSchema = z.object({
  name: z.string(),
  value: z.string(),
  domain: z.string(),
  path: z.string(),
  expires: z.number().optional(),
  httpOnly: z.boolean().optional(),
  secure: z.boolean().optional(),
  sameSite: z.enum(["Lax", "Strict", "None", "unspecified"]).optional(),
});
export type Cookie = z.infer<typeof CookieSchema>;

const PEOPLE_SEARCH_PATH = /^\/search\/results\/people\/?$/;
const MEMBER_URN = /^[A-Za-z0-9_-]{10,64}$/;

/**
 * One member's connections list is the only search page allowed: connectionOf
 * names exactly one member, and only network, page and LinkedIn's own origin
 * marker may accompany it. Keywords, tracking tokens and other filters are refused.
 */
function canonicalPeopleSearch(url: URL): string {
  const allowed = new Set(["connectionOf", "network", "page", "origin"]);
  const keys = [...url.searchParams.keys()];
  if (keys.some(key => !allowed.has(key)) || new Set(keys).size !== keys.length) throw new Error("collector_url_not_allowed");
  const json = (raw: string | null): unknown => {
    if (raw === null) return undefined;
    try { return JSON.parse(raw); } catch { throw new Error("collector_url_not_allowed"); }
  };
  const members = json(url.searchParams.get("connectionOf"));
  if (!Array.isArray(members) || members.length !== 1 || typeof members[0] !== "string" || !MEMBER_URN.test(members[0])) {
    throw new Error("collector_url_not_allowed");
  }
  const network = json(url.searchParams.get("network"));
  if (network !== undefined && (!Array.isArray(network) || network.length === 0 || network.length > 3 ||
    new Set(network).size !== network.length || network.some(n => !["F", "S", "O"].includes(n as string)))) {
    throw new Error("collector_url_not_allowed");
  }
  const rawPage = url.searchParams.get("page");
  const page = rawPage === null ? 1 : /^\d{1,3}$/.test(rawPage) ? Number(rawPage) : 0;
  if (page < 1 || page > 100) throw new Error("collector_url_not_allowed");
  const origin = url.searchParams.get("origin");
  if (origin !== null && !/^[A-Z_]{1,64}$/.test(origin)) throw new Error("collector_url_not_allowed");
  let query = `connectionOf=${encodeURIComponent(JSON.stringify(members))}`;
  if (network !== undefined) query += `&network=${encodeURIComponent(JSON.stringify(network))}`;
  if (page > 1) query += `&page=${page}`;
  return `https://www.linkedin.com/search/results/people/?${query}`;
}

/** Read-only navigation is deliberately narrower than the cookie domain allowlist. */
export function normalizeLinkedInReadUrl(value: string): string {
  const url = new URL(value);
  if (!/^https:\/\/(?:www\.)?linkedin\.com\//i.test(value)
    || url.protocol !== "https:" || !["www.linkedin.com", "linkedin.com"].includes(url.hostname)
    || url.port || url.username || url.password || url.hash) {
    throw new Error("collector_url_not_allowed");
  }
  if (PEOPLE_SEARCH_PATH.test(url.pathname)) return canonicalPeopleSearch(url);
  if (url.search || !/^\/(?:feed|in\/[\w-]+|company\/[\w-]+|school\/[\w-]+|mynetwork(?:\/(?:grow|invitation-manager)(?:\/[\w-]+)*)?|feed\/update\/urn:li:(?:activity|share|ugcPost):[0-9]+|posts\/[\w%-]+|company\/[\w-]+\/admin(?:\/[\w-]+)*)\/?$/.test(url.pathname)) {
    throw new Error("collector_url_not_allowed");
  }
  url.hostname = "www.linkedin.com";
  url.pathname = url.pathname.replace(/\/$/, "") + "/";
  return url.href;
}

export function isLinkedInPeopleSearchUrl(value: string): boolean {
  try { return PEOPLE_SEARCH_PATH.test(new URL(normalizeLinkedInReadUrl(value)).pathname); } catch { return false; }
}

export const LinkedInPersonSchema = z.object({
  name: z.string().max(512),
  headline: z.string().max(2048),
  location: z.string().max(512),
  degree: z.string().max(16),
  profileUrl: z.string().max(512),
});
export type LinkedInPerson = z.infer<typeof LinkedInPersonSchema>;

export const PageReadResultSchema = z.object({
  url: z.string().max(4096),
  title: z.string().max(4096),
  html: z.string().max(1_048_576),
  text: z.string().max(1_048_576),
  authenticated: z.literal(true),
  source: z.literal("chrome-profile"),
});
export type PageReadResult = z.infer<typeof PageReadResultSchema>;

export const RequestSchema = z.discriminatedUnion("type", [
  z.object({ id: z.string().min(1), type: z.literal("ping") }),
  z.object({ id: z.string().min(1), type: z.literal("cookies.pull"), domain: z.string().min(1) }),
  z.object({ id: z.string().min(1), type: z.literal("page.read"), url: z.string().max(4096) }),
]);
export type Request = z.infer<typeof RequestSchema>;

export const ResponseSchema = z.discriminatedUnion("ok", [
  z.object({ id: z.string(), ok: z.literal(true), result: z.unknown() }),
  z.object({ id: z.string(), ok: z.literal(false), error: z.string() }),
]);
export type Response = z.infer<typeof ResponseSchema>;

// Distributive Omit so the union is preserved (not collapsed into an intersection).
type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;
export type RequestBody = DistributiveOmit<Request, "id">;

export type BridgeHandlers = {
  ping?: () => Promise<unknown> | unknown;
  cookiesPull?: (domain: string) => Promise<Cookie[]> | Cookie[];
  pageRead?: (url: string) => Promise<PageReadResult> | PageReadResult;
};
