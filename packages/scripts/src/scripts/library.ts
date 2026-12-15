/**
 * The P7.3 action script library and its authoring step.
 *
 * authorScript visits each page an entry declares and stores its F4 structure
 * fingerprint, which turns a library entry into a runnable Script. It only
 * navigates (no acting step runs), so it is safe on a live, signed-in session;
 * on a live site it must be done on the test account before any run.
 */
import { structureFingerprint, type StructureFingerprint } from "@hypercrawl/core";
import type { ScriptDriver } from "../driver.js";
import { ScriptSchema, type InputValues, type Script } from "../schema.js";
import { ScriptVersionConflictError, sameScriptContent } from "../catalog.js";
import { contactForm } from "./form.js";
import { linkedInPost } from "./linkedin.js";
import { appLoginCheck } from "./login.js";
import { redditComment, redditPost } from "./reddit.js";
import type { BuildOptions, LibraryEntry } from "./types.js";
import { xPost, xReply } from "./x.js";

export const SCRIPT_LIBRARY: readonly LibraryEntry[] = [linkedInPost, xPost, xReply, redditComment, redditPost, contactForm, appLoginCheck];

export function libraryEntry(id: string): LibraryEntry | undefined {
  return SCRIPT_LIBRARY.find((e) => e.id === id);
}

export interface AuthorOptions {
  /** Defaults to the entry's live base / host. */
  base?: string;
  host?: string;
  hostAliases?: string[];
  /** Inputs that locate the pages (e.g. statusUrl); only used to build page URLs. */
  inputs?: InputValues;
  timeoutMs?: number;
}

/** True when `url` is http(s) on `host` or one of `aliases` (subdomains included). */
export function onScriptSite(url: string, host: string, aliases: readonly string[] = []): boolean {
  let h: string;
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    h = u.hostname.toLowerCase();
  } catch {
    return false;
  }
  return [host, ...aliases].some((a) => {
    const want = a.toLowerCase();
    return h === want || h.endsWith(`.${want}`);
  });
}

/**
 * Visit each page of `entry` and fingerprint it; returns the validated Script.
 * Every page URL (some come from the inputs, e.g. statusUrl) must be on the
 * script's own site before the browser goes there, and must still be after it lands.
 */
export async function authorScript(entry: LibraryEntry, driver: ScriptDriver, opts: AuthorOptions = {}): Promise<Script> {
  const base = opts.base ?? entry.live?.base;
  const host = opts.host ?? entry.live?.host;
  if (!base || !host) throw new Error(`script ${entry.id} has no live site; pass base and host`);
  const aliases = opts.hostAliases ?? entry.live?.hostAliases ?? [];
  const fingerprints: Record<string, StructureFingerprint> = {};
  const urls = entry.pages.map((p) => [p, entry.pageUrl(p.id, base, opts.inputs ?? {})] as const);
  for (const [p, url] of urls) {
    if (!onScriptSite(url, host, aliases)) throw new Error(`authoring ${entry.id}: page "${p.id}" URL ${url} is outside ${host}`);
  }
  for (const [p, url] of urls) {
    await driver.goto(url, { timeoutMs: opts.timeoutMs ?? 15000 });
    const at = await driver.currentUrl();
    if (!onScriptSite(at, host, aliases)) throw new Error(`authoring ${entry.id}: page "${p.id}" landed on ${at}, outside ${host}`);
    if (!new RegExp(p.urlPattern).test(at)) throw new Error(`authoring ${entry.id}: page "${p.id}" landed on ${at}, which does not match /${p.urlPattern}/ (signed out?)`);
    fingerprints[p.id] = structureFingerprint(await driver.html(), { selectors: p.dependsOn });
  }
  return buildScript(entry, { base, host, hostAliases: aliases, fingerprints });
}

export function buildScript(entry: LibraryEntry, opts: BuildOptions): Script {
  return ScriptSchema.parse(entry.build(opts));
}

/**
 * Authored scripts by id, one version line per host (the script's `site.host`): authoring
 * the same id on a second site starts that site's own line and leaves the first site's
 * version in place. get() is the latest version, the one that runs. With `host`, every
 * lookup reads that host's line; without it, the highest version of the id on any host,
 * ties broken by host name (deterministic, but not a host choice: to run a script for a
 * page, use resolveScriptForUrl, which matches the page's host and refuses to guess). Catalogs that keep history
 * (InMemoryScriptCatalog, PostgresScriptCatalog) also answer versions() and getVersion(),
 * so a healed version can be rolled back (catalog.ts).
 */
export interface ScriptCatalog {
  get(id: string, host?: string): Promise<Script | undefined>;
  /**
   * Store `script` at its own version on its own host's line. A stored version is never
   * replaced: the same content again is a no-op, different content throws ScriptVersionConflictError.
   */
  put(script: Script): Promise<void>;
  ids(): Promise<string[]>;
  /** Stored versions of `id` (on `host`'s line when given), ascending. */
  versions?(id: string, host?: string): Promise<number[]>;
  getVersion?(id: string, version: number, host?: string): Promise<Script | undefined>;
  /**
   * The hosts `id` has a version line on, sorted. A catalog that can hold more than one
   * host line of an id must answer it: without it, resolveScriptForUrl cannot tell one
   * line from several and only runs a line that matches the page's host.
   */
  hosts?(id: string): Promise<string[]>;
}

/** Host names compare case-insensitively. */
export const scriptHostKey = (host: string): string => host.toLowerCase();

/** Authored scripts in process memory, every version of every host's line kept. A restart forgets them. */
export class InMemoryScriptCatalog implements ScriptCatalog {
  /** id -> host -> version -> script. */
  private scripts = new Map<string, Map<string, Map<number, Script>>>();
  constructor(initial: Script[] = []) {
    for (const s of initial) this.store(ScriptSchema.parse(s));
  }
  private store(script: Script) {
    let byHost = this.scripts.get(script.id);
    if (!byHost) this.scripts.set(script.id, (byHost = new Map()));
    const host = scriptHostKey(script.site.host);
    let byVersion = byHost.get(host);
    if (!byVersion) byHost.set(host, (byVersion = new Map()));
    byVersion.set(script.version, script);
  }
  /** The stored versions of `id` on `host`'s line, or on every line when host is undefined. */
  private lines(id: string, host?: string): Array<Map<number, Script>> {
    const byHost = this.scripts.get(id);
    if (!byHost) return [];
    if (host === undefined) return [...byHost.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, line]) => line);
    const line = byHost.get(scriptHostKey(host));
    return line ? [line] : [];
  }
  async get(id: string, host?: string) {
    let best: Script | undefined;
    for (const line of this.lines(id, host)) {
      for (const s of line.values()) if (!best || s.version > best.version) best = s;
    }
    return best;
  }
  async put(script: Script) {
    const s = ScriptSchema.parse(script);
    const existing = this.lines(s.id, s.site.host)[0]?.get(s.version);
    if (existing) {
      if (sameScriptContent(existing, s)) return;
      throw new ScriptVersionConflictError(s.id, s.version);
    }
    this.store(s);
  }
  async ids() {
    return [...this.scripts.keys()].sort();
  }
  async hosts(id: string) {
    return [...(this.scripts.get(id)?.keys() ?? [])].sort();
  }
  async versions(id: string, host?: string) {
    return [...new Set(this.lines(id, host).flatMap((line) => [...line.keys()]))].sort((a, b) => a - b);
  }
  async getVersion(id: string, version: number, host?: string) {
    for (const line of this.lines(id, host)) {
      const s = line.get(version);
      if (s) return s;
    }
    return undefined;
  }
}
