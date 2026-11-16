/**
 * The platform provider contract.
 *
 * Replaces core/specialists.ts, whose `fetch` returned HTML — which forced
 * rung-runners.ts to set `data: html`, flattening structured platform records
 * (follower counts, engagement, timestamps) into prose. Here `records` is the
 * product and `html` is an optional rendering for the markdown path.
 */

export type PlatformCapability =
  | "profile"
  | "posts"
  | "events"
  | "guests"
  | "search"
  | "comments"
  | "company"
  | "followers"
  | "contact";


/** One extracted item. `fields` is mapper-owned and documented per provider. */
export interface PlatformRecord {
  /** Stable id within the platform (post id, profile slug). */
  id: string;
  /** Canonical URL for this record, when one exists. */
  url?: string;
  /** Structured platform fields. Never prose. */
  fields: Record<string, unknown>;
  /** Platform-reported creation time, ISO 8601. */
  createdAt?: string;
}

export interface PlatformResult {
  kind: PlatformCapability;
  /** The product. Never flattened to prose. */
  records: PlatformRecord[];
  /** Optional rendering so the existing markdown path keeps working. */
  html?: string;
  /** USD attributable to this call. 0 for native providers with no metered call. */
  costUsd: number;
  /** Which engine produced this: "native" | "native:degraded-unblocker". */
  engine: string;
}

/**
 * How a read reaches a platform. `direct` is logged out from the server's own
 * address: free, no account at stake, and limited to what the public page shows.
 * `protected` is the signed-in account on its proxy: metered, and able to see more.
 * Posting and logins never come through here; they always use the account's exit.
 */
export type ReadRoute = "direct" | "protected";

/** What the router is asked. `directResult` is set on the second ask, after a direct miss. */
export interface ReadAsk {
  platform: string;
  capability: PlatformCapability;
  url: string;
  limit?: number;
  /** The caller's reason, in its own words. Untrusted text. */
  purpose?: string;
  directResult?: { records: number; error?: string };
}

/** How a routed read ended. */
export interface ReadOutcome {
  platform: string;
  capability: PlatformCapability;
  url: string;
  route: ReadRoute;
  records: number;
  error?: string;
}

export interface PlatformRequest {
  capability: PlatformCapability;
  /** URL-addressed entry. Mutually exclusive with `input` in practice. */
  url?: string;
  /** Directly-addressed entry (search terms, hashtags, handles). */
  input?: Record<string, unknown>;
  /** Caller's cap on returned records. Providers SHOULD honor it. */
  limit?: number;
  /** Why the caller wants this, for a provider that routes reads. Untrusted text. */
  purpose?: string;
}

