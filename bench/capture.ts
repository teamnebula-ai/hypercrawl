/**
 * Polite real-page capture for the blind benchmark corpus.
 *
 *   npm run bench:capture -- --list urls.txt [--category product] [--render] [--force]
 *   npm run bench:capture -- --validate
 *   npm run bench:capture -- --from-manifest --vantage browser --ua-profile browser [--proxy URL]
 *
 * Second vantage: `--vantage <name>` writes to bench/corpus/vantages/<name>/raw/ and
 * bench/corpus/vantages.json (keyed by vantage) instead of the primary manifest.
 * `--ua-profile browser` sends a desktop-Chrome navigation profile; `--proxy URL` (or
 * BENCH_CAPTURE_PROXY) routes every request, robots.txt included, through an
 * outbound HTTP(S) proxy. Both are only allowed on a separate vantage, so the
 * primary corpus always stays the honest-bot, direct capture. Robots.txt is still
 * honoured for the HyperCrawlBench token and the per-host rate limit is unchanged.
 *
 * List format: one URL per line, optionally followed by whitespace and a category
 * (`https://example.com/p/1 product`); `#` at line start or after whitespace starts a comment. `--category` is the
 * default for lines without one.
 *
 * Politeness: robots.txt is fetched once per origin and honoured for the
 * HyperCrawlBench token (project robots logic; an unreachable robots.txt means
 * "do not crawl", a 4xx means "no rules"); at most one request per second per
 * host (longer when robots.txt asks via Crawl-delay); a descriptive UA naming the
 * project; no cookies, no login, no challenge solving. A page that serves a bot
 * challenge is stored as-is: that is gold data for block detection.
 *
 * Storage: scrubbed HTML + status + kept headers + final URL in
 * bench/corpus/raw/<id>.json (gitignored); bench/corpus/manifest.json is upserted
 * (URL, category, capture date, content hash). Nothing unscrubbed touches disk.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { plainFetch, renderPage, robotsPolicy, type PlainFetchResult } from "./adapters.js";
import {
  CAPTURE_UA,
  CAPTURE_UA_TOKEN,
  CATEGORIES,
  emptyManifest,
  entryId,
  loadManifest,
  loadRaw,
  manifestPath,
  rawDir,
  rawPath,
  saveManifest,
  sha256,
  validateManifest,
  type Category,
  type CorpusEntry,
  type CorpusManifest,
  type RawSnapshot,
} from "./live/corpus.js";
import { scrubHeaders, scrubText, scrubUrl } from "./live/scrub.js";
import {
  PRIMARY_VANTAGE,
  UA_PROFILES,
  VANTAGE_NAME,
  describeProxy,
  emptyVantages,
  loadVantageRaw,
  loadVantages,
  profileHeaders,
  saveVantages,
  vantageRawDir,
  vantageRawPath,
  type UaProfile,
  type VantageEntry,
  type VantageInfo,
} from "./live/vantage.js";
import { errMsg } from "./lib/util.js";

const MIN_DELAY_MS = 1000;
const MAX_CRAWL_DELAY_S = 30;
const TIMEOUT_MS = 20_000;
const HOST_CONCURRENCY = 8;

export interface Args {
  list?: string;
  category?: Category;
  render: boolean;
  force: boolean;
  validate: boolean;
  rescrub: boolean;
  delayMs: number;
  /** "primary" = bench/corpus/manifest.json + raw/; any other name = a second vantage. */
  vantage: string;
  uaProfile: UaProfile;
  /** Outbound HTTP(S) proxy URL (second vantage only). */
  proxy?: string;
  /** Capture the URLs already in the primary manifest. */
  fromManifest: boolean;
}

