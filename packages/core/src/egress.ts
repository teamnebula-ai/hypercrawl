/**
 * The single outbound-network (egress) policy.
 *
 * Every URL HyperCrawl dials on a caller's behalf — crawls, browser navigations,
 * downloads, the anonymous *_public tools and tenant webhooks — is checked here, so
 * there is one definition of "a destination we will not reach":
 *
 * - only http: and https: (no file:, data:, ftp:, chrome:, …);
 * - the host must not be, or resolve to, a non-public address: loopback, link-local
 *   (including cloud metadata at 169.254.169.254), RFC1918, CGNAT 100.64/10,
 *   192.0.0.0/24, benchmarking 198.18/15, documentation, multicast, reserved,
 *   unspecified, IPv6 ULA fc00::/7, link-local, and IPv6 forms that embed a private
 *   IPv4 address (IPv4-mapped, NAT64 64:ff9b::/96, 6to4 2002::/16);
 * - every A/AAAA answer is checked, so a name with one public and one private answer
 *   is refused.
 *
 * `HYPERCRAWL_ALLOW_PRIVATE_NETWORK=1` lifts the address checks (never the scheme
 * check) for local development. Callers serving anonymous users or tenant webhooks
 * pass `allowPrivate: false` so the escape hatch never applies to them.
 *
 * This module has no dependencies beyond Node so lightweight packages can import it
 * through the `@hypercrawl/core/egress` subpath without pulling in the browser stack.
 */

import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

export interface EgressAddress {
  address: string;
  family: 4 | 6;
}

/** Resolve a hostname to every A/AAAA answer. Injected in tests. */
export type EgressResolver = (hostname: string) => Promise<EgressAddress[]>;

export interface EgressOptions {
  /** Override DNS resolution (tests, pinned resolvers). */
  resolver?: EgressResolver;
  /**
   * Allow private, loopback and special-use destinations. Defaults to
   * `HYPERCRAWL_ALLOW_PRIVATE_NETWORK=1`. Pass `false` to ignore the env escape hatch.
   */
  allowPrivate?: boolean;
  /** Allowed URL schemes, with trailing colon. Default http: and https:. */
  schemes?: readonly string[];
  /**
   * What to do when the hostname does not resolve (NXDOMAIN, timeout). "deny" fails
   * closed. "allow" lets the caller proceed: nothing can be dialled without an
   * address, and a browser route guard re-checks the request it actually makes.
   * Default "deny".
   */
  unresolved?: "allow" | "deny";
  /** DNS deadline. Default 5000 ms. */
  timeoutMs?: number;
  /**
   * Address literals accepted even though they classify as non-public. For tests and
   * for operator-pinned upstreams only; never fill this from caller input.
   */
  trustedAddresses?: readonly string[];
}

function isTrusted(address: string, options: EgressOptions): boolean {
  const bare = address.replace(/^\[|\]$/g, "").toLowerCase();
  return options.trustedAddresses?.some((a) => a.replace(/^\[|\]$/g, "").toLowerCase() === bare) ?? false;
}

export class EgressDeniedError extends Error {
  readonly code = "EGRESS_DENIED" as const;
  constructor(message: string, readonly url?: string) {
    super(message);
    this.name = "EgressDeniedError";
  }
}

export interface EgressTarget {
  url: URL;
  /** Hostname without IPv6 brackets. */
  hostname: string;
  /** Vetted addresses; empty when unresolved and `unresolved: "allow"`. */
  addresses: EgressAddress[];
}

const DEFAULT_SCHEMES = ["http:", "https:"] as const;
const DEFAULT_DNS_TIMEOUT_MS = 5_000;

/** True when `HYPERCRAWL_ALLOW_PRIVATE_NETWORK=1` (local development only). */
export function isPrivateNetworkAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.HYPERCRAWL_ALLOW_PRIVATE_NETWORK ?? "").trim() === "1";
}

// ---------------------------------------------------------------------------
// Address classification

const V4_RANGES: ReadonlyArray<readonly [string, number, string]> = [
  ["0.0.0.0", 8, "unspecified"],
  ["10.0.0.0", 8, "private (RFC1918)"],
  ["100.64.0.0", 10, "shared address space (CGNAT)"],
  ["127.0.0.0", 8, "loopback"],
  ["169.254.0.0", 16, "link-local"],
  ["172.16.0.0", 12, "private (RFC1918)"],
  ["192.0.0.0", 24, "IETF protocol assignments"],
  ["192.0.2.0", 24, "documentation"],
  ["192.88.99.0", 24, "6to4 relay anycast"],
  ["192.168.0.0", 16, "private (RFC1918)"],
  ["198.18.0.0", 15, "benchmarking"],
  ["198.51.100.0", 24, "documentation"],
  ["203.0.113.0", 24, "documentation"],
  ["224.0.0.0", 4, "multicast"],
  ["240.0.0.0", 4, "reserved"],
];

const v4Lists = V4_RANGES.map(([address, prefix, label]) => {
  const list = new BlockList();
  list.addSubnet(address, prefix, "ipv4");
  return { list, label };
});

/** Why an IPv4 address is refused, or null when it is public. */
function classifyIPv4(ip: string): string | null {
  for (const { list, label } of v4Lists) if (list.check(ip, "ipv4")) return label;
  return null;
}

/** Expand an IPv6 literal into eight 16-bit groups, or null when malformed. */
export function parseIPv6(input: string): number[] | null {
  let ip = input.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (ip.includes("%")) return null; // zone ids are never a valid remote target
  // Trailing dotted quad (::ffff:1.2.3.4, 64:ff9b::10.0.0.1).
  const dotted = ip.match(/^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted) {
    const octets = dotted[2]!.split(".").map(Number);
    if (octets.some((o) => o > 255)) return null;
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    ip = `${dotted[1]}${hi}:${lo}`;
  }
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  const out: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    out.push(Number.parseInt(g, 16));
  }
  return out.length === 8 ? out : null;
}

