/**
 * Bounded "settle" phase for the learning loop's recording pass.
 *
 * Single-page apps fetch their data late: after hydration, after a timer, on idle, or via a
 * second-hop request that needs the first one's answer. A recording pass that stops at the
 * load event (or after a fixed pause) misses those endpoints, so the second run cannot replay
 * them. A fixed long pause would fix that but makes every static page pay for it.
 *
 * `settlePage` decides from one look at the loaded page whether it is an SPA at all
 * (framework markers, a near-empty scripted body, a busy region, XHR/fetch still pending).
 * A static page returns immediately. A page with SPA evidence is held for at least
 * `minSpaMs` and until the network has been quiet for `networkQuietMs`, the DOM for
 * `domQuietMs`, and the page no longer looks like a loading shell; a page flagged only by
 * pending requests waits just for those (`pendingQuietMs`). Never past `maxMs`. Long polls (pending past `longRequestMs`) and endpoints
 * that keep repeating (analytics beacons, polling) do not count as activity, so they cannot
 * hold the settle open.
 *
 * Pure over an injected `SettleProbe` (clock, sleep, page inspection, network snapshot), so
 * the timing rules run on a virtual clock in tests and the bench; `settleRecordingPage` is the
 * thin live wiring shared by the Playwright and Puppeteer recording sessions.
 */

/** What one look at the page shows. */
export interface PageSignals {
  /** Framework fingerprints found (e.g. "next", "react", "vue"). */
  markers: string[];
  /** Length of the visible body text, whitespace collapsed. */
  textLength: number;
  /** Element count (a cheap DOM-change signature together with textLength). */
  domSize: number;
  /** An aria-busy region or a skeleton/spinner placeholder is present. */
  busy: boolean;
  /** Number of <script> elements (a page with none cannot load anything later). */
  scripts: number;
}

export interface NetworkSnapshot {
  /** XHR/fetch/script requests in flight, excluding long-lived ones and repeat noise. */
  inflight: number;
  /** When a counted request last started or finished (-Infinity when none has). */
  lastActivityAt: number;
}

export interface SettleProbe {
  now(): number;
  sleep(ms: number): Promise<void>;
  inspect(): Promise<PageSignals>;
  network(): NetworkSnapshot;
}

export interface SettleOptions {
  /** Hard cap on the settle (ms). */
  maxMs?: number;
  /** How often the page is looked at while settling (ms). */
  pollMs?: number;
  /** Network quiet window (ms) on a page with SPA evidence (framework, shell, busy region). */
  networkQuietMs?: number;
  /** Network quiet window (ms) on a page flagged only because requests were still pending. */
  pendingQuietMs?: number;
  /** Minimum settle (ms) on a page with SPA evidence: deferred/idle fetches start late. */
  minSpaMs?: number;
  /** DOM quiet window (ms). */
  domQuietMs?: number;
  /** Visible text below this (on a page with scripts) reads as a loading shell. */
  shellTextChars?: number;
}

export interface SettleResult {
  spa: boolean;
  reason: "static" | "quiet" | "cap";
  waitedMs: number;
  /** Why the page was treated as an SPA (empty for a static page). */
  signals: string[];
}

export const SETTLE_DEFAULTS = {
  maxMs: 6_000,
  pollMs: 100,
  networkQuietMs: 1_200,
  pendingQuietMs: 700,
  minSpaMs: 1_500,
  domQuietMs: 500,
  shellTextChars: 80,
  longRequestMs: 2_000,
  repeatLimit: 3,
} as const;

function isShell(s: PageSignals, shellTextChars: number): boolean {
  return s.busy || (s.scripts > 0 && s.textLength < shellTextChars);
}

/** Reasons the loaded page looks like an SPA; empty means static (do not wait). */
export function looksLikeSpa(
  s: PageSignals,
  net: NetworkSnapshot,
  shellTextChars: number = SETTLE_DEFAULTS.shellTextChars,
): string[] {
  const out = s.markers.map((m) => `framework:${m}`);
  if (s.scripts > 0 && s.textLength < shellTextChars) out.push("shell");
  if (s.busy) out.push("busy");
  if (net.inflight > 0) out.push("pending-requests");
  return out;
}

