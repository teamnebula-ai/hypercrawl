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

/** Authored scripts by id (process memory). */
export interface ScriptCatalog {
  get(id: string): Promise<Script | undefined>;
  put(script: Script): Promise<void>;
  ids(): Promise<string[]>;
}

export class InMemoryScriptCatalog implements ScriptCatalog {
  private scripts = new Map<string, Script>();
  constructor(initial: Script[] = []) {
    for (const s of initial) this.scripts.set(s.id, s);
  }
  async get(id: string) {
    return this.scripts.get(id);
  }
  async put(script: Script) {
    this.scripts.set(script.id, ScriptSchema.parse(script));
  }
  async ids() {
    return [...this.scripts.keys()].sort();
  }
}