const v4FromGroups = (hi: number, lo: number): string =>
  `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;

/** Why an IPv6 address is refused, or null when it is public. */
function classifyIPv6(ip: string): string | null {
  const g = parseIPv6(ip);
  if (!g) return "malformed IPv6 address";
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [number, number, number, number, number, number, number, number];
  const zeroPrefix80 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  if (zeroPrefix80 && g5 === 0) {
    if (g6 === 0 && g7 === 0) return "unspecified";
    if (g6 === 0 && g7 === 1) return "loopback";
    return "IPv4-compatible IPv6 (deprecated)";
  }
  // ::ffff:a.b.c.d (IPv4-mapped) and ::ffff:0:a.b.c.d (IPv4-translated).
  if ((zeroPrefix80 && g5 === 0xffff) || (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0)) {
    const inner = classifyIPv4(v4FromGroups(g6, g7));
    return inner ? `IPv4-mapped ${inner}` : null;
  }
  // NAT64 well-known prefix 64:ff9b::/96: DNS64 networks legitimately use it for
  // public IPv4, so only the embedded address decides.
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    const inner = classifyIPv4(v4FromGroups(g6, g7));
    return inner ? `NAT64-embedded ${inner}` : null;
  }
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 1) return "local-use NAT64 (64:ff9b:1::/48)";
  // 6to4 2002::/16 embeds the IPv4 address in bits 16-47.
  if (g0 === 0x2002) {
    const inner = classifyIPv4(v4FromGroups(g1, g2));
    return inner ? `6to4-embedded ${inner}` : null;
  }
  if ((g0 & 0xfe00) === 0xfc00) return "unique local (fc00::/7)";
  if ((g0 & 0xffc0) === 0xfe80) return "link-local (fe80::/10)";
  if ((g0 & 0xffc0) === 0xfec0) return "site-local (fec0::/10)";
  if ((g0 & 0xff00) === 0xff00) return "multicast";
  // Only global unicast 2000::/3 is reachable on the public internet.
  if ((g0 & 0xe000) !== 0x2000) return "reserved IPv6";
  if (g0 === 0x2001 && g1 === 0) return "Teredo (2001::/32)";
  if (g0 === 0x2001 && g1 < 0x200) return "IETF protocol assignments (2001::/23)";
  if (g0 === 0x2001 && g1 === 0xdb8) return "documentation (2001:db8::/32)";
  if (g0 === 0x3fff && g1 < 0x1000) return "documentation (3fff::/20)";
  return null;
}

/**
 * Why an IP address literal is refused (e.g. "loopback"), or null when it is a
 * public unicast address. Unrecognizable input is refused.
 */
export function classifyAddress(address: string): string | null {
  const bare = address.replace(/^\[|\]$/g, "");
  const family = isIP(bare);
  if (family === 4) return classifyIPv4(bare);
  if (family === 6) return classifyIPv6(bare);
  return "not an IP address";
}

/** True when the address literal is a public unicast address. */
export function isPublicAddress(address: string): boolean {
  return classifyAddress(address) === null;
}

// ---------------------------------------------------------------------------
// URL checks

let resolverOverride: EgressResolver | null = null;

/**
 * Replace the default DNS resolver process-wide (tests). Pass null to restore.
 * Explicit `options.resolver` still wins.
 */
export function setEgressResolver(resolver: EgressResolver | null): void {
  resolverOverride = resolver;
}

const systemResolver: EgressResolver = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map(({ address, family }) => ({
    address,
    family: family === 6 ? 6 : 4,
  }));

async function resolveWithDeadline(
  resolver: EgressResolver,
  hostname: string,
  timeoutMs: number,
): Promise<EgressAddress[]> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      resolver(hostname),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`DNS lookup timed out after ${timeoutMs}ms`)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function deny(message: string, url?: string): never {
  throw new EgressDeniedError(`egress denied: ${message}`, url);
}

/** Hostnames that name the local machine without DNS (browsers short-circuit them). */
function isLocalName(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, "");
  return h === "localhost" || h.endsWith(".localhost") || h === "localhost.localdomain";
}

/**
 * The synchronous half of the policy: scheme, local names and IP literals. Returns the
 * parsed URL and bare hostname, or throws {@link EgressDeniedError}. Hostnames that
 * need DNS pass here; use {@link resolveAllowedUrl} for the full check.
 */
export function assertAllowedUrlSync(raw: string | URL, options: EgressOptions = {}): { url: URL; hostname: string } {
  let url: URL;
  try {
    url = typeof raw === "string" ? new URL(raw) : new URL(raw.href);
  } catch {
    deny("not a valid URL");
  }
  const schemes = options.schemes ?? DEFAULT_SCHEMES;
  if (!schemes.includes(url.protocol)) {
    deny(`scheme ${url.protocol} is not allowed (use ${schemes.join(" or ")})`, url.href);
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (!hostname) deny("URL has no host", url.href);
  const allowPrivate = options.allowPrivate ?? isPrivateNetworkAllowed();
  if (allowPrivate) return { url, hostname };
  if (isLocalName(hostname)) deny(`${hostname} is a loopback name`, url.href);
  if (isIP(hostname)) {
    const reason = classifyAddress(hostname);
    if (reason && !isTrusted(hostname, options)) deny(`${hostname} is a ${reason} address`, url.href);
  }
  return { url, hostname };
}

/**
 * The full policy: scheme, local names, IP literals and every DNS answer. Returns the
 * vetted addresses so a caller can pin its connection to them.
 */
export async function resolveAllowedUrl(raw: string | URL, options: EgressOptions = {}): Promise<EgressTarget> {
  const { url, hostname } = assertAllowedUrlSync(raw, options);
  const family = isIP(hostname);
  if (family) return { url, hostname, addresses: [{ address: hostname, family: family as 4 | 6 }] };
  const allowPrivate = options.allowPrivate ?? isPrivateNetworkAllowed();
  if (allowPrivate) return { url, hostname, addresses: [] };
  const resolver = options.resolver ?? resolverOverride ?? systemResolver;
  let addresses: EgressAddress[];
  try {
    addresses = await resolveWithDeadline(resolver, hostname, options.timeoutMs ?? DEFAULT_DNS_TIMEOUT_MS);
  } catch (error) {
    if (options.unresolved === "allow") return { url, hostname, addresses: [] };
    const detail = error instanceof Error ? `: ${error.message}` : "";
    deny(`hostname '${hostname}' could not be resolved${detail}`, url.href);
  }
  if (addresses.length === 0) {
    if (options.unresolved === "allow") return { url, hostname, addresses: [] };
    deny(`hostname '${hostname}' has no addresses`, url.href);
  }
  for (const { address, family: fam } of addresses) {
    if (isIP(address) !== fam) deny(`hostname '${hostname}' returned a malformed answer`, url.href);
    const reason = classifyAddress(address);
    if (reason && !isTrusted(address, options)) deny(`hostname '${hostname}' resolves to a ${reason} address (${address})`, url.href);
  }
  return { url, hostname, addresses };
}

/** Throw {@link EgressDeniedError} unless the URL may be dialled. Returns the parsed URL. */
export async function assertAllowedUrl(raw: string | URL, options: EgressOptions = {}): Promise<URL> {
  return (await resolveAllowedUrl(raw, options)).url;
}

/** Boolean form of {@link assertAllowedUrl}. */
export async function isAllowedUrl(raw: string | URL, options: EgressOptions = {}): Promise<boolean> {
  try {
    await resolveAllowedUrl(raw, options);
    return true;
  } catch (error) {
    if (error instanceof EgressDeniedError) return false;
    throw error;
  }
}

/** Alias kept for the PRD's name. */
export const assertPublicUrl = assertAllowedUrl;

// ---------------------------------------------------------------------------
// Server-side fetch

export interface EgressFetchOptions extends EgressOptions {
  /** Most redirect hops followed when `redirect` is "follow". Default 5. */
  maxRedirects?: number;
}

/** `fetch` init plus the egress options for this one call. */
export type EgressFetchInit = RequestInit & { egress?: EgressFetchOptions };

const DEFAULT_MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | Array<{ address: string; family: number }>, family?: number) => void;

/** A `lookup` for node:net that only ever answers with the vetted addresses. */
function pinnedLookup(addresses: EgressAddress[]) {
  return (_hostname: string, opts: { all?: boolean; family?: number | string } | number | LookupCallback, cb?: LookupCallback): void => {
    const callback = (typeof opts === "function" ? opts : cb) as LookupCallback;
    const o = typeof opts === "object" && opts ? opts : {};
    const want = o.family === 4 || o.family === "IPv4" ? 4 : o.family === 6 || o.family === "IPv6" ? 6 : 0;
    const pool = want ? addresses.filter((a) => a.family === want) : addresses;
    if (pool.length === 0) {
      callback(Object.assign(new Error("no vetted address for requested family"), { code: "ENOTFOUND" }), "", 0);
      return;
    }
    if (o.all) callback(null, pool.map(({ address, family }) => ({ address, family })));
    else callback(null, pool[0]!.address, pool[0]!.family);
  };
}

function decoded(stream: import("node:stream").Readable, encoding: string | undefined, zlib: typeof import("node:zlib")) {
  const codings = (encoding ?? "").toLowerCase().split(",").map((c) => c.trim()).filter((c) => c && c !== "identity");
  let out: import("node:stream").Readable = stream;
  // Content codings are listed in the order applied; undo them in reverse.
  for (const coding of codings.reverse()) {
    if (coding === "gzip" || coding === "x-gzip") out = out.pipe(zlib.createGunzip({ flush: zlib.constants.Z_SYNC_FLUSH, finishFlush: zlib.constants.Z_SYNC_FLUSH }));
    else if (coding === "deflate") out = out.pipe(zlib.createInflate({ flush: zlib.constants.Z_SYNC_FLUSH, finishFlush: zlib.constants.Z_SYNC_FLUSH }));
    else if (coding === "br") out = out.pipe(zlib.createBrotliDecompress());
    else return stream; // unknown coding: hand back the raw bytes, as fetch does
  }
  return out;
}

/** One HTTP exchange pinned to the vetted addresses. No redirect handling. */
async function pinnedExchange(
  target: EgressTarget,
  method: string,
  headers: Headers,
  body: Buffer | null,
  signal: AbortSignal | null | undefined,
): Promise<Response> {
  const [{ request: httpRequest }, { request: httpsRequest }, zlib, { Readable }] = await Promise.all([
    import("node:http"), import("node:https"), import("node:zlib"), import("node:stream"),
  ]);
  signal?.throwIfAborted();
  const { url, hostname, addresses } = target;
  const outgoing: Record<string, string | string[]> = {};
  headers.forEach((value, key) => { outgoing[key] = value; });
  if (!headers.has("accept")) outgoing.accept = "*/*";
  if (!headers.has("accept-encoding")) outgoing["accept-encoding"] = "gzip, deflate, br";
  if (!headers.has("user-agent")) outgoing["user-agent"] = "node";
  if (body && !headers.has("content-length")) outgoing["content-length"] = String(body.length);
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  return await new Promise<Response>((resolve, reject) => {
    const req = send({
      protocol: url.protocol,
      hostname,
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      method,
      headers: outgoing,
      ...(addresses.length > 0 ? { lookup: pinnedLookup(addresses) as never } : {}),
      ...(url.protocol === "https:" && !isIP(hostname) ? { servername: hostname } : {}),
    });
    const onAbort = (): void => {
      req.destroy(signal?.reason instanceof Error ? signal.reason : new DOMException("This operation was aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    req.on("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      reject(signal?.aborted ? (signal.reason ?? err) : Object.assign(new TypeError("fetch failed"), { cause: err }));
    });
    req.on("response", (res) => {
      const status = res.statusCode ?? 0;
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(res.headers)) {
        if (Array.isArray(value)) for (const v of value) responseHeaders.append(key, v);
        else if (value !== undefined) responseHeaders.append(key, value);
      }
      res.on("close", () => signal?.removeEventListener("abort", onAbort));
      const noBody = method === "HEAD" || NULL_BODY_STATUSES.has(status);
      let stream: ReadableStream<Uint8Array> | null = null;
      if (noBody) res.resume();
      else stream = Readable.toWeb(decoded(res, res.headers["content-encoding"], zlib)) as ReadableStream<Uint8Array>;
      try {
        const response = new Response(stream, { status, statusText: res.statusMessage ?? "", headers: responseHeaders });
        Object.defineProperty(response, "url", { value: url.href });
        resolve(response);
      } catch (err) {
        res.destroy();
        reject(err);
      }
    });
    if (body) req.end(body);
    else req.end();
  });
}

/**
 * `fetch` for server-side requests to caller-influenced URLs. Every hop is held to
 * the egress policy:
 *
 * - the scheme must be http: or https:, and the host must resolve only to public
 *   addresses (or be allowed by `HYPERCRAWL_ALLOW_PRIVATE_NETWORK=1`);
 * - the connection is pinned to the addresses that were vetted, so a DNS answer that
 *   changes between the check and the dial (rebinding) cannot reach a private host;
 * - redirects are followed by hand (at most `maxRedirects`, default 5). Each
 *   `Location` is re-checked, a redirect to any other scheme is refused, and
 *   credentials are dropped when the origin changes.
 *
 * `init.redirect` keeps its fetch meaning ("follow", "manual", "error"). Pass
 * `init.egress` for per-call options (resolver, allowPrivate, maxRedirects). A refused
 * hop rejects with {@link EgressDeniedError}; network failures reject with a
 * `TypeError` like fetch does. The signature matches `typeof fetch`, so it drops in
 * wherever a fetch is injected.
 */
export async function egressFetch(input: string | URL | Request, init: EgressFetchInit = {}): Promise<Response> {
  const { egress = {}, ...rest } = init;
  const request = new Request(input, rest);
  const mode = rest.redirect ?? (input instanceof Request ? input.redirect : "follow");
  const maxRedirects = egress.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const signal = rest.signal ?? request.signal;
  let method = request.method.toUpperCase();
  const headers = new Headers(request.headers);
  let body: Buffer | null = request.body ? Buffer.from(await request.arrayBuffer()) : null;
  let current = new URL(request.url);
  for (let hop = 0; ; hop++) {
    const target = await resolveAllowedUrl(current, egress);
    const response = await pinnedExchange(target, method, headers, body, signal);
    const location = response.headers.get("location");
    if (!REDIRECT_STATUSES.has(response.status) || location === null || mode === "manual") {
      if (hop > 0) Object.defineProperty(response, "redirected", { value: true });
      return response;
    }
    await response.body?.cancel().catch(() => {});
    if (mode === "error") throw new TypeError(`fetch failed: unexpected redirect from ${current.href}`);
    if (hop >= maxRedirects) throw new TypeError(`fetch failed: more than ${maxRedirects} redirects from ${request.url}`);
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      throw new TypeError(`fetch failed: invalid redirect location from ${current.href}`);
    }
    if (next.protocol !== "http:" && next.protocol !== "https:") {
      deny(`redirect to scheme ${next.protocol} is not allowed`, next.href);
    }
    if (next.origin !== current.origin) {
      for (const h of ["authorization", "cookie", "proxy-authorization"]) headers.delete(h);
    }
    if (response.status === 303 ? method !== "HEAD" : (response.status === 301 || response.status === 302) && method === "POST") {
      method = "GET";
      body = null;
      for (const h of ["content-type", "content-length", "content-encoding", "content-language", "content-location"]) headers.delete(h);
    }
    current = next;
  }
}

// ---------------------------------------------------------------------------
// Browser route guard

/** Schemes a page may load without a network dial. */
const LOCAL_SCHEMES = new Set(["data:", "blob:", "about:", "javascript:"]);

/** A request check with a short per-host cache, shared by one guard. */
export function createEgressRequestCheck(options: EgressOptions = {}): (url: string) => Promise<string | null> {
  const cache = new Map<string, { at: number; verdict: string | null }>();
  return async (url: string) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return "egress denied: not a valid URL";
    }
    if (LOCAL_SCHEMES.has(parsed.protocol)) return null;
    const key = `${parsed.protocol}//${parsed.host}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < 30_000) return hit.verdict;
    let verdict: string | null = null;
    try {
      await resolveAllowedUrl(parsed, { unresolved: "allow", ...options });
    } catch (error) {
      verdict = error instanceof Error ? error.message : String(error);
    }
    cache.set(key, { at: Date.now(), verdict });
    if (cache.size > 512) cache.delete(cache.keys().next().value as string);
    return verdict;
  };
}

