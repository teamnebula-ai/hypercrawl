/**
 * Polite real-page capture for the blind benchmark corpus.
 *
 *   npm run bench:capture -- --list urls.txt [--category product] [--render] [--force]
 *   npm run bench:capture -- --validate
 *
 * List format: one URL per line, optionally followed by whitespace and a category
 * (`https://example.com/p/1 product`); `#` starts a comment. `--category` is the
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
import { plainFetch, renderPage, robotsPolicy } from "./adapters.js";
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
import { errMsg } from "./lib/util.js";

const MIN_DELAY_MS = 1000;
const MAX_CRAWL_DELAY_S = 30;
const TIMEOUT_MS = 20_000;
const HOST_CONCURRENCY = 8;

interface Args {
  list?: string;
  category?: Category;
  render: boolean;
  force: boolean;
  validate: boolean;
  rescrub: boolean;
  delayMs: number;
}

function parseArgs(argv: string[]): Args {
  const a: Args = { render: false, force: false, validate: false, rescrub: false, delayMs: MIN_DELAY_MS };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === "--list") a.list = argv[++i];
    else if (x === "--category") a.category = asCategory(argv[++i] ?? "");
    else if (x === "--render") a.render = true;
    else if (x === "--force") a.force = true;
    else if (x === "--validate") a.validate = true;
    else if (x === "--rescrub") a.rescrub = true;
    else if (x === "--delay-ms") a.delayMs = Math.max(MIN_DELAY_MS, Number(argv[++i]) || MIN_DELAY_MS);
    else if (x === "--help" || x === "-h") {
      process.stdout.write("usage: npm run bench:capture -- --list urls.txt [--category c] [--render] [--force] [--delay-ms n] | --validate | --rescrub\n");
      process.exit(0);
    } else throw new Error(`unknown argument: ${x}`);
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
    const line = raw.replace(/#.*$/, "").trim();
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

async function loadRobots(origin: string, gate: HostGate): Promise<Robots> {
  await gate.wait();
  try {
    const r = await plainFetch(`${origin}/robots.txt`, { userAgent: CAPTURE_UA, timeoutMs: TIMEOUT_MS, accept: "text/plain,*/*;q=0.5" });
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
): Promise<void> {
  const gateFor = (h: string): HostGate => {
    let g = gates.get(h);
    if (!g) { g = new HostGate(args.delayMs); gates.set(h, g); }
    return g;
  };
  const robotsFor = async (u: URL): Promise<Robots> => {
    let r = robotsCache.get(u.origin);
    if (!r) {
      r = await loadRobots(u.origin, gateFor(u.host));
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
      res = await plainFetch(item.url, { userAgent: CAPTURE_UA, timeoutMs: TIMEOUT_MS });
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
        const r = await renderPage(item.url, { userAgent: CAPTURE_UA, timeoutMs: 30_000 });
        const rhtml = scrubText(r.html);
        raw.rendered = { finalUrl: scrubUrl(r.finalUrl), ...(r.status !== undefined ? { status: r.status } : {}), html: rhtml };
        entry.rendered = { ...(r.status !== undefined ? { status: r.status } : {}), contentHash: sha256(rhtml), bytes: Buffer.byteLength(rhtml) };
      } catch (e) {
        const msg = errMsg(e);
        process.stderr.write(`capture: render failed for ${item.url}: ${msg.slice(0, 160)}\n`);
        if (/Executable doesn't exist|browserType\.launch|Failed to launch/i.test(msg)) {
          renderState.enabled = false;
          process.stderr.write("capture: no usable browser; continuing with plain HTTP only\n");
        }
      }
    }
    onDone({ item, entry, raw });
  }
}

export async function capture(items: ListItem[], args: Args, manifest: CorpusManifest): Promise<{ captured: number; skipped: number; existing: number }> {
  const byUrl = new Map(manifest.entries.map((e) => [e.url, e]));
  const todo = items.filter((i) => args.force || !byUrl.has(i.url) || !loadRaw(byUrl.get(i.url)!.id));
  const existing = items.length - todo.length;
  const groups = new Map<string, ListItem[]>();
  for (const it of todo) {
    const h = new URL(it.url).host;
    groups.set(h, [...(groups.get(h) ?? []), it]);
  }
  fs.mkdirSync(rawDir(), { recursive: true });
  const robotsCache = new Map<string, Robots>();
  const gates = new Map<string, HostGate>();
  const renderState = { enabled: args.render };
  let captured = 0, skipped = 0, done = 0;
  const onDone = (o: Outcome): void => {
    done++;
    manifest.skipped = manifest.skipped.filter((s) => s.url !== o.item.url);
    if (o.skip) {
      skipped++;
      manifest.skipped.push({ url: o.item.url, category: o.item.category, reason: o.skip, at: new Date().toISOString() });
      process.stderr.write(`[${done}/${todo.length}] skip ${o.item.url}: ${o.skip}\n`);
      return;
    }
    if (o.entry && o.raw) {
      captured++;
      fs.writeFileSync(rawPath(o.entry.id), JSON.stringify(o.raw) + "\n");
      const prev = byUrl.get(o.item.url);
      const entry: CorpusEntry = prev?.gold ? { ...o.entry, gold: prev.gold } : o.entry;
      manifest.entries = manifest.entries.filter((e) => e.url !== o.item.url);
      manifest.entries.push(entry);
      byUrl.set(o.item.url, entry);
      process.stderr.write(`[${done}/${todo.length}] ${o.entry.status} ${o.item.url} (${o.entry.bytes} B)\n`);
    }
  };
  const queue = [...groups.entries()];
  const workers = Array.from({ length: Math.min(HOST_CONCURRENCY, queue.length) }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      await captureHost(next[0], next[1], args, robotsCache, gates, renderState, onDone);
      saveManifest(manifest);
    }
  });
  await Promise.all(workers);
  saveManifest(manifest);
  return { captured, skipped, existing };
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const manifest = loadManifest() ?? emptyManifest();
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
  if (!args.list) throw new Error("--list is required (or --validate / --rescrub)");
  const items = parseList(fs.readFileSync(path.resolve(args.list), "utf8"), args.category);
  process.stderr.write(`capture: ${items.length} URL(s), UA "${CAPTURE_UA}"\n`);
  const r = await capture(items, args, manifest);
  process.stderr.write(`capture: ${r.captured} captured, ${r.skipped} skipped, ${r.existing} already present -> ${path.relative(process.cwd(), manifestPath())}\n`);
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