const USAGE =
  "usage: npm run bench:capture -- (--list urls.txt | --from-manifest) [--category c] [--render] [--force] [--delay-ms n]\n" +
  "                                [--vantage name [--ua-profile bench|browser] [--proxy URL]] | --validate | --rescrub\n";

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): Args {
  const a: Args = { render: false, force: false, validate: false, rescrub: false, delayMs: MIN_DELAY_MS, vantage: PRIMARY_VANTAGE, uaProfile: "bench", fromManifest: false };
  let proxyArg: string | undefined;
  let profileSet = false;
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === "--list") a.list = argv[++i];
    else if (x === "--category") a.category = asCategory(argv[++i] ?? "");
    else if (x === "--render") a.render = true;
    else if (x === "--force") a.force = true;
    else if (x === "--validate") a.validate = true;
    else if (x === "--rescrub") a.rescrub = true;
    else if (x === "--from-manifest") a.fromManifest = true;
    else if (x === "--delay-ms") a.delayMs = Math.max(MIN_DELAY_MS, Number(argv[++i]) || MIN_DELAY_MS);
    else if (x === "--vantage") a.vantage = argv[++i] ?? "";
    else if (x === "--proxy") proxyArg = argv[++i] ?? "";
    else if (x === "--ua-profile") {
      const p = argv[++i] ?? "";
      if (!(UA_PROFILES as readonly string[]).includes(p)) throw new Error(`unknown --ua-profile "${p}" (known: ${UA_PROFILES.join(", ")})`);
      a.uaProfile = p as UaProfile;
      profileSet = true;
    } else if (x === "--help" || x === "-h") {
      process.stdout.write(USAGE);
      process.exit(0);
    } else throw new Error(`unknown argument: ${x}`);
  }
  if (!VANTAGE_NAME.test(a.vantage)) throw new Error(`invalid vantage name "${a.vantage}" (letters, digits, - and _)`);
  const primary = a.vantage === PRIMARY_VANTAGE;
  if (primary && (proxyArg !== undefined || (profileSet && a.uaProfile !== "bench"))) {
    throw new Error("a proxy or browser UA profile must capture into a separate vantage (--vantage <name>); the primary corpus stays the direct bench-UA capture");
  }
  // BENCH_CAPTURE_PROXY applies to second vantages only; the primary capture is always direct.
  const proxy = proxyArg ?? (primary ? undefined : env.BENCH_CAPTURE_PROXY || undefined);
  if (proxy !== undefined) {
    let u: URL;
    try { u = new URL(proxy); } catch { throw new Error("proxy is not a valid URL"); }
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("only http:// and https:// proxies are supported for capture");
    a.proxy = proxy;
  }
  return a;
}

function asCategory(s: string): Category {
  if (!(CATEGORIES as readonly string[]).includes(s)) throw new Error(`unknown category "${s}" (known: ${CATEGORIES.join(", ")})`);
  return s as Category;
}

export interface ListItem {
  url: string;
  category: Category;
}

export function parseList(text: string, fallback?: Category): ListItem[] {
  const out: ListItem[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, "").trim();
    if (!line) continue;
    const [url, cat] = line.split(/\s+/);
    if (!url) continue;
    const category = cat ? asCategory(cat) : fallback;
    if (!category) throw new Error(`no category for ${url} (add one on the line or pass --category)`);
    new URL(url); // throws on a malformed URL
    out.push({ url, category });
  }
  return out;
}

/** The primary manifest's URLs as a capture list (for re-capturing from another vantage). */
export function itemsFromManifest(m: CorpusManifest): ListItem[] {
  return m.entries.map((e) => ({ url: e.url, category: e.category }));
}

// ---------------------------------------------------------------------------
// Injected IO (tests pass fakes)

export type CaptureFetch = (url: string, opts: { userAgent: string; timeoutMs: number; accept?: string; headers?: Record<string, string>; proxy?: string }) => Promise<PlainFetchResult>;
export type CaptureRender = (url: string, opts: { userAgent: string; timeoutMs: number; proxy?: string }) => Promise<{ html: string; finalUrl: string; status?: number }>;

export interface CaptureDeps {
  fetch?: CaptureFetch;
  render?: CaptureRender;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
}

interface Io {
  fetch: CaptureFetch;
  render: CaptureRender;
  log: (line: string) => void;
  userAgent: string;
  headers: Record<string, string>;
  proxy?: string;
}