/** The structural Playwright route surface the guard needs. */
interface PlaywrightRoutable {
  route: (url: string, handler: (route: PlaywrightRouteLike) => unknown) => Promise<unknown>;
  routeWebSocket?: (url: RegExp, handler: (ws: PlaywrightWebSocketRouteLike) => unknown) => Promise<unknown>;
  on?: (event: "request", listener: (request: PlaywrightRequestLike) => void) => unknown;
}
interface PlaywrightRouteLike {
  request(): {
    url(): string;
    isNavigationRequest?(): boolean;
    method?(): string;
    headers?(): Record<string, string>;
  };
  abort(errorCode?: string): Promise<void>;
  continue(): Promise<void>;
  fallback?(): Promise<void>;
  fetch?(options?: {
    url?: string;
    method?: string;
    headers?: Record<string, string>;
    postData?: string;
    maxRedirects?: number;
  }): Promise<PlaywrightApiResponseLike>;
  fulfill?(options: { response: PlaywrightApiResponseLike }): Promise<void>;
}
interface PlaywrightApiResponseLike {
  status(): number;
  headers(): Record<string, string>;
  dispose?(): Promise<void>;
}
interface PlaywrightWebSocketRouteLike {
  url(): string;
  connectToServer(): unknown;
  close(options?: { code?: number; reason?: string }): Promise<void>;
}
interface PlaywrightRequestLike {
  url(): string;
  redirectedFrom?(): unknown;
  frame?(): { page?(): { close(): Promise<void> } };
}

/** The structural Puppeteer interception surface the guard needs. */
interface PuppeteerInterceptable {
  setRequestInterception: (enabled: boolean) => Promise<void>;
  on: (event: "request", listener: (request: PuppeteerRequestLike) => void) => unknown;
}
interface PuppeteerRequestLike {
  url(): string;
  isInterceptResolutionHandled?(): boolean;
  continueRequestOverrides?(): Record<string, unknown>;
  continue(overrides?: Record<string, unknown>, priority?: number): Promise<void>;
  abort(errorCode?: string, priority?: number): Promise<void>;
  enqueueInterceptAction?(action: () => void | PromiseLike<unknown>): void;
}

export interface EgressRouteGuardOptions extends EgressOptions {
  /** Called with each refused request (logging, tests). */
  onBlocked?: (url: string, reason: string) => void;
  /** "fallback" defers allowed requests to earlier-registered handlers. Default "continue". */
  allowWith?: "continue" | "fallback";
  /**
   * Legacy `route` mechanism only (see {@link EgressGuardMechanism}), Playwright: walk
   * navigation redirect chains with `route.fetch` so every hop is checked before it is
   * sent (see fetchThroughNavigation). Those requests leave from this Node process (its
   * TLS stack and network, the context's proxy and cookies), not from the browser, so
   * pass false for a browser that is not ours (CDP attach to a person's browser).
   * Default: on, unless `HYPERCRAWL_EGRESS_NAVIGATION_FETCH=0`. The default CDP
   * mechanism never fetches from Node and ignores this.
   */
  navigationFetch?: boolean;
  /**
   * Which interception mechanism to use. "auto" (default, or `HYPERCRAWL_EGRESS_GUARD`)
   * prefers Chrome-native CDP `Fetch` and falls back to "route" where no CDP session
   * can be opened. See {@link EgressGuardMechanism}.
   */
  mechanism?: "auto" | "cdp" | "route";
  /**
   * CDP mechanism: "browser" intercepts at the browser target (every tab, popup,
   * out-of-process iframe, worker and service worker of a browser we launched);
   * "page" intercepts only the given page (and what it spawns, where child sessions
   * are reachable), or each page of the given context. The default picks "browser" for
   * browsers this process launched (persistent profiles included) and "page" otherwise
   * (CDP attach). Never use "browser" on a person's own browser.
   */
  scope?: "browser" | "page";
  /**
   * CDP mechanism: rewrite an allowed request's headers before Chrome sends it (the
   * stealth layer's Sec-CH-UA normalization). Return null to leave them unchanged.
   */
  requestHeaders?: (headers: Record<string, string>, url: string) => Record<string, string> | null;
  /**
   * CDP mechanism, Playwright targets without a browser-target session (a page or
   * context of an attached browser): the browser's DevTools URL. Playwright does not
   * expose child CDP sessions, so with this the guard opens its own DevTools
   * connection to auto-attach (paused) to the popups, out-of-process iframes and
   * workers of the guarded page or context and guard each before its first request.
   * Defaults to the endpoint given to {@link markExternalBrowser}. Puppeteer needs
   * none (its sessions expose children).
   */
  cdpEndpoint?: string;
}

/**
 * How a guard intercepts:
 *
 * - "cdp-browser": one CDP `Fetch.enable` (request stage, every resource type) on the
 *   browser target. Chrome pauses every request of every target — including each
 *   redirect hop as its own `Fetch.requestPaused` — before it is sent; the guard
 *   answers `Fetch.continueRequest` or `Fetch.failRequest(BlockedByClient)`. Requests
 *   leave from Chrome's own network stack (its TLS/HTTP2 fingerprint).
 * - "cdp-page": the same on one page's own CDP session, for browsers we do not own.
 *   Where child sessions are reachable, the page's popups, out-of-process frames and
 *   workers are auto-attached paused and guarded before they run (see
 *   TargetTreeGuard); otherwise its out-of-process frames are adopted best effort.
 * - "route": the Phase 2 fallback for targets without CDP — Playwright `route` (with
 *   navigation fetch-through from Node) or Puppeteer request interception.
 */
