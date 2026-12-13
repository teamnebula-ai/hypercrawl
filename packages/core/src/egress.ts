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
    if (reason) deny(`${hostname} is a ${reason} address`, url.href);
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
    if (reason) deny(`hostname '${hostname}' resolves to a ${reason} address (${address})`, url.href);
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
  on?: (event: "request", listener: (request: PlaywrightRequestLike) => void) => unknown;
}
interface PlaywrightRouteLike {
  request(): { url(): string };
  abort(errorCode?: string): Promise<void>;
  continue(): Promise<void>;
  fallback?(): Promise<void>;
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
}

/**
 * Install the egress policy on a Playwright BrowserContext/Page (`route`) or a
 * Puppeteer Page (`setRequestInterception`). Every request the browser makes —
 * navigation, subresource, popup, script-initiated redirect — is checked; refused
 * requests are aborted with `blockedbyclient`.
 *
 * HTTP 3xx redirects: Puppeteer intercepts each hop. Playwright's `route` only sees
 * the first URL of a redirect chain, so the guard also watches `request` events and
 * closes the page when a redirect lands on a refused destination, so its response is
 * never read. Returns false (no-op) when the escape hatch is on or the target has no
 * interception surface.
 */
export async function installEgressRouteGuard(target: unknown, options: EgressRouteGuardOptions = {}): Promise<boolean> {
  const allowPrivate = options.allowPrivate ?? isPrivateNetworkAllowed();
  if (allowPrivate || !target || typeof target !== "object") return false;
  const check = createEgressRequestCheck(options);
  const t = target as Partial<PlaywrightRoutable & PuppeteerInterceptable>;
  if (typeof t.route === "function") {
    await t.route("**/*", async (route) => {
      const url = route.request().url();
      const reason = await check(url);
      try {
        if (reason) {
          options.onBlocked?.(url, reason);
          await route.abort("blockedbyclient");
        } else if (options.allowWith === "fallback" && typeof route.fallback === "function") {
          await route.fallback();
        } else {
          await route.continue();
        }
      } catch {
        // The page or context closed mid-request; nothing left to guard.
      }
    });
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
    return true;
  }
  return false;
}
