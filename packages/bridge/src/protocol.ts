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
const JOB_VIEW_PATH = /^\/jobs\/view\/(\d{1,20})\/?$/;
const JOB_SEARCH_PATH = /^\/jobs\/search\/?$/;
const JOB_COLLECTIONS_PATH = /^\/jobs\/collections(?:\/([A-Za-z0-9][\w-]{0,63}))?\/?$/;
const JOB_QUERY_KEYS = ["currentJobId", "keywords", "location", "geoId", "start", "origin"] as const;
/** Params LinkedIn appends after navigation. They are not part of the requested page. */
const JOB_TRACKING_KEYS = new Set(["trk", "trackingId", "refId", "eBP", "lipi", "trkEmail", "originalSubdomain", "position", "pageNum", "refresh", "sid"]);

function jobText(value: string): boolean {
  return value.length >= 1 && value.length <= 200 && !/[\u0000-\u001f\u007f<>]/.test(value) && !/:\/\//.test(value);
}

function canonicalQuery(pairs: Array<[string, string]>): string {
  return pairs.map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join("&");
}

/**
 * Job pages stay on the same allowlist as other LinkedIn reads. A view is one
 * numeric id. Search and collections may name the open job and the search
 * itself; anything else in the query is refused. `lenient` only drops tracking
 * params LinkedIn adds after the navigation.
 */
function canonicalJobReadUrl(url: URL, lenient: boolean): string {
  const view = JOB_VIEW_PATH.exec(url.pathname);
  const collections = JOB_COLLECTIONS_PATH.exec(url.pathname);
  const search = JOB_SEARCH_PATH.test(url.pathname);
  if (!view && !search && !collections) throw new Error("collector_url_not_allowed");
  const keys = [...url.searchParams.keys()];
  if (new Set(keys).size !== keys.length) throw new Error("collector_url_not_allowed");
  if (!lenient && keys.some(key => JOB_TRACKING_KEYS.has(key))) throw new Error("collector_url_not_allowed");
  const identity = keys.filter(key => !JOB_TRACKING_KEYS.has(key));
  if (view) {
    if (identity.length || (!lenient && keys.length)) throw new Error("collector_url_not_allowed");
    return `https://www.linkedin.com/jobs/view/${view[1]}/`;
  }
  if (identity.some(key => !(JOB_QUERY_KEYS as readonly string[]).includes(key))) throw new Error("collector_url_not_allowed");
  const currentJobId = url.searchParams.get("currentJobId");
  if (currentJobId !== null && !/^\d{1,20}$/.test(currentJobId)) throw new Error("collector_url_not_allowed");
  const keywords = url.searchParams.get("keywords");
  if (keywords !== null && !jobText(keywords)) throw new Error("collector_url_not_allowed");
  const location = url.searchParams.get("location");
  if (location !== null && !jobText(location)) throw new Error("collector_url_not_allowed");
  const geoId = url.searchParams.get("geoId");
  if (geoId !== null && !/^\d{1,15}$/.test(geoId)) throw new Error("collector_url_not_allowed");
  const rawStart = url.searchParams.get("start");
  const start = rawStart === null ? null : /^\d{1,4}$/.test(rawStart) ? Number(rawStart) : -1;
  if (start !== null && (start < 0 || start > 1000)) throw new Error("collector_url_not_allowed");
  const origin = url.searchParams.get("origin");
  if (origin !== null && !/^[A-Z0-9_]{1,64}$/.test(origin)) throw new Error("collector_url_not_allowed");
  const slug = collections?.[1];
  const pathname = search ? "/jobs/search/" : slug ? `/jobs/collections/${slug}/` : "/jobs/collections/";
  const query = canonicalQuery([
    ...(currentJobId ? [["currentJobId", currentJobId] as [string, string]] : []),
    ...(keywords ? [["keywords", keywords] as [string, string]] : []),
    ...(location ? [["location", location] as [string, string]] : []),
    ...(geoId ? [["geoId", geoId] as [string, string]] : []),
    ...(start ? [["start", String(start)] as [string, string]] : []),
    ...(origin ? [["origin", origin] as [string, string]] : []),
  ]);
  return `https://www.linkedin.com${pathname}${query ? `?${query}` : ""}`;
}

function isJobReadPath(pathname: string): boolean {
  return JOB_VIEW_PATH.test(pathname) || JOB_SEARCH_PATH.test(pathname) || JOB_COLLECTIONS_PATH.test(pathname);
}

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
export function normalizeLinkedInReadUrl(value: string, opts: { lenient?: boolean } = {}): string {
  const url = new URL(value);
  if (!/^https:\/\/(?:www\.)?linkedin\.com\//i.test(value)
    || url.protocol !== "https:" || !["www.linkedin.com", "linkedin.com"].includes(url.hostname)
    || url.port || url.username || url.password) {
    throw new Error("collector_url_not_allowed");
  }
  if (PEOPLE_SEARCH_PATH.test(url.pathname)) {
    if (url.hash) throw new Error("collector_url_not_allowed");
    return canonicalPeopleSearch(url);
  }
  if (isJobReadPath(url.pathname)) {
    if (url.hash && !opts.lenient) throw new Error("collector_url_not_allowed");
    return canonicalJobReadUrl(url, opts.lenient === true);
  }
  if (url.hash || url.search || !/^\/(?:feed|in\/[\w-]+|company\/[\w-]+|school\/[\w-]+|mynetwork(?:\/(?:grow|invitation-manager)(?:\/[\w-]+)*)?|feed\/update\/urn:li:(?:activity|share|ugcPost):[0-9]+|posts\/[\w%-]+|company\/[\w-]+\/admin(?:\/[\w-]+)*)\/?$/.test(url.pathname)) {
    throw new Error("collector_url_not_allowed");
  }
  url.hostname = "www.linkedin.com";
  url.pathname = url.pathname.replace(/\/$/, "") + "/";
  return url.href;
}

/** True when the URL is one of the job pages the read allowlist accepts. */
export function isLinkedInJobUrl(value: string): boolean {
  try {
    return /^\/jobs\/(?:view\/\d{1,20}\/|search\/|collections(?:\/[A-Za-z0-9][\w-]{0,63})?\/)$/.test(new URL(normalizeLinkedInReadUrl(value)).pathname);
  } catch { return false; }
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

/** What the broker returns: Chrome's snapshot, or the Mac's own LinkedIn browser (linkedin-local.ts). */
export const LinkedInReadPageSchema = PageReadResultSchema.extend({ source: z.enum(["chrome-profile", "local-browser"]) });
export type LinkedInReadPage = z.infer<typeof LinkedInReadPageSchema>;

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