export type EgressGuardMechanism = "cdp-browser" | "cdp-page" | "route";

/**
 * False when `HYPERCRAWL_EGRESS_NAVIGATION_FETCH=0` turns navigation fetch-through off.
 * It only matters for the "route" fallback mechanism.
 */
export function isNavigationFetchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.HYPERCRAWL_EGRESS_NAVIGATION_FETCH ?? "").trim() !== "0";
}

/** The mechanism `HYPERCRAWL_EGRESS_GUARD` asks for: "cdp" (default) or "route". */
export function configuredGuardMechanism(env: NodeJS.ProcessEnv = process.env): "auto" | "route" {
  return (env.HYPERCRAWL_EGRESS_GUARD ?? "").trim().toLowerCase() === "route" ? "route" : "auto";
}

const guarded = new WeakMap<object, EgressGuardMechanism>();

/**
 * True when {@link installEgressRouteGuard} rides on this page's or context's OWN
 * request interception (the "route" mechanism). Code that registers its own Puppeteer
 * interception uses it to tell whether turning interception off would also switch the
 * guard off. A CDP guard uses its own session, so this is false for it.
 */
export function hasEgressRouteGuard(target: unknown): boolean {
  return typeof target === "object" && target !== null && guarded.get(target) === "route";
}

/** The mechanism guarding this page or context, or null when none is installed. */
export function egressGuardMechanism(target: unknown): EgressGuardMechanism | null {
  return typeof target === "object" && target !== null ? (guarded.get(target) ?? null) : null;
}

const externalBrowsers = new WeakSet<object>();
const devtoolsEndpoints = new WeakMap<object, string>();

/**
 * Mark a browser this process did not launch (CDP attach to a person's browser). The
 * guard never intercepts at such a browser's target, only on the pages we open.
 * `cdpEndpoint` is the DevTools URL it was attached through (`http://host:port` or the
 * browser `ws://` URL): with it, a page-scope guard on a Playwright page also covers
 * the popups, out-of-process iframes and workers of that page from their first request
 * (see {@link EgressRouteGuardOptions.cdpEndpoint}).
 */
export function markExternalBrowser(browser: unknown, cdpEndpoint?: string): void {
  if (!browser || typeof browser !== "object") return;
  externalBrowsers.add(browser);
  if (cdpEndpoint) devtoolsEndpoints.set(browser, cdpEndpoint);
}

/** Map a Node/Playwright network error onto the closest Chromium abort code. */
function abortCodeFor(error: unknown): string {
  const text = error instanceof Error ? `${error.message} ${String((error as { code?: unknown }).code ?? "")}` : String(error);
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(text)) return "namenotresolved";
  if (/ECONNREFUSED/i.test(text)) return "connectionrefused";
  if (/ECONNRESET|socket hang up/i.test(text)) return "connectionreset";
  if (/timed? ?out|Timeout/i.test(text)) return "timedout";
  if (/EHOSTUNREACH|ENETUNREACH/i.test(text)) return "addressunreachable";
  return "failed";
}

/** Fetch failures that mean the request never left this process. */
const NOT_SENT_CODES = new Set(["namenotresolved", "connectionrefused", "addressunreachable"]);

/** Most redirect hops a guarded navigation may take (Chromium's own limit is 20). */
const MAX_NAVIGATION_REDIRECTS = 10;

/**
 * Playwright's `route` sees only the first request of a redirect chain: the browser
 * follows a 3xx internally (Playwright continues redirected requests without calling
 * route handlers, even after `fulfill` with a 3xx), so later hops would be sent
 * unchecked. For navigations the guard therefore walks the chain itself first, with
 * `route.fetch({ maxRedirects: 0 })` per hop, checking each `Location` before the
 * next hop is requested. If every hop is allowed, the first response is handed to the
 * browser with `fulfill` and the browser follows the (now vetted) chain natively, so
 * page.url(), history and the redirect chain look as they would without the guard. A
 * refused hop aborts the navigation before that hop is ever sent.
 *
 * Cost: a navigation that redirects requests hops 2..n twice (once in the walk, once
 * by the browser). A navigation that does not redirect costs one request, as before.
 */
async function fetchThroughNavigation(
  route: Required<PlaywrightRouteLike>,
  url: string,
  check: (url: string) => Promise<string | null>,
  options: EgressRouteGuardOptions,
): Promise<void> {
  const request = route.request();
  let first: PlaywrightApiResponseLike;
  try {
    first = await route.fetch({ maxRedirects: 0 });
  } catch (error) {
    // This process could not reach the host but the browser may (host-resolver
    // rules, its own DNS or network). Nothing was sent, and the URL already passed
    // the policy check, so let the browser make the request as before; the
    // `request` watcher still closes the page on a refused redirect hop.
    const code = abortCodeFor(error);
    if (NOT_SENT_CODES.has(code)) await route.continue();
    else await route.abort(code);
    return;
  }
  let response = first;
  let current = url;
  let method = (request.method?.() ?? "GET").toUpperCase();
  const baseHeaders = { ...(request.headers?.() ?? {}) };
  delete baseHeaders["cookie"]; // the context's cookie jar supplies cookies per hop
  const release = async (r: PlaywrightApiResponseLike): Promise<void> => {
    if (r !== first) await r.dispose?.().catch(() => {});
  };
  for (let hop = 0; ; hop++) {
    const status = response.status();
    const location = response.headers()["location"];
    if (status < 300 || status >= 400 || !location) break;
    let next: string | null = null;
    try {
      next = new URL(location, current).href;
    } catch {
      next = null;
    }
    const reason = next === null ? "egress denied: invalid redirect location" : await check(next);
    if (reason || next === null) {
      options.onBlocked?.(next ?? location, reason ?? "egress denied");
      await release(response);
      await first.dispose?.().catch(() => {});
      await route.abort("blockedbyclient");
      return;
    }
    if (!/^https?:$/.test(new URL(next).protocol)) break; // data:/about: — the browser handles it
    if (hop + 1 >= MAX_NAVIGATION_REDIRECTS) {
      await release(response);
      await first.dispose?.().catch(() => {});
      await route.abort("failed");
      return;
    }
    if (status === 303 ? method !== "HEAD" : (status === 301 || status === 302) && method === "POST") method = "GET";
    const headers = { ...baseHeaders };
    if (new URL(next).origin !== new URL(current).origin) delete headers["authorization"];
    if (method === "GET" || method === "HEAD") {
      delete headers["content-type"];
      delete headers["content-length"];
    }
    await release(response);
    try {
      response = await route.fetch({
        url: next,
        method,
        headers,
        maxRedirects: 0,
        ...(method === "GET" || method === "HEAD" ? { postData: "" } : {}),
      });
    } catch (error) {
      const code = abortCodeFor(error);
      if (NOT_SENT_CODES.has(code)) break; // as above: hand over to the browser, watcher as backstop
      await first.dispose?.().catch(() => {});
      await route.abort(code);
      return;
    }
    current = next;
  }
  await release(response);
  await route.fulfill({ response: first });
}

/**
 * The "route" fallback mechanism (Phase 2). Installs the policy on a Playwright
 * BrowserContext/Page (`route`) or a
 * Puppeteer Page (`setRequestInterception`). Every request the browser makes —
 * navigation, subresource, popup, script-initiated redirect — is checked; refused
 * requests are aborted with `blockedbyclient`.
 *
 * HTTP 3xx redirects: Puppeteer intercepts each hop. Playwright's `route` only sees
 * the first URL of a redirect chain, so for navigations the guard walks the chain
 * itself with redirects off, checking every hop before it is sent, and only then
 * hands the response to the browser (see fetchThroughNavigation; `navigationFetch`
 * turns this off). Subresources stay on the cheap `continue` path; for them, and for
 * navigations when fetch-through is off, the guard also watches `request` events and
 * closes the page when a redirect lands on a refused destination. Playwright WebSockets (`routeWebSocket`) are checked
 * at the handshake. Returns false (no-op) when the escape hatch is on or the target
 * has no interception surface.
 */
