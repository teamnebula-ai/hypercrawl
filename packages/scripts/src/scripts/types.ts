/**
 * Library entries: one per action script (P7.3). An entry is a script WITHOUT
 * its page fingerprints. The fingerprints describe the site as one particular
 * deployment renders it, so they are authored on the live page (authorScript)
 * before the script can run; nothing here ships a guessed fingerprint.
 *
 * Selectors for the live sites are PUBLIC-KNOWLEDGE / UNVERIFIED until the
 * script is authored and run on a test account. Every acting step carries a
 * role or label fallback, so a renamed class or test id heals instead of failing.
 */
import type { StructureFingerprint } from "@hypercrawl/core";
import type { InputValues, Intent, Locator, ScriptInput } from "../schema.js";

export interface BuildOptions {
  /** Origin (plus any path prefix) the script navigates under, e.g. https://x.com. */
  base: string;
  /** Concrete hostname the script is confined to (subdomains allowed). */
  host: string;
  hostAliases?: string[];
  /** page id -> fingerprint authored on that page. */
  fingerprints: Record<string, StructureFingerprint>;
}

export interface EntryPage {
  id: string;
  /** Regex the page URL must match. */
  urlPattern: string;
  /** Primary CSS selectors of the steps on this page (their F4 dependency regions decide reuse / heal). */
  dependsOn: string[];
}

export interface LoginWall {
  /** The browser landed here: signed out. */
  urlPattern: string;
  /** Any of these on the page: signed out (a wall served in place). */
  markers: Locator[];
}

export interface LibraryEntry {
  id: string;
  intent: Intent;
  description: string;
  /** Live defaults. Absent for generic entries, which take base and host at build time. */
  live?: { host: string; base: string; hostAliases?: string[] };
  pages: EntryPage[];
  /** URL of a page, for authoring its fingerprint (from the base and the run's inputs). */
  pageUrl(pageId: string, base: string, inputs: InputValues): string;
  build(opts: BuildOptions): ScriptInput;
  /** login_check entries: how a signed-out session shows itself. */
  loginWall?: LoginWall;
}

export class MissingFingerprintError extends Error {
  constructor(readonly scriptId: string, readonly pageId: string) {
    super(`script ${scriptId}: page "${pageId}" has no authored fingerprint; author it on the live page first`);
  }
}

/** Assemble the ScriptInput pages from an entry's page list and the authored fingerprints. */
export function entryPages(id: string, pages: EntryPage[], fingerprints: Record<string, StructureFingerprint>): NonNullable<ScriptInput["pages"]> {
  return pages.map((p) => {
    const fingerprint = fingerprints[p.id];
    if (!fingerprint) throw new MissingFingerprintError(id, p.id);
    return { id: p.id, urlPattern: p.urlPattern, fingerprint, dependsOn: p.dependsOn };
  });
}

/** Strip a trailing slash so `${base}/path` never doubles it. */
export const trimBase = (base: string) => base.replace(/\/+$/, "");