function ioFor(args: Args, deps: CaptureDeps): Io {
  const p = profileHeaders(args.uaProfile);
  return {
    fetch: deps.fetch ?? plainFetch,
    render: deps.render ?? renderPage,
    log: deps.log ?? ((l) => process.stderr.write(l + "\n")),
    userAgent: p.userAgent,
    headers: p.headers,
    ...(args.proxy ? { proxy: args.proxy } : {}),
  };
}

// ---------------------------------------------------------------------------
// Per-host politeness

class HostGate {
  private next = 0;
  constructor(private delayMs: number) {}
  setDelay(ms: number): void { this.delayMs = Math.max(this.delayMs, ms); }
  async wait(): Promise<void> {
    const now = Date.now();
    const at = Math.max(now, this.next);
    this.next = at + this.delayMs;
    if (at > now) await new Promise((r) => setTimeout(r, at - now));
  }
}

type Robots = { isAllowed: (p: string) => boolean; crawlDelaySeconds?: number; note: string };

async function loadRobots(origin: string, gate: HostGate, io: Io): Promise<Robots> {
  await gate.wait();
  try {
    const r = await io.fetch(`${origin}/robots.txt`, { userAgent: io.userAgent, timeoutMs: TIMEOUT_MS, ...reqExtras(io), accept: "text/plain,*/*;q=0.5" });
    if (r.status >= 200 && r.status < 300) {
      const looksHtml = /^\s*</.test(r.body);
      if (looksHtml) return { isAllowed: () => true, note: "robots.txt served HTML (treated as no rules)" };
      return { ...robotsPolicy(r.body, CAPTURE_UA_TOKEN), note: "robots.txt" };
    }
    if (r.status >= 400 && r.status < 500) return { isAllowed: () => true, note: `robots.txt ${r.status} (no rules)` };
    return { isAllowed: () => false, note: `robots.txt unreachable (${r.status}): not crawling` };
  } catch (e) {
    return { isAllowed: () => false, note: `robots.txt unreachable (${errMsg(e)}): not crawling` };
  }
}

function reqExtras(io: Io): { headers?: Record<string, string>; proxy?: string } {
  return { ...(Object.keys(io.headers).length ? { headers: io.headers } : {}), ...(io.proxy ? { proxy: io.proxy } : {}) };
}

function pathOf(u: URL): string {
  return `${u.pathname}${u.search}`;
}

// ---------------------------------------------------------------------------

interface Outcome {
  item: ListItem;
  entry?: CorpusEntry;
  raw?: RawSnapshot;
  skip?: string;
}