async function installRouteGuard(target: object, options: EgressRouteGuardOptions, check: (url: string) => Promise<string | null>): Promise<boolean> {
  const navigationFetch = options.navigationFetch ?? isNavigationFetchEnabled();
  const t = target as Partial<PlaywrightRoutable & PuppeteerInterceptable>;
  if (typeof t.route === "function") {
    await t.route("**/*", async (route) => {
      const request = route.request();
      const url = request.url();
      const reason = await check(url);
      try {
        if (reason) {
          options.onBlocked?.(url, reason);
          await route.abort("blockedbyclient");
        } else if (
          navigationFetch &&
          request.isNavigationRequest?.() === true &&
          typeof route.fetch === "function" &&
          typeof route.fulfill === "function"
        ) {
          await fetchThroughNavigation(route as Required<PlaywrightRouteLike>, url, check, options);
        } else if (options.allowWith === "fallback" && typeof route.fallback === "function") {
          await route.fallback();
        } else {
          await route.continue();
        }
      } catch {
        // The page or context closed mid-request; nothing left to guard.
      }
    });
    await installWebSocketGuard(t, check, options);
    if (typeof t.on === "function") {
      t.on("request", (request: PlaywrightRequestLike) => {
        if (typeof request.redirectedFrom !== "function" || !request.redirectedFrom()) return;
        const url = request.url();
        void check(url).then((reason) => {
          if (!reason) return;
          options.onBlocked?.(url, reason);
          void request.frame?.()?.page?.()?.close().catch(() => {});
        });
      });
    }
    guarded.set(target, "route");
    return true;
  }
  if (typeof t.setRequestInterception === "function" && typeof t.on === "function") {
    await t.setRequestInterception(true);
    t.on("request", (request: PuppeteerRequestLike) => {
      if (request.isInterceptResolutionHandled?.()) return;
      const url = request.url();
      const decide = async (): Promise<void> => {
        const reason = await check(url);
        if (request.isInterceptResolutionHandled?.()) return;
        try {
          if (reason) {
            options.onBlocked?.(url, reason);
            await request.abort("blockedbyclient", 1_000);
          } else {
            await request.continue(request.continueRequestOverrides?.() ?? {}, 0);
          }
        } catch {
          // Already handled by another interceptor, or the page closed.
        }
      };
      // Cooperative mode: Puppeteer awaits enqueued actions before resolving.
      if (typeof request.enqueueInterceptAction === "function") request.enqueueInterceptAction(decide);
      else void decide();
    });
    guarded.set(target, "route");
    return true;
  }
  return false;
}


/**
 * Playwright WebSockets: CDP `Fetch` does not pause WebSocket handshakes, so both
 * mechanisms check them with `routeWebSocket` (a page-side shim, independent of
 * `route` and of Fetch interception) before the browser opens the socket. Puppeteer
 * pages get the equivalent facade over CDP (see installWebSocketShim).
 */
async function installWebSocketGuard(
  t: Partial<PlaywrightRoutable>,
  check: (url: string) => Promise<string | null>,
  options: EgressRouteGuardOptions,
): Promise<void> {
  if (typeof t.routeWebSocket !== "function") return;
  await t.routeWebSocket(/.*/, async (ws) => {
    const url = ws.url();
    // A WebSocket handshake is an HTTP request to the same host: check it as one.
    const reason = await check(url.replace(/^ws(s?):/i, "http$1:"));
    if (reason) {
      options.onBlocked?.(url, reason);
      await ws.close({ code: 1008, reason: "egress denied" }).catch(() => {});
    } else {
      ws.connectToServer();
    }
  });
}

// ---------------------------------------------------------------------------
// Chrome-native guard (CDP Fetch)

/** The CDP session surface both Playwright's and Puppeteer's CDPSession satisfy. */
interface CdpSessionLike {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(event: string, listener: (params: never) => void): unknown;
}

interface FetchRequestPaused {
  requestId: string;
  request: { url: string; method?: string; headers?: Record<string, string> };
  resourceType?: string;
  responseStatusCode?: number;
  responseErrorReason?: string;
  redirectedRequestId?: string;
}

interface FetchGuardEntry {
  check: (url: string) => Promise<string | null>;
  options: EgressRouteGuardOptions;
}

/** Request-stage interception of every URL and resource type. */
const FETCH_PATTERNS = [{ urlPattern: "*", requestStage: "Request" }];

/**
 * One `Fetch.enable` on one CDP session, shared by every guard registered on it
 * (contexts of a pooled browser). A request is refused when ANY registered policy
 * refuses it: the browser target cannot tell which context a paused request belongs
 * to without a page session per target, so the policies are applied as a union
 * (in practice every launched context carries the same default policy).
 */
class CdpFetchGuard {
  private readonly entries = new Set<FetchGuardEntry>();
  private enabled: Promise<unknown> | null = null;

  constructor(private readonly session: CdpSessionLike) {
    session.on("Fetch.requestPaused", ((event: FetchRequestPaused) => void this.onPaused(event)) as (p: never) => void);
  }

  get size(): number {
    return this.entries.size;
  }

  async add(entry: FetchGuardEntry): Promise<void> {
    this.entries.add(entry);
    if (!this.enabled) this.enabled = this.session.send("Fetch.enable", { patterns: FETCH_PATTERNS });
    try {
      await this.enabled;
    } catch (error) {
      this.entries.delete(entry);
      this.enabled = null;
      throw error;
    }
  }

  async remove(entry: FetchGuardEntry): Promise<void> {
    this.entries.delete(entry);
    if (this.entries.size === 0 && this.enabled) {
      this.enabled = null;
      await this.session.send("Fetch.disable").catch(() => {});
    }
  }

  private async onPaused(event: FetchRequestPaused): Promise<void> {
    const { requestId } = event;
    try {
      // Request stage only (no response patterns); a response-stage pause would mean
      // another client asked for it on this session — let it through.
      if (event.responseStatusCode !== undefined || event.responseErrorReason !== undefined) {
        await this.session.send("Fetch.continueRequest", { requestId });
        return;
      }
      const url = event.request.url;
      let refused = false;
      for (const entry of this.entries) {
        const reason = await entry.check(url);
        if (reason) {
          refused = true;
          entry.options.onBlocked?.(url, reason);
        }
      }
      if (refused) {
        await this.session.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
        return;
      }
      let headers: Record<string, string> | null = null;
      for (const entry of this.entries) {
        headers = entry.options.requestHeaders?.(event.request.headers ?? {}, url) ?? null;
        if (headers) break;
      }
      await this.session.send(
        "Fetch.continueRequest",
        headers ? { requestId, headers: Object.entries(headers).map(([name, value]) => ({ name, value })) } : { requestId },
      );
    } catch {
      // Target closed or the request was cancelled while we decided.
    }
  }
}

// ---------------------------------------------------------------------------
// WebSocket handshakes (Puppeteer, child targets)

/**
 * The in-page half of the WebSocket guard. CDP `Fetch` never pauses a WebSocket
 * handshake (and `Network.webSocketWillSendHandshakeRequest` arrives after Chrome has
 * already dialled), so the only place to stop a socket before it connects is the
 * constructor. This replaces `WebSocket` in the page with a facade that asks Node (a
 * CDP binding) whether the URL may be dialled and only then opens the real socket; a
 * refused socket fails like an unreachable one (`error`, then `close` with 1006).
 * Playwright's `routeWebSocket` works the same way.
 *
 * The verdict comes back through a hook that only accepts calls carrying a per-install
 * token the page cannot read, so page script cannot approve its own socket; a missing
 * or replaced binding means no verdict and the socket never opens (fails closed).
 *
 * Defence in depth, not a network-level control: a page that captured the native
 * constructor before this script ran (none can in a top-level document, since it runs
 * first) is not covered.
 */
