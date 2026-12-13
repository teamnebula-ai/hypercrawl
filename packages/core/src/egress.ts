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
   * "page" intercepts only the given page (or each page of the given context). The
   * default picks "browser" for browsers this process launched and "page" otherwise
   * (CDP attach, persistent profiles). Never use "browser" on a person's own browser.
   */
  scope?: "browser" | "page";
  /**
   * CDP mechanism: rewrite an allowed request's headers before Chrome sends it (the
   * stealth layer's Sec-CH-UA normalization). Return null to leave them unchanged.
   */
  requestHeaders?: (headers: Record<string, string>, url: string) => Record<string, string> | null;
}

/**
 * How a guard intercepts:
 *
 * - "cdp-browser": one CDP `Fetch.enable` (request stage, every resource type) on the
 *   browser target. Chrome pauses every request of every target — including each
 *   redirect hop as its own `Fetch.requestPaused` — before it is sent; the guard
 *   answers `Fetch.continueRequest` or `Fetch.failRequest(BlockedByClient)`. Requests
 *   leave from Chrome's own network stack (its TLS/HTTP2 fingerprint).
 * - "cdp-page": the same on one page's own CDP session (plus its out-of-process
 *   frames, best effort). Used for browsers we do not own.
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

/**
 * Mark a browser this process did not launch (CDP attach to a person's browser). The
 * guard never intercepts at such a browser's target, only on the pages we open.
 */
export function markExternalBrowser(browser: unknown): void {
  if (browser && typeof browser === "object") externalBrowsers.add(browser);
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
 * `route` and of Fetch interception) before the browser opens the socket.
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

async function guardPages(t: object, entry: FetchGuardEntry): Promise<boolean> {
  if (isPlaywrightPage(t)) {
    await guardPlaywrightPage(t.context(), t, entry);
    return true;
  }
  if (isPlaywrightContext(t)) {
    const ctx = t;
    ctx.on?.("page", ((page: PlaywrightPageLike) => void guardPlaywrightPage(ctx, page, entry).catch(() => {})) as (arg: never) => void);
    for (const page of ctx.pages?.() ?? []) await guardPlaywrightPage(ctx, page as PlaywrightPageLike, entry);
    return true;
  }
  if (isPuppeteerPage(t)) {
    await guardPageSession(() => t.createCDPSession(), entry);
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
 * browser this process launched is guarded at its browser target ("cdp-browser"), which
 * covers popups, out-of-process iframes, dedicated and service workers from their first
 * request. A page of a browser we do not own (CDP attach) is guarded on its own
 * session ("cdp-page"). A whole Playwright context that has no browser-target session
 * (persistent profile, a new context in a person's browser) keeps the "route" guard,
 * which covers popups from their first request; pass `scope: "page"` to force per-page
 * CDP there. Playwright WebSockets are
 * checked at the handshake with `routeWebSocket` in every mode. Where no CDP session can
 * be opened (non-Chromium, test fakes) or `HYPERCRAWL_EGRESS_GUARD=route`, the Phase 2
 * `route` / request-interception guard is used instead.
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
      // A whole context without a browser-target session (persistent profile, a
      // person's browser) stays on route unless per-page was asked for: per-page CDP
      // adopts new pages from the "page" event, after a popup's first request may have
      // left, while route covers every page of the context from its first request.
      else if (
        options.scope !== "browser" &&
        (options.scope === "page" || !isPlaywrightContext(target)) &&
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