const signature = (s: PageSignals): string => `${s.domSize}:${s.textLength}`;

export async function settlePage(probe: SettleProbe, opts: SettleOptions = {}): Promise<SettleResult> {
  const maxMs = opts.maxMs ?? SETTLE_DEFAULTS.maxMs;
  const pollMs = opts.pollMs ?? SETTLE_DEFAULTS.pollMs;
  const strongQuietMs = opts.networkQuietMs ?? SETTLE_DEFAULTS.networkQuietMs;
  const pendingQuietMs = opts.pendingQuietMs ?? SETTLE_DEFAULTS.pendingQuietMs;
  const minSpaMs = opts.minSpaMs ?? SETTLE_DEFAULTS.minSpaMs;
  const domQuietMs = opts.domQuietMs ?? SETTLE_DEFAULTS.domQuietMs;
  const shellTextChars = opts.shellTextChars ?? SETTLE_DEFAULTS.shellTextChars;

  const start = probe.now();
  let first: PageSignals | null = null;
  try {
    first = await probe.inspect();
  } catch {
    // The page is mid-navigation: treat it as unsettled.
  }
  const signals = first ? looksLikeSpa(first, probe.network(), shellTextChars) : ["uninspectable"];
  if (signals.length === 0) return { spa: false, reason: "static", waitedMs: probe.now() - start, signals };

  // Framework/shell/busy evidence means late data is likely: longer quiet window and a
  // minimum settle. A page flagged only by in-flight requests just lets them finish.
  const strong = signals.some((s) => s !== "pending-requests");
  const networkQuietMs = strong ? strongQuietMs : pendingQuietMs;
  const minMs = strong ? Math.min(minSpaMs, maxMs) : 0;
  let lastSig = first ? signature(first) : "";
  let lastDomChange = start;
  for (;;) {
    const elapsed = probe.now() - start;
    if (elapsed >= maxMs) return { spa: true, reason: "cap", waitedMs: elapsed, signals };
    await probe.sleep(Math.min(pollMs, maxMs - elapsed));
    const t = probe.now();
    let cur: PageSignals | null = null;
    try {
      cur = await probe.inspect();
    } catch {
      cur = null;
    }
    if (!cur) {
      lastDomChange = t;
      continue;
    }
    const sig = signature(cur);
    if (sig !== lastSig) {
      lastSig = sig;
      lastDomChange = t;
    }
    const net = probe.network();
    const networkQuiet = net.inflight === 0 && t - net.lastActivityAt >= networkQuietMs;
    const domQuiet = t - lastDomChange >= domQuietMs;
    if (t - start >= minMs && networkQuiet && domQuiet && !isShell(cur, shellTextChars)) {
      return { spa: true, reason: "quiet", waitedMs: t - start, signals };
    }
  }
}

const COUNTED_TYPES = new Set(["xhr", "fetch", "script"]);

function endpointKey(url: string): string {
  try {
    const u = new URL(url, "http://relative.invalid/");
    return `${u.origin}${u.pathname}`;
  } catch {
    return url;
  }
}

/**
 * Network activity as the settle sees it. Only XHR/fetch/script requests count (images,
 * fonts, beacons, event streams and sockets never gate the settle). A request pending longer
 * than `longRequestMs` is a long poll or stream and stops counting as in flight. An endpoint
 * (origin + path) seen more than `repeatLimit` times is polling or analytics noise: its
 * further requests are ignored entirely.
 */
export class NetworkActivity {
  private readonly inflight = new Map<object, number>();
  private readonly seen = new Map<string, number>();
  private lastActivityAt = Number.NEGATIVE_INFINITY;
  private readonly longRequestMs: number;
  private readonly repeatLimit: number;

  constructor(
    private readonly now: () => number,
    opts: { longRequestMs?: number; repeatLimit?: number } = {},
  ) {
    this.longRequestMs = opts.longRequestMs ?? SETTLE_DEFAULTS.longRequestMs;
    this.repeatLimit = opts.repeatLimit ?? SETTLE_DEFAULTS.repeatLimit;
  }