function webSocketShimSource(binding: string, hook: string, token: string): string {
  return `(() => {
  const g = globalThis;
  const Native = g.WebSocket;
  if (typeof Native !== "function" || g[${JSON.stringify(hook)}]) return;
  const BINDING = ${JSON.stringify(binding)};
  const TOKEN = ${JSON.stringify(token)};
  let send = null;
  const pending = new Map();
  let seq = 0;
  Object.defineProperty(g, ${JSON.stringify(hook)}, {
    value: (id, ok, token) => {
      if (token !== TOKEN) return;
      const done = pending.get(id);
      pending.delete(id);
      if (done) done(ok === true);
    },
  });
  const ask = (id, url) => {
    if (!send) {
      const b = g[BINDING];
      if (typeof b !== "function") return false;
      send = b;
      try { delete g[BINDING]; } catch {}
    }
    try { send(JSON.stringify({ id, url })); return true; } catch { return false; }
  };
  const states = new WeakMap();
  const later = (fn) => setTimeout(fn, 0);
  const fail = (ws, s) => {
    s.readyState = 3;
    later(() => {
      ws.dispatchEvent(new Event("error"));
      ws.dispatchEvent(new CloseEvent("close", { code: 1006, reason: "", wasClean: false }));
    });
  };
  const EVENTS = ["open", "message", "error", "close"];
  class WebSocket extends EventTarget {
    constructor(url, protocols) {
      super();
      if (arguments.length === 0) throw new TypeError("Failed to construct 'WebSocket': 1 argument required, but only 0 present.");
      let u;
      try { u = new URL(String(url), g.location && g.location.href); } catch {
        throw new DOMException("Failed to construct 'WebSocket': The URL '" + url + "' is invalid.", "SyntaxError");
      }
      if (u.protocol === "http:") u.protocol = "ws:";
      else if (u.protocol === "https:") u.protocol = "wss:";
      if (u.protocol !== "ws:" && u.protocol !== "wss:") {
        throw new DOMException("Failed to construct 'WebSocket': The URL's scheme must be either 'http', 'https', 'ws', or 'wss'. '" + u.protocol.slice(0, -1) + "' is not allowed.", "SyntaxError");
      }
      if (u.hash) throw new DOMException("Failed to construct 'WebSocket': The URL contains a fragment identifier ('" + u.hash + "'). Fragment identifiers are not allowed in WebSocket URLs.", "SyntaxError");
      const s = { url: u.href, protocols, real: null, readyState: 0, binaryType: "blob", handlers: {} };
      states.set(this, s);
      for (const type of EVENTS) {
        this.addEventListener(type, (e) => { const h = s.handlers[type]; if (typeof h === "function") h.call(this, e); });
      }
      const id = ++seq;
      pending.set(id, (ok) => {
        if (s.readyState !== 0) return;
        if (!ok) { fail(this, s); return; }
        let real;
        try { real = protocols === undefined ? new Native(s.url) : new Native(s.url, protocols); } catch { fail(this, s); return; }
        real.binaryType = s.binaryType;
        s.real = real;
        real.addEventListener("open", () => this.dispatchEvent(new Event("open")));
        real.addEventListener("message", (e) => this.dispatchEvent(new MessageEvent("message", { data: e.data, origin: e.origin, lastEventId: e.lastEventId })));
        real.addEventListener("error", () => this.dispatchEvent(new Event("error")));
        real.addEventListener("close", (e) => this.dispatchEvent(new CloseEvent("close", { code: e.code, reason: e.reason, wasClean: e.wasClean })));
      });
      if (!ask(id, s.url)) { pending.delete(id); fail(this, s); }
    }
    get url() { return states.get(this).url; }
    get readyState() { const s = states.get(this); return s.real ? s.real.readyState : s.readyState; }
    get protocol() { const s = states.get(this); return s.real ? s.real.protocol : ""; }
    get extensions() { const s = states.get(this); return s.real ? s.real.extensions : ""; }
    get bufferedAmount() { const s = states.get(this); return s.real ? s.real.bufferedAmount : 0; }
    get binaryType() { const s = states.get(this); return s.real ? s.real.binaryType : s.binaryType; }
    set binaryType(v) { const s = states.get(this); if (v !== "blob" && v !== "arraybuffer") return; s.binaryType = v; if (s.real) s.real.binaryType = v; }
    send(data) {
      const s = states.get(this);
      if (s.real) return s.real.send(data);
      if (s.readyState === 0) throw new DOMException("Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.", "InvalidStateError");
    }
    close(code, reason) {
      const s = states.get(this);
      if (code !== undefined && code !== 1000 && !(code >= 3000 && code <= 4999)) {
        throw new DOMException("Failed to execute 'close' on 'WebSocket': The close code must be either 1000, or between 3000 and 4999. " + code + " is neither.", "InvalidAccessError");
      }
      if (s.real) return code === undefined ? s.real.close() : s.real.close(code, reason);
      if (s.readyState === 0) fail(this, s);
    }
  }
  for (const type of EVENTS) {
    Object.defineProperty(WebSocket.prototype, "on" + type, {
      get() { return states.get(this).handlers[type] ?? null; },
      set(v) { states.get(this).handlers[type] = typeof v === "function" ? v : null; },
      configurable: true,
      enumerable: true,
    });
  }
  ["CONNECTING", "OPEN", "CLOSING", "CLOSED"].forEach((name, value) => {
    Object.defineProperty(WebSocket, name, { value, enumerable: true });
    Object.defineProperty(WebSocket.prototype, name, { value, enumerable: true });
  });
  Object.defineProperty(WebSocket.prototype, Symbol.toStringTag, { value: "WebSocket", configurable: true });
  const nativeToString = Function.prototype.toString;
  const fakeSource = nativeToString.call(Native);
  const patched = new WeakSet([WebSocket]);
  Function.prototype.toString = new Proxy(nativeToString, {
    apply(target, self, args) { return patched.has(self) ? fakeSource : Reflect.apply(target, self, args); },
  });
  patched.add(Function.prototype.toString);
  const desc = Object.getOwnPropertyDescriptor(g, "WebSocket") || { writable: true, configurable: true, enumerable: false };
  Object.defineProperty(g, "WebSocket", { ...desc, value: WebSocket });
})();`;
}

interface BindingCalled {
  name: string;
  payload: string;
  executionContextId: number;
}

/**
 * Install the WebSocket facade on one target over its CDP session: a binding the
 * facade asks, the facade itself on every new document of the target (and the
 * current one), and the Node side that answers with the policy's verdict. For a
 * worker target the facade is evaluated directly (it is paused before it runs).
 */
async function installWebSocketShim(
  session: CdpSessionLike,
  check: (url: string) => Promise<string | null>,
  options: EgressRouteGuardOptions,
  kind: "document" | "worker" = "document",
): Promise<void> {
  const { randomBytes } = await import("node:crypto");
  const binding = `__hc${randomBytes(6).toString("hex")}`;
  const hook = `__hc${randomBytes(6).toString("hex")}`;
  const token = randomBytes(16).toString("hex");
  session.on("Runtime.bindingCalled", ((event: BindingCalled) => {
    if (event.name !== binding) return;
    let id = 0;
    let url = "";
    try {
      const parsed = JSON.parse(event.payload) as { id: unknown; url: unknown };
      id = Number(parsed.id);
      url = String(parsed.url);
    } catch {
      return;
    }
    if (!Number.isInteger(id)) return;
    void (async () => {
      // A WebSocket handshake is an HTTP request to the same host: check it as one.
      const reason = await check(url.replace(/^ws(s?):/i, "http$1:")).catch((error: unknown) => String(error));
      if (reason) options.onBlocked?.(url, reason);
      await session
        .send("Runtime.evaluate", {
          expression: `globalThis[${JSON.stringify(hook)}](${id}, ${reason ? "false" : "true"}, ${JSON.stringify(token)})`,
          contextId: event.executionContextId,
        })
        .catch(() => {});
    })();
  }) as (p: never) => void);
  const source = webSocketShimSource(binding, hook, token);
  // Sent back to back without waiting (a session handles commands in order): on a
  // target paused before its renderer exists, these are queued and applied before the
  // first document runs, rather than raced against it after the resume. Bindings are
  // only delivered while the Runtime domain is on for this session (the automation
  // library already has it on for its own), and new-document scripts only run for
  // sessions with the Page domain on.
  const commands =
    kind === "worker"
      ? [
          session.send("Runtime.enable"),
          session.send("Runtime.addBinding", { name: binding }),
          session.send("Runtime.evaluate", { expression: source }),
        ]
      : [
          session.send("Runtime.enable"),
          session.send("Runtime.addBinding", { name: binding }),
          session.send("Page.enable"),
          session.send("Page.addScriptToEvaluateOnNewDocument", { source, runImmediately: true }),
        ];
  await Promise.all(commands);
}

// ---------------------------------------------------------------------------
// Child targets from their first request (CDP auto-attach)

/** A flat-protocol CDP connection: a browser-target root session plus its child sessions. */
interface FlatCdp {
  root: CdpSessionLike;
  child(sessionId: string): CdpSessionLike | null;
  close(): Promise<void>;
}

interface PuppeteerSessionWithConnection extends CdpSessionLike {
  connection?: () => { session?: (id: string) => CdpSessionLike | null } | undefined;
  detach?: () => Promise<void>;
}

/** Puppeteer's CDPSession already speaks the flat protocol and exposes child sessions. */
function puppeteerFlat(root: PuppeteerSessionWithConnection): FlatCdp | null {
  const connection = root.connection?.();
  if (!connection || typeof connection.session !== "function") return null;
  return {
    root,
    child: (id) => connection.session!(id) ?? null,
    close: async () => {
      await root.detach?.().catch(() => {});
    },
  };
}

/**
 * A minimal flat-protocol CDP client over Node's built-in WebSocket, for browsers whose
 * automation library does not expose child sessions (Playwright over `connectOverCDP`).
 * `endpoint` is the browser's DevTools URL: `ws://…/devtools/browser/…` or the
 * `http://host:port` it is served from. This is the operator's own DevTools endpoint
 * (the same one the browser was attached through), not a caller-supplied URL.
 */
async function openRawFlatCdp(endpoint: string): Promise<FlatCdp> {
  let wsUrl = endpoint;
  if (/^https?:/i.test(endpoint)) {
    const base = new URL(endpoint);
    const version = (await (await fetch(new URL("/json/version", base))).json()) as { webSocketDebuggerUrl?: string };
    if (!version.webSocketDebuggerUrl) throw new Error("DevTools endpoint did not report a browser WebSocket URL");
    const ws = new URL(version.webSocketDebuggerUrl);
    ws.host = base.host;
    wsUrl = ws.href;
  }
  const socket = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", () => reject(new Error(`could not open DevTools connection to ${wsUrl}`)), { once: true });
  });
  let nextId = 0;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const listeners = new Map<string, Array<(params: never) => void>>();
  const key = (sessionId: string | undefined, method: string): string => `${sessionId ?? ""}\n${method}`;
  socket.addEventListener("message", (event) => {
    let msg: { id?: number; method?: string; params?: unknown; sessionId?: string; result?: unknown; error?: { message: string } };
    try {
      msg = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (msg.id !== undefined) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p?.reject(new Error(msg.error.message));
      else p?.resolve(msg.result);
      return;
    }
    if (!msg.method) return;
    for (const l of listeners.get(key(msg.sessionId, msg.method)) ?? []) l(msg.params as never);
  });
  socket.addEventListener("close", () => {
    for (const p of pending.values()) p.reject(new Error("DevTools connection closed"));
    pending.clear();
  });
  const session = (sessionId?: string): CdpSessionLike => ({
    send: (method, params) =>
      new Promise((resolve, reject) => {
        if (socket.readyState !== socket.OPEN) {
          reject(new Error("DevTools connection closed"));
          return;
        }
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params: params ?? {}, ...(sessionId ? { sessionId } : {}) }));
      }),
    on: (event, listener) => {
      const k = key(sessionId, event);
      listeners.set(k, [...(listeners.get(k) ?? []), listener]);
      return undefined;
    },
  });
  return {
    root: session(),
    child: (id) => session(id),
    close: async () => {
      socket.close();
    },
  };
}