export interface PlatformContext {
  /** Authenticated browser/session cookies for owned-data platform exports. */
  cookies?: Array<{ name: string; value: string; domain?: string; path?: string }>;
  /** Prebuilt Cookie header for owned-data platform exports. */
  cookieHeader?: string;
  /**
   * Sign an unsigned platform-API URL, returning the signed URL. Supplied by the
   * wiring layer for platforms whose private API requires request signing
   * (TikTok `X-Bogus`/`msToken`, Facebook `doc_id`). The signer owns ALL signing
   * params, so a provider just hands it the base URL. Absent -> a provider that
   * needs signing returns null (INAPPLICABLE) rather than firing an unsigned
   * request that the platform will block. The real signer executes the
   * platform's own JS in a browser context; it is the per-platform maintenance
   * surface, injected here so the provider stays pure and testable.
   */
  sign?: (unsignedUrl: string) => Promise<string>;
  /**
   * Path-B native capture: load `navigateUrl` in a REAL browser (HyperCrawl's own
   * hardened browser through a residential/mobile proxy) and return the JSON body
   * of the first network response whose URL contains `matchUrlSubstring`. The
   * platform's own JS signs the request (TikTok X-Bogus/msToken, IG csrf, ...), so
   * we never reverse-engineer a signer — we capture what the page fetches. Supplied
   * by the wiring layer; absent -> a provider that needs it falls back to a signed
   * direct fetch (ctx.sign) or returns null.
   */
  browserCapture?: (navigateUrl: string, matchUrlSubstring: string) => Promise<unknown | null>;
  /**
   * Path-B native capture, MULTI-PAGE variant: same as `browserCapture` but keeps
   * scrolling and returns EVERY matching XHR body (up to a cap), not just the first.
   * Providers use it to paginate — TikTok's `item_list`, IG's graphql timeline, and
   * X's `UserTweets` all fire successive pages as the page scrolls. Returns `[]` when
   * nothing matched. Absent -> a provider falls back to single-page `browserCapture`.
   */
  browserCaptureAll?: (navigateUrl: string, matchUrlSubstring: string, maxPages?: number) => Promise<unknown[]>;
  /**
   * Path-B native capture, HTML variant: load `navigateUrl` in HyperCrawl's own
   * hardened browser (through a residential/mobile proxy) and return the page's
   * fully-rendered HTML — for platforms that EMBED their data as JSON in the
   * document rather than (only) fetching it over XHR. Instagram is the case: the
   * profile page reliably ships the profile + first page of media inside a
   * `<script type="application/json">` blob even when the `/api/graphql` XHR is
   * flaky/IP-gated, so parsing the embedded JSON is the robust primary path and
   * `browserCapture` (XHR interception) is the pagination secondary. Supplied by
   * the wiring layer; absent -> a provider that needs it falls back or returns null.
   */
  browserRenderHtml?: (navigateUrl: string) => Promise<string | null>;
  /**
   * Rendered HTML of a public page, logged out and with no proxy. Absent -> the
   * provider has no direct route. See {@link ReadRoute}.
   */
  directRenderHtml?: (navigateUrl: string) => Promise<string | null>;
  /**
   * Picks the route for a read. Absent -> the provider keeps its signed-in capture,
   * which is what an account check needs. After a direct miss, `protected` means
   * escalate and `direct` means stop without spending.
   */
  routeRead?: (ask: ReadAsk) => Promise<ReadRoute>;
  /** Told how each routed read ended, for logging and the router's history. */
  onRead?: (outcome: ReadOutcome) => void;
  /**
   * Told WHY a provider returned null when the cause is not the input: an HTTP
   * refusal, a missing credential. The acquire ladder treats null as "try the
   * next rung" and need not listen; the directly-addressed hypercrawl_platform
   * tool reports it, so a 403 is not passed off as "inapplicable input".
   */
  onUnavailable?: (reason: string) => void;
  /** Injected for tests. */
  fetch?: typeof fetch;
}

export interface PlatformProvider {
  /** Stable id, used for direct addressing: "linkedin" | "reddit" | "beehiiv". */
  id: string;
  /** Does this provider handle the URL's domain? */
  matches(url: string): boolean;
  /** Capabilities this provider can serve. */
  capabilities: PlatformCapability[];
  /**
   * This provider's domain WALLS normal crawling (authwall/anti-bot), so the
   * acquire ladder should short-circuit to the specialist rung instead of
   * climbing. Providers whose sources are publicly fetchable leave this false —
   * forcing rung 6 for them makes a provider miss a hard failure instead of
   * falling back to the cheaper waterfall.
   */
  shortCircuits?: boolean;
  /**
   * Which capability a bare URL maps to, for URL-addressed fetches.
   *
   * A provider that routes by URL shape (LinkedIn: /in vs /company vs
   * /recent-activity) knows this; the registry cannot guess it. Omit when
   * capabilities[0] is always right for a URL (single-capability providers,
   * or providers whose URLs all mean the same thing). Return null for a URL
   * this provider cannot serve.
   */
  capabilityForUrl?(url: string): PlatformCapability | null;
  /**
   * Run the request. Returns null when INAPPLICABLE (unsupported capability,
   * unroutable URL, missing credential) so the acquire() ladder records a skip
   * and climbs. Throws on transient failure so it is classified as a flake.
   */
  fetch(req: PlatformRequest, ctx: PlatformContext): Promise<PlatformResult | null>;
}
