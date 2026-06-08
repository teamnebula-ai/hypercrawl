/**
 * @hypercrawl/agent — driver.ts.
 *
 * PageDriver implementation over a live Playwright Page.
 *  - read_page builds a compact snapshot of interactive elements assigning stable
 *    refs (role + accessible name + ref id "eN").
 *  - click/type resolve by ref->locator (role/text/selector) first, x/y mouse
 *    fallback second.
 *  - screenshot returns a base64 PNG (no data: prefix) for an image block.
 *
 * The page is opened (with a realistic context + optional authed storageState) by
 * the core primitive `withDrivablePage`; this driver only drives it.
 */

import type { Locator, Page } from "playwright";
import {
  htmlToMarkdown,
  waitForChallengeResolved,
  solverFromEnv,
  solveCaptchaOnPage,
  type ChallengePage,
  type SolvablePage,
} from "@hypercrawl/core";
import type {
  ClickParams,
  DriverResult,
  ElementRef,
  KeyParams,
  NavigateParams,
  OpenTabParams,
  PageDriver,
  PageSnapshot,
  ScrollParams,
  SwitchTabParams,
  TypeParams,
} from "./types.js";

/** Internal record kept for each ref so we can resolve it back to a live locator. */
interface RefEntry {
  ref: ElementRef;
  /** Stable unique CSS selector for resolution. */
  selector: string;
}

/** CSS selector covering the interactive elements we surface to the model. */
const INTERACTIVE_SELECTOR = [
  "a[href]",
  "button",
  "input:not([type=hidden])",
  "select",
  "textarea",
  "[role=button]",
  "[role=link]",
  "[role=textbox]",
  "[role=combobox]",
  "[role=checkbox]",
  "[role=radio]",
  "[role=tab]",
  "[role=menuitem]",
  "[contenteditable=true]",
].join(",");

