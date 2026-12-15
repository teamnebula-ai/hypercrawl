/**
 * Versioning of authored scripts (Phase 8 C3).
 *
 *  - saveScriptVersion: authoring writes through here. The same content again is not a
 *    new version; changed content becomes latest + 1, and every earlier version stays.
 *  - healScript: a run that succeeded on fallback locators, or on a page whose structure
 *    only drifted ("heal"), gives the next version: each fallback that matched becomes
 *    the step's primary locator and the checked pages' fingerprints are taken again from
 *    the HTML the run saw (RunOptions.onPageChecked). The next run then reuses it as is.
 *  - rollbackScript: an earlier version saved again as the newest one.
 *
 * The idempotency key leaves the version out (template.ts), so a new version can never
 * repeat an action an earlier version performed.
 */
import { structureFingerprint } from "@hypercrawl/core";
import { scriptHostMatch, type RunResult } from "./runtime.js";
import { ScriptSchema, type Locator, type Script } from "./schema.js";
import type { ScriptCatalog } from "./scripts/library.js";

/** JSON with object keys sorted, so content compares equal however it was stored (jsonb reorders keys). */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Same script apart from its version number. */
export function sameScriptContent(a: Script, b: Script): boolean {
  return canonical({ ...a, version: 0 }) === canonical({ ...b, version: 0 });
}

/** A catalog already holds this version of the script with different content (a racing save). */
export class ScriptVersionConflictError extends Error {
  constructor(readonly scriptId: string, readonly version: number) {
    super(`script ${scriptId} already has a different version ${version}`);
  }
}

const SAVE_ATTEMPTS = 8;

/**
 * Store `script` as a new version on its host's line (its id on `site.host`) and return
 * what was stored. Unchanged content returns the stored latest version and writes nothing.
 * A racing save that took the same version number first (another replica) makes this one
 * take the next number. Another host's line of the same id is never read or moved.
 */
export async function saveScriptVersion(catalog: ScriptCatalog, script: Script): Promise<Script> {
  for (let attempt = 0; ; attempt++) {
    const latest = await catalog.get(script.id, script.site.host);
    if (latest && sameScriptContent(latest, script)) return latest;
    const stored = ScriptSchema.parse({ ...script, version: latest ? latest.version + 1 : script.version });
    try {
      await catalog.put(stored);
      return stored;
    } catch (err) {
      if (!(err instanceof ScriptVersionConflictError) || attempt + 1 >= SAVE_ATTEMPTS) throw err;
    }
  }
}

/**
 * The healed next version of `script` from a run of it, or null when the run did not heal
 * (it failed, or matched every page and every primary locator). `pages` maps page id to
 * the HTML the run saw when it checked that page.
 */
export function healScript(script: Script, run: RunResult, pages: ReadonlyMap<string, string>): Script | null {
  if (run.status !== "succeeded" || run.scriptId !== script.id || run.version !== script.version) return null;
  const promoted = run.steps.filter((r) => (r.locatorIndex ?? 0) > 0);
  const drifted = run.structure.some((c) => c.decision === "heal");
  if (promoted.length === 0 && !drifted) return null;

  const next = structuredClone(script);
  /** Old primary CSS selector -> new primary CSS selector, for the pages' dependsOn lists. */
  const cssSwaps = new Map<string, string>();
  for (const record of promoted) {
    const step = next.steps.find((s) => s.id === record.stepId) as { target?: Locator[] } | undefined;
    const target = step?.target;
    const index = record.locatorIndex!;
    if (!target || index >= target.length) continue;
    const [matched] = target.splice(index, 1);
    const old = target[0];
    target.unshift(matched!);
    if (old?.by === "css" && matched!.by === "css") cssSwaps.set(old.selector, matched!.selector);
  }
  for (const page of next.pages) {
    const html = pages.get(page.id);
    if (html === undefined) continue;
    const dependsOn = [...new Set(page.dependsOn.map((sel) => cssSwaps.get(sel) ?? sel))];
    page.dependsOn = dependsOn;
    page.fingerprint = structureFingerprint(html, { selectors: dependsOn });
  }
  next.version = script.version + 1;
  return ScriptSchema.parse(next);
}

/** Save version `version` of `id` (on `host`'s line when given) again as the newest version of that line, and return it. */
export async function rollbackScript(catalog: ScriptCatalog, id: string, version: number, host?: string): Promise<Script> {
  const old = await catalog.getVersion?.(id, version, host);
  if (!old) throw new Error(`script ${id} has no version ${version}${host ? ` on ${host}` : ""} to roll back to`);
  return saveScriptVersion(catalog, old);
}

/** The script to run for a page, or why there is none. */
export type ScriptResolution =
  | { ok: true; script: Script }
  | { ok: false; reason: "not_authored" }
  /** Several host lines and the page is on none of them (or on two equally): pass a url. */
  | { ok: false; reason: "host_ambiguous"; hosts: string[] };

/**
 * The version of `id` to run for a page at `url` (about:blank, no page or any other url
 * included), with the runtime's own host rule (scriptHostMatch: the script's host or an
 * alias, subdomains included):
 *  - the line whose latest version matches the url's host most closely (the longest
 *    matching host or alias; the url's own host line first);
 *  - no line matches: the only line when there is exactly one (the run then starts on its
 *    own site, and the runtime refuses to act anywhere else), else host_ambiguous;
 *  - two lines match equally closely: host_ambiguous.
 * A host-less pick between several lines would run another site's script (and, with
 * confirm, submit there), so it never happens.
 */
export async function resolveScriptForUrl(catalog: ScriptCatalog, id: string, url: string | undefined): Promise<ScriptResolution> {
  let host: string | undefined;
  try {
    const u = new URL(url ?? "");
    if (u.protocol === "http:" || u.protocol === "https:") host = u.hostname.toLowerCase();
  } catch {
    host = undefined;
  }
  if (host !== undefined) {
    const exact = await catalog.get(id, host);
    if (exact) return { ok: true, script: exact };
  }
  if (!catalog.hosts) {
    // Cannot tell one line from several: run only a line that matches the page.
    const any = await catalog.get(id);
    if (!any) return { ok: false, reason: "not_authored" };
    return scriptHostMatch(any, url) > 0 ? { ok: true, script: any } : { ok: false, reason: "host_ambiguous", hosts: [any.site.host.toLowerCase()] };
  }
  const hosts = await catalog.hosts(id);
  const lines = (await Promise.all(hosts.map((h) => catalog.get(id, h)))).filter((s): s is Script => s !== undefined);
  if (lines.length === 0) return { ok: false, reason: "not_authored" };
  const scored = lines.map((script) => ({ script, score: scriptHostMatch(script, url) })).filter((l) => l.score > 0);
  const best = Math.max(0, ...scored.map((l) => l.score));
  const top = scored.filter((l) => l.score === best);
  if (top.length === 1) return { ok: true, script: top[0]!.script };
  if (top.length === 0 && lines.length === 1) return { ok: true, script: lines[0]! };
  return { ok: false, reason: "host_ambiguous", hosts: (top.length > 1 ? top.map((l) => l.script) : lines).map((s) => s.site.host.toLowerCase()).sort() };
}