interface TargetInfo {
  targetId: string;
  type: string;
  openerId?: string;
  browserContextId?: string;
}
interface AttachedToTarget {
  sessionId: string;
  targetInfo: TargetInfo;
  waitingForDebugger: boolean;
}

const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true } as const;

/**
 * Guards a set of targets and everything they spawn, from each child's first request,
 * without intercepting anything else in the browser:
 *
 * - on the browser target, auto-attach to new pages with `waitForDebuggerOnStart`.
 *   A new page is paused before its first request; one that was opened by a guarded
 *   target (`openerId`, set with and without `noopener`) or that belongs to a guarded
 *   browser context gets the guard, every other page is resumed and detached at once;
 * - on each guarded target, auto-attach (again paused) to its out-of-process iframes
 *   and workers, which get the guard before they run;
 * - the guard is `Fetch.enable` on the target's own session (a dedicated worker's
 *   requests are paused by its page's session), plus, where `webSockets` says so, the
 *   WebSocket facade.
 *
 * A child whose guard cannot be installed is never resumed (a page is closed).
 */
class TargetTreeGuard {
  private readonly targets = new Set<string>();
  private readonly waiters = new Map<string, () => void>();
  private closed = false;

  constructor(
    private readonly flat: FlatCdp,
    private readonly entry: FetchGuardEntry,
    private readonly scope: { targetIds: string[]; contextIds: string[] },
    private readonly webSockets: (info: TargetInfo, initial: boolean) => boolean,
  ) {
    for (const id of scope.targetIds) this.targets.add(id);
  }

  /** Start watching, and resolve once every target already in scope is guarded. */
  async start(timeoutMs = 10_000): Promise<void> {
    const { root } = this.flat;
    root.on("Target.attachedToTarget", ((e: AttachedToTarget) => void this.onAttached(root, e, true)) as (p: never) => void);
    const { targetInfos } = (await root.send("Target.getTargets")) as { targetInfos: TargetInfo[] };
    const initial = targetInfos.filter((t) => t.type === "page" && this.inScope(t)).map((t) => t.targetId);
    if (this.scope.targetIds.some((id) => !initial.includes(id))) throw new Error("guarded target not found");
    const ready = Promise.all(initial.map((id) => new Promise<void>((resolve) => this.waiters.set(id, resolve))));
    await root.send("Target.setAutoAttach", { ...AUTO_ATTACH, filter: [{ type: "page" }] });
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        ready,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("timed out guarding the initial targets")), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.flat.root.send("Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }).catch(() => {});
    await this.flat.close();
  }

  private inScope(info: TargetInfo): boolean {
    return (
      this.targets.has(info.targetId) ||
      (info.openerId !== undefined && this.targets.has(info.openerId)) ||
      (info.browserContextId !== undefined && this.scope.contextIds.includes(info.browserContextId))
    );
  }

  private async onAttached(parent: CdpSessionLike, event: AttachedToTarget, fromBrowser: boolean): Promise<void> {
    const { sessionId, targetInfo, waitingForDebugger } = event;
    const session = this.flat.child(sessionId);
    if (fromBrowser && (!this.inScope(targetInfo) || this.closed || !session)) {
      // Not ours (a person's other tab): let it go immediately.
      if (waitingForDebugger) await session?.send("Runtime.runIfWaitingForDebugger").catch(() => {});
      await parent.send("Target.detachFromTarget", { sessionId }).catch(() => {});
      return;
    }
    if (!session) return; // cannot talk to it: leave it paused
    const initial = this.waiters.has(targetInfo.targetId);
    this.targets.add(targetInfo.targetId);
    const done = (): void => {
      this.waiters.get(targetInfo.targetId)?.();
      this.waiters.delete(targetInfo.targetId);
    };
    const refuse = async (): Promise<void> => {
      // Could not guard it: never resume it; close a page outright.
      if (targetInfo.type === "page") await this.flat.root.send("Target.closeTarget", { targetId: targetInfo.targetId }).catch(() => {});
    };
    let inPage: Promise<void>;
    try {
      ({ inPage } = await this.guardTarget(session, targetInfo, initial));
    } catch {
      await refuse();
      done();
      return;
    }
    // Commands that need the target's renderer (a popup without opener gets a fresh
    // process that only starts once resumed) were queued before the resume, so they
    // still apply before the document's own script runs; wait for them only now.
    if (waitingForDebugger) await session.send("Runtime.runIfWaitingForDebugger").catch(() => {});
    try {
      await inPage;
    } catch {
      await refuse();
    } finally {
      done();
    }
  }

  /**
   * Install the guard on one target. Resolves once the browser-side part (Fetch,
   * auto-attach) is on; the returned promise covers the renderer-side WebSocket facade.
   */
  private async guardTarget(session: CdpSessionLike, info: TargetInfo, initial: boolean): Promise<{ inPage: Promise<void> }> {
    const isWorker = /worker/.test(info.type);
    session.on("Target.attachedToTarget", ((e: AttachedToTarget) => void this.onAttached(session, e, false)) as (p: never) => void);
    const shim = this.webSockets(info, initial)
      ? installWebSocketShim(session, this.entry.check, this.entry.options, isWorker ? "worker" : "document").catch((error: unknown) => {
          if (!isWorker) throw error;
        })
      : Promise.resolve();
    shim.catch(() => {}); // observed below; avoid an unhandled rejection meanwhile
    if (!isWorker) await new CdpFetchGuard(session).add(this.entry);
    await session.send("Target.setAutoAttach", AUTO_ATTACH).catch(() => {});
    return { inPage: shim };
  }
}

/** The target id of a page, read over a throwaway session to it. */
async function targetInfoOver(open: () => Promise<CdpSessionLike & { detach?: () => Promise<void> }>): Promise<TargetInfo> {
  const session = await open();
  try {
    return ((await session.send("Target.getTargetInfo")) as { targetInfo: TargetInfo }).targetInfo;
  } finally {
    await session.detach?.().catch(() => {});
  }
}

async function startTreeGuard(
  flat: FlatCdp,
  entry: FetchGuardEntry,
  scope: { targetIds: string[]; contextIds: string[] },
  webSockets: (info: TargetInfo, initial: boolean) => boolean,
  owner: Closable,
): Promise<void> {
  const tree = new TargetTreeGuard(flat, entry, scope, webSockets);
  try {
    await tree.start();
  } catch (error) {
    await tree.close();
    throw error;
  }
  owner.on?.("close", () => void tree.close());
}

type Closable = { on?: (event: "close", listener: () => void) => unknown };
interface PlaywrightBrowserLike {
  newBrowserCDPSession?: () => Promise<CdpSessionLike>;
}
interface PlaywrightContextLike extends Closable {
  newCDPSession: (page: unknown) => Promise<CdpSessionLike>;
  browser?: () => PlaywrightBrowserLike | null;
  pages?: () => unknown[];
  on?: (event: string, listener: (arg: never) => void) => unknown;
}
interface PlaywrightPageLike extends Closable {
  context: () => PlaywrightContextLike;
  mainFrame: () => unknown;
  on?: (event: string, listener: (arg: never) => void) => unknown;
}
interface PuppeteerBrowserLike {
  process?: () => unknown;
  target?: () => { createCDPSession?: () => Promise<CdpSessionLike> };
}
interface PuppeteerPageLike extends Closable {
  createCDPSession: () => Promise<CdpSessionLike>;
  browser?: () => PuppeteerBrowserLike;
  target?: () => unknown;
}

const browserGuards = new WeakMap<object, Promise<CdpFetchGuard>>();

function isPlaywrightContext(t: object): t is PlaywrightContextLike {
  return typeof (t as PlaywrightContextLike).newCDPSession === "function" && typeof (t as PlaywrightContextLike).pages === "function";
}
function isPlaywrightPage(t: object): t is PlaywrightPageLike {
  const p = t as PlaywrightPageLike;
  return typeof p.context === "function" && typeof p.mainFrame === "function" && typeof p.context()?.newCDPSession === "function";
}
function isPuppeteerPage(t: object): t is PuppeteerPageLike {
  return typeof (t as PuppeteerPageLike).createCDPSession === "function";
}

/** The browser-target session factory for a target we may intercept browser-wide, else null. */
function browserSessionFor(t: object): { key: object; open: () => Promise<CdpSessionLike> } | null {
  if (isPlaywrightContext(t)) {
    const browser = t.browser?.();
    if (!browser || externalBrowsers.has(browser) || typeof browser.newBrowserCDPSession !== "function") return null;
    return { key: browser, open: () => browser.newBrowserCDPSession!() };
  }
  if (isPuppeteerPage(t) && typeof t.browser === "function") {
    const browser = t.browser();
    // A connected (not launched) Puppeteer browser has no child process.
    if (!browser || externalBrowsers.has(browser) || typeof browser.process !== "function" || !browser.process()) return null;
    const target = browser.target?.();
    if (!target || typeof target.createCDPSession !== "function") return null;
    return { key: browser, open: () => target.createCDPSession!() };
  }
  return null;
}

