/**
 * The narrow browser surface a script runs over. The production implementation
 * adapts the keyless PageDriver from @hypercrawl/browser (fromPageDriver, below);
 * unit tests use an in-memory fake.
 */
import { structureFingerprint, type StructureFingerprint } from "@hypercrawl/core";
import type { PageDriver } from "@hypercrawl/browser";
import type { Locator } from "./schema.js";

export interface ElementMatch {
  /** Opaque handle for the matched element, valid until the page changes. */
  handle: string;
  /** Normalised visible text of the element. */
  text: string;
}

export interface QueryOptions {
  containsText?: string;
  /** With containsText: the element, or one of its descendants, has exactly this text (normalised). */
  exactText?: boolean;
  evidence?: boolean;
}

export interface ScriptDriver {
  goto(url: string, opts: { timeoutMs: number }): Promise<void>;
  currentUrl(): Promise<string>;
  /** Serialised DOM of the current page (for the structure fingerprint). */
  html(): Promise<string>;
  /**
   * First element matching the locator (and containing `containsText`, if given), or null. No waiting.
   * `evidence: true` (verifier, duplicate check): only content the page itself shows counts. Form
   * controls and contenteditable regions, and any text inside them, are ignored, so a draft still
   * sitting in a composer can never prove that it was posted.
   */
  query(locator: Locator, opts?: QueryOptions): Promise<ElementMatch | null>;
  /** `commit`: this press commits something (an irreversible step); the act driver paces it at least careful. */
  click(handle: string, opts?: { commit?: boolean }): Promise<void>;
  fill(handle: string, text: string, opts: { clear: boolean; submit: boolean; commit?: boolean }): Promise<void>;
  select(handle: string, value: string): Promise<void>;
  upload(handle: string, files: string[]): Promise<void>;
  scroll(direction: "up" | "down", amount?: number): Promise<void>;
  attribute(handle: string, name: string): Promise<string | null>;
  sleep(ms: number): Promise<void>;
  /**
   * Tell the driver's human pacer about friction on the current host (an action that
   * failed to verify). Optional: drivers without a pacer leave it out.
   */
  noteFriction?(kind: "unverified"): void;
}

/** Fingerprint the page the driver is on, recording dependency regions for `selectors`. */
export async function authorPageFingerprint(driver: ScriptDriver, selectors: string[]): Promise<StructureFingerprint> {
  return structureFingerprint(await driver.html(), { selectors });
}

// ---------------------------------------------------------------------------
// Adapter over the keyless PageDriver (@hypercrawl/browser).

/**
 * In-page resolver. Finds the elements a locator describes (role+name, label,
 * text, css), prefers visible ones, filters by `containsText`, marks the first
 * with a unique data attribute and returns that attribute's selector as the
 * handle. Runs as one evaluate round trip; written as a string so this Node
 * package needs no DOM types.
 */
const RESOLVE = `(arg) => {
  const norm = (s) => String(s == null ? "" : s).replace(/\\s+/g, " ").trim();
  const match = (have, want, exact) => exact ? norm(have) === norm(want) : norm(have).toLowerCase().includes(norm(want).toLowerCase());
  const textOf = (el) => {
    const tag = el.tagName.toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") return norm(el.value);
    return norm(el.innerText != null ? el.innerText : el.textContent);
  };
  const EDITABLE = 'input,textarea,select,[contenteditable]:not([contenteditable="false"])';
  const editable = (el) => el.isContentEditable || el.closest(EDITABLE) !== null;
  const evidenceText = (el) => {
    let out = "";
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const p = n.parentElement;
      if (!p || editable(p) || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(p.tagName)) continue;
      out += n.nodeValue + " ";
    }
    return norm(out);
  };
  const txt = (el) => arg.evidence ? evidenceText(el) : textOf(el);
  const idText = (ids) => norm(String(ids).split(/\\s+/).map((id) => { const n = document.getElementById(id); return n ? n.textContent : ""; }).join(" "));
  const labelText = (el) => {
    const parts = [];
    if (el.getAttribute("aria-labelledby")) parts.push(idText(el.getAttribute("aria-labelledby")));
    if (el.getAttribute("aria-label")) parts.push(norm(el.getAttribute("aria-label")));
    if (el.labels) for (const l of el.labels) parts.push(norm(l.textContent));
    return parts.filter(Boolean);
  };
  const roleOf = (el) => {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit.split(/\\s+/)[0];
    const tag = el.tagName.toLowerCase();
    if (tag === "a") return el.hasAttribute("href") ? "link" : "";
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "textarea") return "textbox";
    if (tag === "select") return el.multiple ? "listbox" : "combobox";
    if (/^h[1-6]$/.test(tag)) return "heading";
    if (tag === "img") return "img";
    if (tag === "nav") return "navigation";
    if (tag === "main" || tag === "article" || tag === "dialog" || tag === "table") return tag;
    if (tag === "li") return "listitem";
    if (tag === "ul" || tag === "ol") return "list";
    if (tag === "input") {
      const t = (el.getAttribute("type") || "text").toLowerCase();
      if (t === "checkbox" || t === "radio") return t;
      if (t === "button" || t === "submit" || t === "reset" || t === "image") return "button";
      if (t === "range") return "slider";
      if (t === "search") return "searchbox";
      if (t === "hidden" || t === "file") return "";
      return "textbox";
    }
    if (el.isContentEditable && el.getAttribute("contenteditable") !== null) return "textbox";
    return "";
  };
  const nameOf = (el) => {
    const labels = labelText(el);
    if (labels.length) return labels[0];
    const tag = el.tagName.toLowerCase();
    if (tag === "img") return norm(el.getAttribute("alt"));
    if (tag === "input") {
      const t = (el.getAttribute("type") || "text").toLowerCase();
      if (t === "button" || t === "submit" || t === "reset") return norm(el.value);
      return norm(el.getAttribute("placeholder") || el.getAttribute("title"));
    }
    if (tag === "textarea") return norm(el.getAttribute("placeholder") || el.getAttribute("title"));
    return norm(el.textContent) || norm(el.getAttribute("title"));
  };
  const L = arg.locator;
  const all = () => Array.from(document.body ? document.body.querySelectorAll("*") : []).filter((el) => !/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(el.tagName));
  let cands = [];
  if (L.by === "css") cands = Array.from(document.querySelectorAll(L.selector));
  else if (L.by === "role") cands = all().filter((el) => roleOf(el) === L.role && match(nameOf(el), L.name, L.exact));
  else if (L.by === "label") cands = all().filter((el) => labelText(el).some((t) => match(t, L.label, L.exact)));
  else if (L.by === "text") {
    const hits = all().filter((el) => match(txt(el), L.text, L.exact));
    const set = new Set(hits);
    cands = hits.filter((el) => !Array.from(el.querySelectorAll("*")).some((c) => set.has(c)));
  }
  if (arg.evidence) cands = cands.filter((el) => !editable(el));
  if (arg.containsText != null) {
    const want = norm(arg.containsText);
    cands = arg.exactText
      ? cands.filter((el) => [el, ...Array.from(el.querySelectorAll("*"))].some((d) => !(arg.evidence && editable(d)) && txt(d) === want))
      : cands.filter((el) => txt(el).includes(want));
  }
  const visible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
  cands.sort((a, b) => Number(visible(b)) - Number(visible(a)));
  const el = cands[0];
  if (!el) return null;
  const w = window;
  w.__hcScriptSeq = (w.__hcScriptSeq || 0) + 1;
  const id = "s" + w.__hcScriptSeq;
  el.setAttribute("data-hc-script", id);
  return { handle: '[data-hc-script="' + id + '"]', text: txt(el).slice(0, 4000) };
}`;