async function captureHost(
  host: string,
  items: ListItem[],
  args: Args,
  robotsCache: Map<string, Robots>,
  gates: Map<string, HostGate>,
  renderState: { enabled: boolean },
  onDone: (o: Outcome) => void,
  io: Io,
): Promise<void> {
  const gateFor = (h: string): HostGate => {
    let g = gates.get(h);
    if (!g) { g = new HostGate(args.delayMs); gates.set(h, g); }
    return g;
  };
  const robotsFor = async (u: URL): Promise<Robots> => {
    let r = robotsCache.get(u.origin);
    if (!r) {
      r = await loadRobots(u.origin, gateFor(u.host), io);
      robotsCache.set(u.origin, r);
      if (r.crawlDelaySeconds !== undefined && r.crawlDelaySeconds <= MAX_CRAWL_DELAY_S) gateFor(u.host).setDelay(r.crawlDelaySeconds * 1000);
    }
    return r;
  };
  void host;
  for (const item of items) {
    const u = new URL(item.url);
    const robots = await robotsFor(u);
    if (!robots.isAllowed(pathOf(u))) { onDone({ item, skip: `robots.txt disallows ${CAPTURE_UA_TOKEN} (${robots.note})` }); continue; }
    if ((robots.crawlDelaySeconds ?? 0) > MAX_CRAWL_DELAY_S) { onDone({ item, skip: `robots.txt Crawl-delay ${robots.crawlDelaySeconds}s exceeds ${MAX_CRAWL_DELAY_S}s` }); continue; }
    await gateFor(u.host).wait();
    let res;
    try {
      res = await io.fetch(item.url, { userAgent: io.userAgent, timeoutMs: TIMEOUT_MS, ...reqExtras(io) });
    } catch (e) {
      onDone({ item, skip: `fetch error: ${errMsg(e).slice(0, 160)}` });
      continue;
    }
    const final = new URL(res.finalUrl);
    if (final.origin !== u.origin) {
      const fr = await robotsFor(final);
      if (!fr.isAllowed(pathOf(final))) { onDone({ item, skip: `redirected to a robots-disallowed URL on ${final.host}` }); continue; }
    }
    if (res.status === 404 || res.status === 410) { onDone({ item, skip: `http ${res.status}: page gone` }); continue; }
    const ctype = res.headers.find(([k]) => k === "content-type")?.[1] ?? "";
    if (ctype && !/html|xml|text\/plain/i.test(ctype)) { onDone({ item, skip: `not HTML (${ctype})` }); continue; }

    const capturedAt = new Date().toISOString();
    const id = entryId(item.url, item.category);
    const html = scrubText(res.body);
    const raw: RawSnapshot = {
      id, url: item.url, finalUrl: scrubUrl(res.finalUrl), status: res.status, capturedAt,
      headers: scrubHeaders(res.headers), html,
    };
    const entry: CorpusEntry = {
      id, url: item.url, category: item.category, capturedAt, status: res.status, finalUrl: raw.finalUrl,
      contentHash: sha256(html), bytes: Buffer.byteLength(html),
    };
    if (args.render && renderState.enabled) {
      await gateFor(u.host).wait();
      try {
        const r = await io.render(item.url, { userAgent: io.userAgent, timeoutMs: 30_000, ...(io.proxy ? { proxy: io.proxy } : {}) });
        const rhtml = scrubText(r.html);
        raw.rendered = { finalUrl: scrubUrl(r.finalUrl), ...(r.status !== undefined ? { status: r.status } : {}), html: rhtml };
        entry.rendered = { ...(r.status !== undefined ? { status: r.status } : {}), contentHash: sha256(rhtml), bytes: Buffer.byteLength(rhtml) };
      } catch (e) {
        const msg = errMsg(e);
        io.log(`capture: render failed for ${item.url}: ${msg.slice(0, 160)}`);
        if (/Executable doesn't exist|browserType\.launch|Failed to launch/i.test(msg)) {
          renderState.enabled = false;
          io.log("capture: no usable browser; continuing with plain HTTP only");
        }
      }
    }
    onDone({ item, entry, raw });
  }
}

/** Where captured pages go: the primary manifest or a vantage. */
interface Store {
  /** Already captured with a snapshot on disk. */
  has(url: string): boolean;
  put(entry: CorpusEntry, raw: RawSnapshot): void;
  skip(item: ListItem, reason: string): void;
  rawDir(): string;
  save(): void;
}

async function runCapture(items: ListItem[], args: Args, store: Store, io: Io): Promise<{ captured: number; skipped: number; existing: number }> {
  const todo = items.filter((i) => args.force || !store.has(i.url));
  const existing = items.length - todo.length;
  const groups = new Map<string, ListItem[]>();
  for (const it of todo) {
    const h = new URL(it.url).host;
    groups.set(h, [...(groups.get(h) ?? []), it]);
  }
  fs.mkdirSync(store.rawDir(), { recursive: true });
  const robotsCache = new Map<string, Robots>();
  const gates = new Map<string, HostGate>();
  const renderState = { enabled: args.render };
  let captured = 0, skipped = 0, done = 0;
  const onDone = (o: Outcome): void => {
    done++;
    if (o.skip) {
      skipped++;
      store.skip(o.item, o.skip);
      io.log(`[${done}/${todo.length}] skip ${o.item.url}: ${o.skip}`);
      return;
    }
    if (o.entry && o.raw) {
      captured++;
      store.put(o.entry, o.raw);
      io.log(`[${done}/${todo.length}] ${o.entry.status} ${o.item.url} (${o.entry.bytes} B)`);
    }
  };
  const queue = [...groups.entries()];
  const workers = Array.from({ length: Math.min(HOST_CONCURRENCY, queue.length) }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      await captureHost(next[0], next[1], args, robotsCache, gates, renderState, onDone, io);
      store.save();
    }
  });
  await Promise.all(workers);
  store.save();
  return { captured, skipped, existing };
}