  request(key: object, url: string, resourceType: string | undefined): void {
    if (!resourceType || !COUNTED_TYPES.has(resourceType)) return;
    const ep = endpointKey(url);
    const n = (this.seen.get(ep) ?? 0) + 1;
    this.seen.set(ep, n);
    if (n > this.repeatLimit) return;
    const t = this.now();
    this.inflight.set(key, t);
    this.lastActivityAt = t;
  }

  finished(key: object): void {
    if (!this.inflight.delete(key)) return;
    this.lastActivityAt = this.now();
  }

  snapshot(): NetworkSnapshot {
    const t = this.now();
    let n = 0;
    for (const started of this.inflight.values()) if (t - started < this.longRequestMs) n++;
    return { inflight: n, lastActivityAt: this.lastActivityAt };
  }
}

/** The request-event surface Playwright and Puppeteer pages share. */
export interface RequestLike {
  url(): string;
  resourceType(): string;
}
export interface RequestEmitter {
  on(event: "request" | "requestfinished" | "requestfailed", handler: (req: RequestLike) => void): unknown;
  off?(event: "request" | "requestfinished" | "requestfailed", handler: (req: RequestLike) => void): unknown;
}

/** Attach a NetworkActivity to a live page's request events (before navigating). */
export function trackNetworkActivity(
  page: RequestEmitter,
  now: () => number = Date.now,
): { activity: NetworkActivity; detach: () => void } {
  const activity = new NetworkActivity(now);
  const onRequest = (r: RequestLike): void => {
    try {
      activity.request(r, r.url(), r.resourceType());
    } catch {
      // A request object without these accessors is ignored.
    }
  };
  const onDone = (r: RequestLike): void => activity.finished(r);
  page.on("request", onRequest);
  page.on("requestfinished", onDone);
  page.on("requestfailed", onDone);
  return {
    activity,
    detach: () => {
      page.off?.("request", onRequest);
      page.off?.("requestfinished", onDone);
      page.off?.("requestfailed", onDone);
    },
  };
}

/**
 * In-page inspection, as a string expression so no bundler helper leaks into the page and it
 * runs unchanged under Playwright's and Puppeteer's `evaluate`.
 */
export const INSPECT_PAGE_SCRIPT = `(() => {
  const q = (s) => { try { return !!document.querySelector(s); } catch (e) { return false; } };
  const w = window;
  const markers = [];
  if (q('#__next') || q('script#__NEXT_DATA__') || w.__NEXT_DATA__) markers.push('next');
  if (q('#__nuxt') || w.__NUXT__) markers.push('nuxt');
  if (q('[data-reactroot]') || q('#root')) markers.push('react');
  if (q('[ng-version]') || q('app-root')) markers.push('angular');
  if (q('[data-v-app]') || q('[data-server-rendered]')) markers.push('vue');
  if (q('[data-sveltekit-hydrate]') || q('[data-sveltekit-preload-data]')) markers.push('svelte');
  if (q('astro-island')) markers.push('astro');
  if (w.__remixContext) markers.push('remix');
  if (q('body > #app')) markers.push('app-root');
  const b = document.body;
  const text = b ? String(b.innerText || '').replace(/\\s+/g, ' ').trim() : '';
  const busy = q('[aria-busy="true"]') || q('[class*="skeleton"]') || q('.spinner') || q('.loading');
  return {
    markers,
    textLength: text.length,
    domSize: document.getElementsByTagName('*').length,
    busy,
    scripts: document.scripts.length,
  };
})()`;

/** The page surface the live settle needs. */
export interface EvaluatingPage {
  evaluate(expression: string): Promise<unknown>;
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Run the bounded settle against a live page and its tracked network activity. */
export function settleRecordingPage(
  page: EvaluatingPage,
  activity: NetworkActivity,
  opts: SettleOptions = {},
): Promise<SettleResult> {
  return settlePage(
    {
      now: Date.now,
      sleep: delay,
      inspect: async () => (await page.evaluate(INSPECT_PAGE_SCRIPT)) as PageSignals,
      network: () => activity.snapshot(),
    },
    opts,
  );
}