/**
 * Serialised DOM without the marker attributes this adapter and the PageDriver
 * snapshot add: the F4 fingerprint keeps data-* attribute NAMES, so a marked
 * element would otherwise read as a structure change.
 */
const HTML = `(() => {
  const root = document.documentElement.cloneNode(true);
  for (const el of root.querySelectorAll("[data-hc-script],[data-hc-ref]")) { el.removeAttribute("data-hc-script"); el.removeAttribute("data-hc-ref"); }
  return root.outerHTML;
})()`;

const ATTRIBUTE = `(arg) => { const el = document.querySelector(arg.selector); return el ? el.getAttribute(arg.name) : null; }`;

/** A navigation tore down the page mid-query: treat as "not there yet". */
const TRANSIENT = /context was destroyed|navigat|Target closed|detached/i;

/** Minimal slice of @hypercrawl/browser's PageDriver the adapter uses. */
export type ScriptPageDriver = Pick<
  PageDriver,
  "navigate" | "click" | "type" | "select" | "upload" | "scroll" | "evaluate" | "currentUrl" | "pacing"
>;

async function evalJson<T>(driver: ScriptPageDriver, script: string, arg?: unknown): Promise<T> {
  const r = await driver.evaluate(arg === undefined ? { script } : { script, arg });
  if (r.ok === false) throw new Error(r.error ?? "evaluate failed");
  return JSON.parse(r.text ?? "null") as T;
}

/** Drive scripts through the keyless PageDriver (Playwright or Puppeteer backend). */
export function fromPageDriver(pd: ScriptPageDriver): ScriptDriver {
  return {
    async goto(url) {
      await pd.navigate({ url, waitUntil: "domcontentloaded" });
    },
    async currentUrl() {
      return pd.currentUrl();
    },
    async html() {
      return evalJson<string>(pd, HTML);
    },
    async query(locator, opts = {}) {
      try {
        return await evalJson<ElementMatch | null>(pd, RESOLVE, {
          locator, containsText: opts.containsText ?? null, evidence: opts.evidence === true, exactText: opts.exactText === true,
        });
      } catch (err) {
        if (TRANSIENT.test((err as Error).message)) return null;
        throw err;
      }
    },
    async click(handle, opts) {
      await pd.click(opts?.commit ? { selector: handle, commit: true } : { selector: handle });
    },
    async fill(handle, text, opts) {
      await pd.type({ selector: handle, text, clear: opts.clear, submit: opts.submit, ...(opts.commit ? { commit: true } : {}) });
    },
    async select(handle, value) {
      const r = await pd.select({ selector: handle, value });
      if (r.ok === false) throw new Error(r.error ?? "select failed");
    },
    async upload(handle, files) {
      const r = await pd.upload({ selector: handle, paths: files });
      if (r.ok === false) throw new Error(r.error ?? "upload failed");
    },
    async scroll(direction, amount) {
      await pd.scroll(amount === undefined ? { direction } : { direction, amount });
    },
    async attribute(handle, name) {
      return evalJson<string | null>(pd, ATTRIBUTE, { selector: handle, name });
    },
    async sleep(ms) {
      await new Promise<void>((r) => setTimeout(r, ms));
    },
    noteFriction(kind) {
      if (!pd.pacing) return;
      let host = "";
      try {
        host = new URL(pd.currentUrl()).hostname.toLowerCase();
      } catch {
        host = "";
      }
      if (host) pd.pacing.noteFriction(host, kind);
    },
  };
}