/** Primary capture into bench/corpus/manifest.json + raw/. */
export async function capture(items: ListItem[], args: Args, manifest: CorpusManifest, deps: CaptureDeps = {}): Promise<{ captured: number; skipped: number; existing: number }> {
  const env = deps.env ?? process.env;
  const byUrl = new Map(manifest.entries.map((e) => [e.url, e]));
  const store: Store = {
    has: (url) => byUrl.has(url) && Boolean(loadRaw(byUrl.get(url)!.id, env)),
    rawDir: () => rawDir(env),
    skip: (item, reason) => {
      manifest.skipped = manifest.skipped.filter((s) => s.url !== item.url);
      manifest.skipped.push({ url: item.url, category: item.category, reason, at: new Date().toISOString() });
    },
    put: (entry0, raw) => {
      manifest.skipped = manifest.skipped.filter((s) => s.url !== entry0.url);
      fs.writeFileSync(rawPath(entry0.id, env), JSON.stringify(raw) + "\n");
      const prev = byUrl.get(entry0.url);
      const entry: CorpusEntry = prev?.gold ? { ...entry0, gold: prev.gold } : entry0;
      manifest.entries = manifest.entries.filter((e) => e.url !== entry0.url);
      manifest.entries.push(entry);
      byUrl.set(entry0.url, entry);
    },
    save: () => saveManifest(manifest, env),
  };
  return runCapture(items, args, store, ioFor(args, deps));
}