async function guardBrowser(t: object, entry: FetchGuardEntry): Promise<boolean> {
  const source = browserSessionFor(t);
  if (!source) return false;
  // Puppeteer has no routeWebSocket: put the WebSocket facade on this page first.
  if (isPuppeteerPage(t) && !isPlaywrightContext(t)) await installWebSocketShim(await t.createCDPSession(), entry.check, entry.options);
  let pending = browserGuards.get(source.key);
  if (!pending) {
    pending = source.open().then((session) => new CdpFetchGuard(session));
    browserGuards.set(source.key, pending);
    pending.catch(() => browserGuards.delete(source.key));
  }
  const guard = await pending;
  await guard.add(entry);
  (t as Closable).on?.("close", () => void guard.remove(entry));
  return true;
}

/** Guard one page target over its own CDP session (and its out-of-process frames). */
async function guardPageSession(open: () => Promise<CdpSessionLike>, entry: FetchGuardEntry): Promise<void> {
  const guard = new CdpFetchGuard(await open());
  await guard.add(entry);
}

async function guardPlaywrightPage(context: PlaywrightContextLike, page: PlaywrightPageLike, entry: FetchGuardEntry): Promise<void> {
  await guardPageSession(() => context.newCDPSession(page), entry);
  // Out-of-process iframes are separate targets with their own session. Best effort:
  // the frame's first requests can precede the adoption (see the module docs).
  const adopted = new WeakSet<object>();
  page.on?.("framenavigated", ((frame: object) => {
    if (adopted.has(frame) || frame === page.mainFrame()) return;
    adopted.add(frame);
    void guardPageSession(() => context.newCDPSession(frame), entry).catch(() => {
      // In-process frame: already covered by the page session.
    });
  }) as (arg: never) => void);
}

/** The DevTools endpoint for a Playwright page or context of an attached browser, if known. */
function devtoolsEndpointFor(context: PlaywrightContextLike, options: EgressRouteGuardOptions): string | null {
  if (options.cdpEndpoint) return options.cdpEndpoint;
  const browser = context.browser?.();
  return (browser && devtoolsEndpoints.get(browser)) ?? null;
}

/**
 * Playwright page in page scope: with a DevTools endpoint, the target tree guard (the
 * page plus every popup, OOPIF and worker it spawns, each paused until guarded);
 * without one, the page's own session plus best-effort OOPIF adoption.
 */
async function guardPlaywrightPageScope(page: PlaywrightPageLike, entry: FetchGuardEntry): Promise<void> {
  const context = page.context();
  const endpoint = devtoolsEndpointFor(context, entry.options);
  if (endpoint) {
    const { targetId } = await targetInfoOver(() => context.newCDPSession(page));
    const flat = await openRawFlatCdp(endpoint);
    // The page itself keeps routeWebSocket; the facade goes on the targets it spawns.
    await startTreeGuard(flat, entry, { targetIds: [targetId], contextIds: [] }, (info, initial) => !initial, page);
    return;
  }
  await guardPlaywrightPage(context, page, entry);
}

/** A Playwright context without a browser-target session, over its DevTools endpoint. */
async function guardPlaywrightContextScope(ctx: PlaywrightContextLike, entry: FetchGuardEntry): Promise<boolean> {
  const endpoint = devtoolsEndpointFor(ctx, entry.options);
  const first = ctx.pages?.()[0];
  if (!endpoint || !first) return false;
  const { browserContextId } = await targetInfoOver(() => ctx.newCDPSession(first));
  if (!browserContextId) return false;
  const flat = await openRawFlatCdp(endpoint);
  // routeWebSocket on the context covers every page of it, popups included.
  await startTreeGuard(flat, entry, { targetIds: [], contextIds: [browserContextId] }, () => false, ctx);
  return true;
}

/** Puppeteer page of a browser we do not own: the target tree guard over its browser session. */
async function guardPuppeteerPageScope(page: PuppeteerPageLike, entry: FetchGuardEntry): Promise<void> {
  const target = page.browser?.()?.target?.();
  if (target && typeof target.createCDPSession === "function") {
    const root = (await target.createCDPSession()) as PuppeteerSessionWithConnection;
    const flat = puppeteerFlat(root);
    if (flat) {
      try {
        const { targetId } = await targetInfoOver(() => page.createCDPSession());
        await startTreeGuard(flat, entry, { targetIds: [targetId], contextIds: [] }, () => true, page);
        return;
      } catch {
        await flat.close();
      }
    } else {
      await root.detach?.().catch(() => {});
    }
  }
  // No browser session (or no child sessions): the page's own session and the facade.
  const session = await page.createCDPSession();
  await new CdpFetchGuard(session).add(entry);
  await installWebSocketShim(session, entry.check, entry.options);
}

async function guardPages(t: object, entry: FetchGuardEntry): Promise<boolean> {
  if (isPlaywrightPage(t)) {
    await guardPlaywrightPageScope(t, entry);
    return true;
  }
  if (isPlaywrightContext(t)) {
    const ctx = t;
    if (entry.options.scope !== "page" && (await guardPlaywrightContextScope(ctx, entry))) return true;
    ctx.on?.("page", ((page: PlaywrightPageLike) => void guardPlaywrightPage(ctx, page, entry).catch(() => {})) as (arg: never) => void);
    for (const page of ctx.pages?.() ?? []) await guardPlaywrightPage(ctx, page as PlaywrightPageLike, entry);
    return true;
  }
  if (isPuppeteerPage(t)) {
    await guardPuppeteerPageScope(t, entry);
    return true;
  }
  return false;
}

/**
 * Install the egress policy on a Playwright BrowserContext/Page or a Puppeteer Page.
 * Every request the browser makes — navigation, subresource, popup, worker,
 * script-initiated redirect, and every hop of a redirect chain — is checked before it
 * is sent; refused requests fail with `net::ERR_BLOCKED_BY_CLIENT`.
 *
 * Default mechanism: Chrome-native CDP `Fetch` (see {@link EgressGuardMechanism}). A
 * browser this process launched — including a persistent profile, which Playwright
 * gives a Browser handle — is guarded at its browser target ("cdp-browser"), which
 * covers popups, out-of-process iframes, dedicated and service workers from their first
 * request. A page of a browser we do not own (CDP attach) is guarded on its own
 * session ("cdp-page"); with a child-session-capable connection (Puppeteer, or a
 * Playwright browser whose DevTools endpoint is known, see `cdpEndpoint`) the guard
 * also auto-attaches, paused, to the popups that page opens and to its out-of-process
 * iframes and workers, and guards each before its first request, without intercepting
 * the person's other tabs. A whole Playwright context without a browser-target session
 * is guarded the same way by browser context when its endpoint is known, and otherwise
 * keeps the "route" guard (which covers its popups from their first request); pass
 * `scope: "page"` to force per-page CDP there. WebSockets are checked at the handshake:
 * `routeWebSocket` on Playwright, a CDP-installed `WebSocket` facade on Puppeteer pages
 * and on auto-attached child targets. Where no CDP session can be opened
 * (non-Chromium, test fakes) or `HYPERCRAWL_EGRESS_GUARD=route`, the Phase 2 `route` /
 * request-interception guard is used instead.
 *
 * One mechanism per target: the CDP guard never registers a Playwright `route`, so it
 * coexists with other code's `route` handlers (resource blocking, lean load): Chrome
 * chains the interception clients and a request is sent only when every client
 * continues it.
 *
 * Returns false (no-op) when the escape hatch is on or the target has no interception
 * surface.
 */
export async function installEgressRouteGuard(target: unknown, options: EgressRouteGuardOptions = {}): Promise<boolean> {
  const allowPrivate = options.allowPrivate ?? isPrivateNetworkAllowed();
  if (allowPrivate || !target || typeof target !== "object") return false;
  if (guarded.has(target)) return true;
  const check = createEgressRequestCheck(options);
  const mechanism = options.mechanism ?? configuredGuardMechanism();
  if (mechanism !== "route") {
    const entry: FetchGuardEntry = { check, options };
    try {
      let installed: EgressGuardMechanism | null = null;
      if (options.scope !== "page" && (await guardBrowser(target, entry))) installed = "cdp-browser";
      // A whole Playwright context without a browser-target session (a context of an
      // attached browser) gets CDP only where every page of it can be paused before its
      // first request: over its DevTools endpoint (auto-attach by browser context), or
      // per page when asked for. Otherwise it stays on route, which covers every page of
      // the context from its first request.
      else if (
        options.scope !== "browser" &&
        (options.scope === "page" || !isPlaywrightContext(target) || devtoolsEndpointFor(target, options) !== null) &&
        (await guardPages(target, entry))
      ) {
        installed = "cdp-page";
      }
      if (installed) {
        await installWebSocketGuard(target as Partial<PlaywrightRoutable>, check, options);
        guarded.set(target, installed);
        return true;
      }
    } catch (error) {
      if (mechanism === "cdp") throw error;
      // No CDP here (closed session, non-Chromium): fall back to route below.
    }
    if (mechanism === "cdp") return false;
  }
  return installRouteGuard(target, options, check);
}