export function createPlaywrightDriver(initialPage: Page): PageDriver {
  // Tabs tracked in open order; `page` always points at the active tab. The
  // BrowserContext (derived from the initial page) is the seam for opening new
  // tabs, so the driver can drive many pages while exposing one active surface.
  const tabs: Page[] = [initialPage];
  let active = 0;
  let page: Page = initialPage;
  const context = initialPage.context();

  // Keep `tabs` in sync if a tab is closed out from under us (e.g. window.close()).
  function syncClosed(): void {
    for (let i = tabs.length - 1; i >= 0; i--) {
      if (tabs[i]!.isClosed()) {
        tabs.splice(i, 1);
        if (active >= i && active > 0) active -= 1;
      }
    }
    if (tabs.length === 0) return;
    page = tabs[Math.min(active, tabs.length - 1)]!;
  }

  // ref id -> resolution data, rebuilt on every readPage().
  let refs = new Map<string, RefEntry>();

  async function snapshotElements(): Promise<ElementRef[]> {
    // Collect interactive elements in DOM order with role/name/selector/center,
    // computed in-page so we get a single round trip.
    // The callback body runs inside the browser, not Node. This package's tsconfig
    // has no "dom" lib, so we annotate browser-only globals/params as `any` here to
    // keep tsc green without leaking DOM types into the Node build.
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const raw = await page.evaluate((sel: string) => {
      const doc: any = (globalThis as any).document;
      function roleOf(el: any): string {
        const explicit = el.getAttribute("role");
        if (explicit) return explicit;
        const tag = el.tagName.toLowerCase();
        if (tag === "a" && el.hasAttribute("href")) return "link";
        if (tag === "button") return "button";
        if (tag === "select") return "combobox";
        if (tag === "textarea") return "textbox";
        if (tag === "input") {
          const t = (el.getAttribute("type") || "text").toLowerCase();
          if (t === "checkbox") return "checkbox";
          if (t === "radio") return "radio";
          if (t === "button" || t === "submit" || t === "reset" || t === "image") return "button";
          return "textbox";
        }
        if (el.getAttribute("contenteditable") === "true") return "textbox";
        return tag;
      }
      function nameOf(el: any): string {
        const aria = el.getAttribute("aria-label");
        if (aria && aria.trim()) return aria.trim();
        const labelledby = el.getAttribute("aria-labelledby");
        if (labelledby) {
          const parts = labelledby
            .split(/\s+/)
            .map((id: string) => (el.ownerDocument.getElementById(id)?.textContent || "").trim())
            .filter(Boolean);
          if (parts.length) return parts.join(" ");
        }
        const id = el.getAttribute("id");
        if (id) {
          const escaped = String(id).replace(/["\\]/g, "\\$&");
          const lbl = el.ownerDocument.querySelector(`label[for="${escaped}"]`);
          if (lbl && (lbl.textContent || "").trim()) return (lbl.textContent || "").trim();
        }
        const placeholder = el.getAttribute("placeholder");
        if (placeholder && placeholder.trim()) return placeholder.trim();
        const value = el.value;
        const tag = el.tagName.toLowerCase();
        if (
          tag === "input" &&
          ["button", "submit", "reset"].includes((el.getAttribute("type") || "").toLowerCase()) &&
          value
        ) {
          return String(value).trim();
        }
        const text = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (text) return text;
        const title = el.getAttribute("title");
        if (title && title.trim()) return title.trim();
        return "";
      }
      const out: Array<{ role: string; name: string; selector: string; x: number; y: number }> = [];
      const nodes = Array.from(doc.querySelectorAll(sel)) as any[];
      let i = 0;
      for (const el of nodes) {
        // Mark each node with a stable data attribute so we can build a unique selector.
        const marker = `hc-ref-${i}`;
        el.setAttribute("data-hc-ref", marker);
        const rect = el.getBoundingClientRect();
        out.push({
          role: roleOf(el),
          name: nameOf(el),
          selector: `[data-hc-ref="${marker}"]`,
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2,
        });
        i++;
      }
      return out;
    }, INTERACTIVE_SELECTOR);
    /* eslint-enable @typescript-eslint/no-explicit-any */

    const next = new Map<string, RefEntry>();
    const elements: ElementRef[] = raw.map((r, idx) => {
      const ref = `e${idx + 1}`;
      const elementRef: ElementRef = {
        ref,
        role: r.role,
        name: r.name,
        selector: r.selector,
        x: r.x,
        y: r.y,
      };
      next.set(ref, { ref: elementRef, selector: r.selector });
      return elementRef;
    });
    refs = next;
    return elements;
  }

  /**
   * Resolve targeting params to a live Locator, preferring ref -> selector ->
   * role+text. Returns null when only coordinates were supplied (x/y fallback).
   */
  function resolveLocator(p: {
    ref?: string;
    selector?: string;
    role?: string;
    text?: string;
  }): Locator | null {
    if (p.ref) {
      const entry = refs.get(p.ref);
      if (entry) return page.locator(entry.selector).first();
    }
    if (p.selector) return page.locator(p.selector).first();
    if (p.role && p.text) {
      // role is an aria role string; getByRole with an accessible name.
      return page
        .getByRole(p.role as Parameters<Page["getByRole"]>[0], { name: p.text })
        .first();
    }
    if (p.text) return page.getByText(p.text).first();
    return null;
  }

  return {
    async navigate(params: NavigateParams): Promise<DriverResult> {
      await page.goto(params.url, { waitUntil: params.waitUntil ?? "domcontentloaded" });
      // Let an in-browser JS challenge (AWS WAF / Cloudflare) self-solve before the model reads the page.
      await waitForChallengeResolved(page as unknown as ChallengePage);
      return { text: `navigated to ${page.url()}` };
    },

    async click(params: ClickParams): Promise<DriverResult> {
      const loc = resolveLocator(params);
      if (loc) {
        await loc.click();
        return { text: "clicked" };
      }
      if (params.x !== undefined && params.y !== undefined) {
        await page.mouse.click(params.x, params.y);
        return { text: `clicked at (${params.x}, ${params.y})` };
      }
      throw new Error("click: no resolvable target (need ref/selector/role+text or x/y)");
    },

    async type(params: TypeParams): Promise<DriverResult> {
      const loc = resolveLocator(params);
      const clear = params.clear ?? true;
      if (loc) {
        if (clear) await loc.fill(params.text);
        else await loc.type(params.text);
        if (params.submit) await loc.press("Enter");
        return { text: "typed" };
      }
      if (params.x !== undefined && params.y !== undefined) {
        await page.mouse.click(params.x, params.y);
        if (clear) await page.keyboard.press("Control+A");
        await page.keyboard.type(params.text);
        if (params.submit) await page.keyboard.press("Enter");
        return { text: "typed" };
      }
      throw new Error("type: no resolvable target (need ref/selector/role+text or x/y)");
    },

    async scroll(params: ScrollParams): Promise<DriverResult> {
      const amount = params.amount ?? 600;
      const dy = params.direction === "up" ? -amount : amount;
      await page.mouse.wheel(0, dy);
      return { text: `scrolled ${params.direction} ${Math.abs(dy)}px` };
    },

    async key(params: KeyParams): Promise<DriverResult> {
      await page.keyboard.press(params.key);
      return { text: `pressed ${params.key}` };
    },

    async openTab(params: OpenTabParams): Promise<DriverResult> {
      const newPage = await context.newPage();
      tabs.push(newPage);
      active = tabs.length - 1;
      page = newPage;
      // New active tab → previous refs are stale.
      refs = new Map();
      if (params.url) {
        await newPage.goto(params.url, {
          waitUntil: params.waitUntil ?? "domcontentloaded",
        });
        await waitForChallengeResolved(newPage as unknown as ChallengePage);
      }
      return { text: `opened tab ${active} (${page.url()})` };
    },

    async switchTab(params: SwitchTabParams): Promise<DriverResult> {
      syncClosed();
      if (params.index < 0 || params.index >= tabs.length) {
        throw new Error(
          `switchTab: index ${params.index} out of range (have ${tabs.length} tab(s))`,
        );
      }
      active = params.index;
      page = tabs[active]!;
      // Switching tabs invalidates refs from the previous tab's snapshot.
      refs = new Map();
      await page.bringToFront();
      return { text: `switched to tab ${active} (${page.url()})` };
    },

    async readPage(): Promise<PageSnapshot> {
      const elements = await snapshotElements();
      const [url, title, html] = await Promise.all([
        Promise.resolve(page.url()),
        page.title(),
        page.content(),
      ]);
      return { url, title, markdown: htmlToMarkdown(html), elements };
    },

    async screenshot(): Promise<string> {
      const buf = await page.screenshot({ type: "png" });
      return buf.toString("base64");
    },

    async solveCaptcha(): Promise<DriverResult> {
      const solver = solverFromEnv();
      if (!solver) {
        return { text: "captcha solver not configured (set HYPERCRAWL_CAPTCHA_API_KEY)" };
      }
      const res = await solveCaptchaOnPage(page as unknown as SolvablePage, solver);
      if (!res.solved) {
        return { text: "no solvable captcha detected on this page" };
      }
      return {
        text: `solved ${res.type} captcha; token injected — click the page's submit/continue button to proceed`,
      };
    },

    currentUrl(): string {
      return page.url();
    },
  };
}