/** Second-vantage capture into bench/corpus/vantages/<name>/raw/ + bench/corpus/vantages.json. */
export async function captureVantage(items: ListItem[], args: Args, deps: CaptureDeps = {}): Promise<{ captured: number; skipped: number; existing: number }> {
  if (args.vantage === PRIMARY_VANTAGE) throw new Error("captureVantage needs a non-primary --vantage");
  const env = deps.env ?? process.env;
  const io = ioFor(args, deps);
  const vm = loadVantages(env) ?? emptyVantages();
  const name = args.vantage;
  const prev = vm.vantages[name];
  const info: VantageInfo = {
    name,
    uaProfile: args.uaProfile,
    userAgent: io.userAgent,
    proxy: args.proxy ? describeProxy(args.proxy) : null,
    entries: prev?.entries ?? [],
    skipped: prev?.skipped ?? [],
  };
  vm.vantages[name] = info;
  const byUrl = new Map(info.entries.map((e) => [e.url, e]));
  const store: Store = {
    has: (url) => byUrl.has(url) && Boolean(loadVantageRaw(name, byUrl.get(url)!.id, env)),
    rawDir: () => vantageRawDir(name, env),
    skip: (item, reason) => {
      info.skipped = info.skipped.filter((s) => s.url !== item.url);
      info.skipped.push({ url: item.url, category: item.category, reason, at: new Date().toISOString() });
    },
    put: (entry, raw) => {
      info.skipped = info.skipped.filter((s) => s.url !== entry.url);
      fs.writeFileSync(vantageRawPath(name, entry.id, env), JSON.stringify(raw) + "\n");
      const old = byUrl.get(entry.url);
      const ve: VantageEntry = {
        id: entry.id, url: entry.url, category: entry.category, capturedAt: entry.capturedAt, status: entry.status,
        finalUrl: entry.finalUrl, contentHash: entry.contentHash, bytes: entry.bytes,
        ...(entry.rendered ? { rendered: entry.rendered } : {}),
        // a manual label only holds for the snapshot it was written against
        ...(old?.gold && old.contentHash === entry.contentHash ? { gold: old.gold } : {}),
      };
      info.entries = info.entries.filter((e) => e.url !== entry.url);
      info.entries.push(ve);
      byUrl.set(entry.url, ve);
    },
    save: () => saveVantages(vm, env),
  };
  return runCapture(items, args, store, io);
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const manifest = loadManifest() ?? emptyManifest();
  if (args.vantage === PRIMARY_VANTAGE && process.env.BENCH_CAPTURE_PROXY && !args.validate && !args.rescrub) {
    process.stderr.write("capture: BENCH_CAPTURE_PROXY is ignored for the primary capture (pass --vantage <name> to capture through it)\n");
  }
  if (args.validate) {
    const errs = validateManifest(manifest);
    const missing = manifest.entries.filter((e) => !fs.existsSync(rawPath(e.id))).length;
    const stale = manifest.entries.filter((e) => e.gold && e.gold.labelledHash !== e.contentHash).length;
    process.stdout.write(`manifest: ${manifest.entries.length} entries, ${manifest.skipped.length} skipped, ${missing} raw snapshots missing, ${stale} labels written against an older capture\n`);
    for (const e of errs) process.stdout.write(`  - ${e}\n`);
    return errs.length > 0 ? 1 : 0;
  }
  if (args.rescrub) {
    // Re-apply the (possibly improved) scrubber to stored snapshots. Scrubbing only removes
    // PII/secrets, never labelled facts, so a label written against the previous hash is
    // carried over to the new one.
    let changed = 0;
    for (const e of manifest.entries) {
      const raw = loadRaw(e.id);
      if (!raw) continue;
      const html = scrubText(raw.html);
      const rhtml = raw.rendered ? scrubText(raw.rendered.html) : undefined;
      if (html === raw.html && rhtml === raw.rendered?.html) continue;
      changed++;
      raw.html = html;
      if (raw.rendered && rhtml !== undefined) raw.rendered.html = rhtml;
      fs.writeFileSync(rawPath(e.id), JSON.stringify(raw) + "\n");
      const newHash = sha256(html);
      if (e.gold && e.gold.labelledHash === e.contentHash) e.gold.labelledHash = newHash;
      e.contentHash = newHash;
      e.bytes = Buffer.byteLength(html);
      if (e.rendered && rhtml !== undefined) e.rendered = { ...e.rendered, contentHash: sha256(rhtml), bytes: Buffer.byteLength(rhtml) };
    }
    saveManifest(manifest);
    process.stderr.write(`capture: re-scrubbed ${changed} snapshot(s)\n`);
    return 0;
  }
  if (!args.list && !args.fromManifest) throw new Error("--list or --from-manifest is required (or --validate / --rescrub)");
  const items = args.list ? parseList(fs.readFileSync(path.resolve(args.list), "utf8"), args.category) : itemsFromManifest(manifest);
  const ua = profileHeaders(args.uaProfile).userAgent;
  if (args.vantage === PRIMARY_VANTAGE) {
    process.stderr.write(`capture: ${items.length} URL(s), UA "${CAPTURE_UA}"\n`);
    const r = await capture(items, args, manifest);
    process.stderr.write(`capture: ${r.captured} captured, ${r.skipped} skipped, ${r.existing} already present -> ${path.relative(process.cwd(), manifestPath())}\n`);
    return 0;
  }
  process.stderr.write(`capture: vantage "${args.vantage}", ${items.length} URL(s), UA "${ua}"${args.proxy ? `, via proxy ${describeProxy(args.proxy)}` : ", direct"}\n`);
  const r = await captureVantage(items, args);
  process.stderr.write(`capture: ${r.captured} captured, ${r.skipped} skipped, ${r.existing} already present -> vantage ${args.vantage}\n`);
  return 0;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(`capture: ${errMsg(e)}\n`);
      process.exit(2);
    },
  );
}
