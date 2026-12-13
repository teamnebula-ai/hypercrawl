import { egressFetch } from "./egress.js";
import { isLinkedInUrl, LINKEDIN_PROFILE_REQUIRED } from "./linkedin-session.js";
export interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

export interface ApiReplayResult {
  ok: boolean;
  status: number;
  data: unknown;
}

export interface ReplayOptions {
  cookies?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export async function replayApi(
  req: CapturedRequest,
  opts: ReplayOptions = {},
): Promise<ApiReplayResult> {
  if (isLinkedInUrl(req.url)) throw new Error(LINKEDIN_PROFILE_REQUIRED);
  const fetchImpl = opts.fetchImpl ?? egressFetch;
  const timeoutMs = opts.timeoutMs ?? 15_000;

  const headers: Record<string, string> = { ...req.headers };
  if (opts.cookies !== undefined) {
    // Drop any captured cookie header (any casing) so the fresh value wins.
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === "cookie") delete headers[key];
    }
    headers.Cookie = opts.cookies;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const init: RequestInit = {
      method: req.method,
      headers,
      signal: controller.signal,
    };
    if (req.body !== undefined) init.body = req.body;

    let res: Response;
    try {
      res = await fetchImpl(req.url, init);
    } catch {
      // No HTTP response at all (network down, DNS failure, abort/timeout). status 0
      // marks "never reached the server", distinct from an HTTP error response below.
      return { ok: false, status: 0, data: null };
    }

    // We have a real response — preserve its status even when the body isn't JSON
    // (e.g. a 403/HTML block page), so a block-aware caller can distinguish an HTTP
    // error from a network failure.
    try {
      const data: unknown = await res.json();
      return { ok: res.ok, status: res.status, data };
    } catch {
      return { ok: res.ok, status: res.status, data: null };
    }
  } finally {
    clearTimeout(timer);
  }
}

export interface ApiTemplateMeta {
  domain: string;
  url_pattern: string;
  type: "api";
  version: number;
  generated_at: string;
  request: CapturedRequest;
}

const VOLATILE_HEADERS = new Set(["cookie", "authorization", "proxy-authorization"]);
const SAFE_PUBLIC_HEADERS = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "cache-control",
  "content-type",
  "dnt",
  "origin",
  "pragma",
  "priority",
  "referer",
  "upgrade-insecure-requests",
  "user-agent",
]);
const SENSITIVE_NAME = /(?:auth|cookie|csrf|xsrf|token|secret|session|signature|api[-_]?key)/i;

/** True when a replay header carries caller-specific credentials. */
export function isVolatileReplayHeader(header: string): boolean {
  const normalized = header.toLowerCase();
  return VOLATILE_HEADERS.has(normalized) || SENSITIVE_NAME.test(normalized);
}

/** Cache only replay templates that are explicit public, bodyless GETs. */
export function isCacheSafeReplayRequest(req: CapturedRequest): boolean {
  if (req.method.toUpperCase() !== "GET" || req.body !== undefined) return false;
  let parsed: URL;
  try {
    parsed = new URL(req.url);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  // Signed URLs use provider-specific parameter names (for example `sig`).
  // Treat every query-bearing replay as dynamic unless a future contract adds
  // an explicit public-cache marker.
  if (parsed.search.length > 0) return false;
  return Object.keys(req.headers).every((header) => {
    const normalized = header.toLowerCase();
    if (isVolatileReplayHeader(normalized)) return false;
    return SAFE_PUBLIC_HEADERS.has(normalized) || normalized.startsWith("sec-");
  });
}

export function toApiTemplateMeta(
  domain: string,
  urlPattern: string,
  req: CapturedRequest,
  now: () => Date,
): ApiTemplateMeta {
  // Omit cookie/authorization — they are supplied fresh at replay via ReplayOptions.cookies.
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (isVolatileReplayHeader(key)) continue;
    headers[key] = value;
  }

  const request: CapturedRequest = { url: req.url, method: req.method, headers };
  if (req.body !== undefined) request.body = req.body;

  return {
    domain,
    url_pattern: urlPattern,
    type: "api",
    version: 1,
    generated_at: now().toISOString(),
    request,
  };
}
