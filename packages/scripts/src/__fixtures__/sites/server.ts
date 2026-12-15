/**
 * Loopback fixture sites for the action scripts. Every site here is hand-written
 * minimal HTML and JS that mirrors the SHAPE of a flow (a composer, a commit
 * button, a confirmation, a permalink); none of it is copied from a real site,
 * and nothing is served beyond 127.0.0.1.
 *
 * Each site has three page variants:
 *  - v1:    the page the script was authored on;
 *  - minor: a redesign that renames classes, ids and test ids but keeps the
 *           roles and accessible names (the script must heal);
 *  - major: a different page altogether (the script must stop with needs_reauthoring).
 *
 * `receipts` is each site's ground truth: one entry per irreversible request the
 * "server" accepted.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type SiteVariant = "v1" | "minor" | "major";

export interface Receipt {
  id: string;
  text: string;
  [k: string]: string;
}

export interface FixtureSite {
  name: string;
  variant: SiteVariant;
  receipts: Receipt[];
  handle(req: IncomingMessage, res: ServerResponse, url: URL, body: string): void | Promise<void>;
}

export interface RunningSite<S extends FixtureSite = FixtureSite> {
  site: S;
  base: string;
  close(): Promise<void>;
}

export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function send(res: ServerResponse, status: number, body: string, type = "text/html; charset=utf-8"): void {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
}

export function redirect(res: ServerResponse, location: string): void {
  res.writeHead(303, { location, "cache-control": "no-store" });
  res.end();
}

export function json(res: ServerResponse, status: number, value: unknown): void {
  send(res, status, JSON.stringify(value), "application/json");
}

export function page(title: string, body: string, script = ""): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title>` +
    `<style>.toast-host:empty{display:none}[hidden]{display:none}</style></head><body>${body}` +
    (script ? `<script>${script}</script>` : "") + `</body></html>`;
}

/** Serve one fixture site on an ephemeral loopback port. */
export async function startSite<S extends FixtureSite>(site: S): Promise<RunningSite<S>> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      Promise.resolve(site.handle(req, res, url, body)).catch((err) => send(res, 500, String(err)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    site,
    base,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const WORDS = ["home", "saved", "groups", "events", "pages", "trending", "people", "news", "jobs", "learning"];
/** Structurally distinct cards (identical siblings collapse in the fingerprint, so each differs). */
const card = (w: string, i: number) =>
  `<section class="card-${w}"><h3 class="card-${w}__title">${w}</h3>` +
  WORDS.slice(0, (i % 4) + 2).map((x) => `<div class="${w}-${x}"><a href="/${w}/${x}">${x}</a><span class="${w}-${x}__meta">.</span></div>`).join("") +
  `</section>`;
const SIDEBAR = WORDS.slice(0, 5).map(card).join("");
const RAIL = WORDS.slice(5).map(card).join("");

/** Filler chrome so pages have realistic size; the major variant uses a different skeleton. */
export function chrome(variant: SiteVariant, main: string, brand: string): string {
  if (variant === "major") {
    return `<div id="root"><div class="app-shell"><div class="side"><ul class="nav-list"><li><span class="ico"></span><span class="lbl"></span></li><li><span class="ico"></span><span class="lbl"></span></li><li><span class="ico"></span><span class="lbl"></span></li></ul></div>` +
      `<div class="stage"><div class="grid"><div class="tile"><img alt=""><div class="cap"><span></span><span></span></div></div><div class="tile"><table><tbody><tr><td></td><td></td></tr><tr><td></td><td></td></tr></tbody></table></div><div class="tile"><canvas></canvas><canvas></canvas></div></div>${main}</div></div></div>`;
  }
  return `<header class="topbar"><nav aria-label="Primary" class="topbar__nav"><a href="/">${esc(brand)}</a><a href="/explore">Explore</a><a href="/notifications">Notifications</a><a href="/messages">Messages</a><a href="/settings">Settings</a></nav></header>` +
    `<div class="layout"><aside class="sidebar" aria-label="Sidebar">${SIDEBAR}</aside>` +
    main +
    `<aside class="rail" aria-label="Suggestions">${RAIL}</aside></div>` +
    `<footer class="site-foot"><ul class="foot-links"><li><a href="/terms">Terms</a></li><li><a href="/privacy">Privacy</a></li><li><a href="/about">About</a></li></ul><p class="foot-copy">fixture</p></footer>`;
}
