/**
 * Login check (action-surface.md 3.1). Read-only: open a signed-in page and look
 * for the account marker. Signed-out shows itself as a redirect to the sign-in
 * URL or a sign-in wall served in place; interpretLoginCheck turns a run into
 * logged_in / logged_out / needs_reauthoring / unknown. Nothing is submitted.
 */
import type { RunResult } from "../runtime.js";
import type { ScriptDriver } from "../driver.js";
import type { Locator } from "../schema.js";
import { entryPages, trimBase, type LibraryEntry, type LoginWall } from "./types.js";

export interface LoginCheckSpec {
  id: string;
  description: string;
  /** Path of a page only a signed-in session sees, e.g. /home. */
  homePath: string;
  /** The signed-in marker (account menu); the first CSS selector is its F4 dependency. */
  marker: Locator[];
  wall: LoginWall;
  live?: LibraryEntry["live"];
}

export function loginCheckEntry(spec: LoginCheckSpec): LibraryEntry {
  const pathRe = spec.homePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$";
  const dependsOn = spec.marker.filter((l): l is Extract<Locator, { by: "css" }> => l.by === "css").map((l) => l.selector).slice(0, 1);
  const entry: LibraryEntry = {
    id: spec.id,
    intent: "login_check",
    description: spec.description,
    ...(spec.live ? { live: spec.live } : {}),
    pages: [{ id: "home", urlPattern: pathRe, dependsOn }],
    pageUrl: (_id, base) => `${trimBase(base)}${spec.homePath}`,
    loginWall: spec.wall,
    build: ({ base, host, hostAliases, fingerprints }) => ({
      schemaVersion: 1,
      id: spec.id,
      version: 1,
      site: { host, hostAliases: hostAliases ?? [] },
      intent: "login_check",
      description: spec.description,
      inputs: {},
      pages: entryPages(spec.id, entry.pages, fingerprints),
      steps: [
        { id: "open", kind: "navigate", url: `${trimBase(base)}${spec.homePath}`, expectPage: "home", timeoutMs: 15000 },
        { id: "account", kind: "extract", target: spec.marker, as: "account" },
        { id: "url", kind: "capture_url", as: "homeUrl" },
      ],
      postconditions: [{ kind: "url_matches", pattern: pathRe }, { kind: "captured", key: "account" }],
      result: { url: "{{captured.homeUrl}}" },
    }),
  };
  return entry;
}

export type LoginState =
  | { state: "logged_in"; account: string; url: string }
  | { state: "logged_out"; url: string; reason: "login_url" | "login_wall" }
  | { state: "needs_reauthoring"; pageId: string }
  | { state: "unknown"; detail: string };

/**
 * Read a login-check run. The wall is checked before trusting a structure
 * verdict: a sign-in page served in place of the home page is "logged out", not
 * a redesign.
 */
export async function interpretLoginCheck(entry: LibraryEntry, result: RunResult, driver: ScriptDriver): Promise<LoginState> {
  if (result.status === "succeeded") return { state: "logged_in", account: result.captured.account ?? "", url: result.resultUrl };
  const wall = entry.loginWall;
  if (wall) {
    const url = await driver.currentUrl();
    if (new RegExp(wall.urlPattern).test(url)) return { state: "logged_out", url, reason: "login_url" };
    for (const m of wall.markers) if (await driver.query(m, { evidence: true })) return { state: "logged_out", url, reason: "login_wall" };
  }
  if (result.status === "needs_reauthoring") return { state: "needs_reauthoring", pageId: result.pageId };
  if (result.status === "failed") return { state: "unknown", detail: `${result.failure.kind}: ${result.failure.message}` };
  return { state: "unknown", detail: `run status ${result.status}` };
}

/** Generic login check for a web app with an account menu on /home. */
export const appLoginCheck: LibraryEntry = loginCheckEntry({
  id: "login.check",
  description: "Check that the session is signed in (account menu on /home); signed out = redirect to /login or a sign-in wall.",
  homePath: "/home",
  marker: [{ by: "css", selector: "#account-switcher" }, { by: "role", role: "button", name: "Account menu" }],
  wall: {
    urlPattern: "/(login|signin|i/flow/login)(\\?|/|$)",
    markers: [{ by: "role", role: "heading", name: "Sign in", exact: true }, { by: "role", role: "heading", name: "Log in", exact: true }],
  },
});
