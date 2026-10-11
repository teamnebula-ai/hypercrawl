/**
 * @hypercrawl/agent — driver.ts.
 *
 * PageDriver implementation over a backend-neutral `DriverPage` (see
 * `@hypercrawl/core/backend/driver-types`). `createDriver(driverPage)` holds the ENTIRE
 * loop logic — the parts that are identical on every backend:
 *  - read_page builds a compact snapshot of interactive elements assigning stable
 *    refs (role + accessible name + ref id "eN"), computed in-page via
 *    `driverPage.evaluate` (one round trip).
 *  - click/type resolve by ref->element (role/text/selector) first via
 *    `driverPage.resolve`, x/y mouse fallback second.
 *  - scroll/key/tabs/screenshot/navigate(+challenge wait)/captcha all go through the
 *    `DriverPage` surface — NO Playwright-specific call lives here anymore.
 *
 * The two backends are adapted to `DriverPage` by package-owned adapters
 * (`createPlaywrightDriverPage` / `createPuppeteerDriverPage`); the loop is unaware of
 * which one it's driving. `createPlaywrightDriver(page)` stays as a thin back-compat
 * wrapper (`createDriver(createPlaywrightDriverPage(page))`) so today's Playwright callers
 * (mcp-server / cli) and the existing driver test are byte-for-byte unchanged.
 *
 * The page is opened (with a realistic context + optional authed storageState) by the
 * core primitive `withDrivablePage` on the selected backend; this driver only drives it.
 */

import type { Page } from "playwright";
import type { Page as PuppeteerPage } from "puppeteer";
import {
  htmlToMarkdown,
  waitForChallengeResolved,
  solverFromEnv,
  solveCaptchaOnPage,
  type ChallengePage,
  type SolvablePage,
  type DriverPage,
} from "@hypercrawl/core";
import { createPlaywrightDriverPage } from "./driver-playwright.js";
import { createPuppeteerDriverPage } from "./driver-puppeteer.js";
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
  EvaluateParams,
} from "./types.js";
import type {
  SelectParams,
  DownloadParams,
  UploadParams,
  CloseTabParams,
  TabInfo,
} from "@hypercrawl/core";
import { resolveUploadPaths } from "./upload-root.js";
import { isSuccessfulPlainDocument } from "./navigation-document.js";

/** Internal record kept for each ref so we can resolve it back to a live element. */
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

/**
 * Adapt a `DriverPage` to the `ChallengePage` surface `waitForChallengeResolved` reads.
 * `DriverPage` exposes `content()` but intentionally NOT `waitForTimeout` (it's not part
 * of the frozen driving contract), so the poll-interval sleep is a plain timer here —
 * behaviorally identical to the old `page.waitForTimeout`, and backend-neutral.
 */
function challengePageFor(driverPage: DriverPage): ChallengePage {
  return {
    content: () => driverPage.content(),
    waitForTimeout: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  };
}

async function settleDocument(driverPage: DriverPage): Promise<void> {
  if (!isSuccessfulPlainDocument(driverPage.navigationResponse?.())) {
    await waitForChallengeResolved(challengePageFor(driverPage));
  }
}

/**
 * Adapt a `DriverPage` to the `SolvablePage` surface `solveCaptchaOnPage` reads
 * (`content`/`url`/string-`evaluate`). `DriverPage.evaluate` accepts a string expression,
 * so this is a direct pass-through with no behavior change.
 */
function solvablePageFor(driverPage: DriverPage): SolvablePage {
  return {
    content: () => driverPage.content(),
    url: () => driverPage.url(),
    evaluate: (expression: string) => driverPage.evaluate<unknown>(expression),
  };
}

/**
 * The backend-neutral driver: every browser action runs through the `DriverPage` surface,
 * so the SAME loop drives Playwright or Puppeteer. Tab tracking, the read_page ref
 * snapshot, resolve->x/y fallback, challenge wait, and captcha all live here.
 */
/**
 * A script the page can evaluate as an expression.
 *
 * `(a) => a.x`, `async (a) => …` and `function (a) { … }` are turned into a call
 * with the argument inlined. Anything else is already an expression and is passed
 * through untouched, so `document.title` and `(() => {…})()` keep working.
 *
 * The parameter list is matched as `[^()]*`, not `[^)]*`: an IIFE opens with two
 * parens, and the looser class read `(()` as an empty parameter list, wrapped the
 * IIFE in a second call, and invoked whatever it returned.
 *
 * `async` takes `\s*`, not `\s+`: `async(x) => x*2` is valid JS with no space before the
 * parens, and requiring one meant that spelling fell through to the expression path and
 * produced the exact silent false success this function exists to close. It does not
 * widen the match — `asyncResults` and `asyncthing.value` still have no arrow and are
 * still passed through untouched.
 *
 * Leading space is stripped with `trimStart()` rather than matched with `^\s*`, and
 * `\(\s*[^()]*\)` is written `\([^()]*\)`, because both spellings let two parts of the
 * pattern match the same run of spaces. CodeQL flags that as a polynomial regex on
 * uncontrolled data: `"(" + " ".repeat(n)` with no closing paren makes the engine
 * retry every split of that run. `[^()]` already covers whitespace, so the narrower
 * pattern accepts exactly the same scripts in linear time.
 */
const FUNCTION_FORM =
  /^(?:async\s*)?(?:function\b|\([^()]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/;

export function asExpression(script: string, arg?: unknown): string {
  if (!FUNCTION_FORM.test(script.trimStart())) return script;
  return `(${script})(${JSON.stringify(arg ?? null)})`;
}

export function createDriver(initialPage: DriverPage): PageDriver {
  // Tabs tracked in open order; `page` always points at the active tab. `newTab()` on the
  // DriverPage opens another page on the same browser/context (the backend's seam), so the
  // driver can drive many pages while exposing one active surface.
  const tabs: DriverPage[] = [initialPage];
  let active = 0;
  let page: DriverPage = initialPage;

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
    const raw = await page.evaluate<
      Array<{ role: string; name: string; selector: string; x: number; y: number; w: number; h: number }>
    >((sel: unknown) => {
      const doc: any = (globalThis as any).document;
      // Compute the base ARIA/role, then fold live interactive STATE into the same
      // string (e.g. "button [disabled]", "checkbox [checked]") so the model perceives
      // it without needing new snapshot fields. State stays on the role, never the name.
      function roleOf(el: any): string {
        let role: string;
        const explicit = el.getAttribute("role");
        if (explicit) {
          role = explicit;
        } else {
          const tag = el.tagName.toLowerCase();
          if (tag === "a" && el.hasAttribute("href")) role = "link";
          else if (tag === "button") role = "button";
          else if (tag === "select") role = "combobox";
          else if (tag === "textarea") role = "textbox";
          else if (tag === "input") {
            const t = (el.getAttribute("type") || "text").toLowerCase();
            if (t === "checkbox") role = "checkbox";
            else if (t === "radio") role = "radio";
            else if (t === "button" || t === "submit" || t === "reset" || t === "image")
              role = "button";
            else role = "textbox";
          } else if (el.getAttribute("contenteditable") === "true") role = "textbox";
          else role = tag;
        }
        // Stable suffix order: disabled, checked, expanded/collapsed, selected.
        const state: string[] = [];
        if (el.disabled === true || el.getAttribute("aria-disabled") === "true") {
          state.push("disabled");
        }
        const inputType = (el.getAttribute("type") || "").toLowerCase();
        const checkable =
          el.tagName.toLowerCase() === "input" &&
          (inputType === "checkbox" || inputType === "radio");
        if ((checkable && el.checked === true) || el.getAttribute("aria-checked") === "true") {
          state.push("checked");
        }
        const expanded = el.getAttribute("aria-expanded");
        if (expanded !== null) state.push(expanded === "true" ? "expanded" : "collapsed");
        if (el.getAttribute("aria-selected") === "true") state.push("selected");
        return state.length ? `${role} ${state.map((s) => `[${s}]`).join(" ")}` : role;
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
        // Last resorts when no better name exists: a wrapping <label> ancestor's text,
        // then aria-describedby text (supplementary description used as a fallback name).
        const wrapLabel = el.closest ? el.closest("label") : null;
        if (wrapLabel) {
          const wt = (wrapLabel.textContent || "").replace(/\s+/g, " ").trim();
          if (wt) return wt;
        }
        const describedby = el.getAttribute("aria-describedby");
        if (describedby) {
          const parts = describedby
            .split(/\s+/)
            .map((id: string) => (el.ownerDocument.getElementById(id)?.textContent || "").trim())
            .filter(Boolean);
          if (parts.length) return parts.join(" ");
        }
        return "";
      }
      const out: Array<{
        role: string;
        name: string;
        selector: string;
        x: number;
        y: number;
        w: number;
        h: number;
      }> = [];
      const nodes = Array.from(doc.querySelectorAll(sel as string)) as any[];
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
          // Keep width/height (finding F4) so set-of-marks can draw the box.
          w: rect.width,
          h: rect.height,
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
        w: r.w,
        h: r.h,
      };
      next.set(ref, { ref: elementRef, selector: r.selector });
      return elementRef;
    });
    refs = next;
    return elements;
  }

  /**
   * Build the selector-only refs map `DriverPage.resolve` consumes (it only needs the
   * stable selector per ref, not the full ElementRef the loop keeps for the snapshot).
   */
  function selectorRefs(): Map<string, { selector: string }> {
    const out = new Map<string, { selector: string }>();
    for (const [k, v] of refs) out.set(k, { selector: v.selector });
    return out;
  }

  return {
    async navigate(params: NavigateParams): Promise<DriverResult> {
      await page.goto(params.url, { waitUntil: params.waitUntil ?? "domcontentloaded" });
      // Let an in-browser JS challenge (AWS WAF / Cloudflare) self-solve before the model reads the page.
      await settleDocument(page);
      return { text: `navigated to ${page.url()}` };
    },

    async click(params: ClickParams): Promise<DriverResult> {
      const handle = await page.resolve(params, selectorRefs());
      if (handle) {
        await handle.click();
        return { text: "clicked" };
      }
      if (params.x !== undefined && params.y !== undefined) {
        await page.mouseClick(params.x, params.y);
        return { text: `clicked at (${params.x}, ${params.y})` };
      }
      throw new Error("click: no resolvable target (need ref/selector/role+text or x/y)");
    },

    async type(params: TypeParams): Promise<DriverResult> {
      const handle = await page.resolve(params, selectorRefs());
      const clear = params.clear ?? true;
      if (handle) {
        if (clear) await handle.fill(params.text);
        else await handle.type(params.text);
        if (params.submit) await handle.pressEnter();
        return { text: "typed" };
      }
      if (params.x !== undefined && params.y !== undefined) {
        await page.mouseClick(params.x, params.y);
        if (clear) await page.keyboardPress("Control+A");
        await page.keyboardType(params.text);
        if (params.submit) await page.keyboardPress("Enter");
        return { text: "typed" };
      }
      throw new Error("type: no resolvable target (need ref/selector/role+text or x/y)");
    },

    async scroll(params: ScrollParams): Promise<DriverResult> {
      const amount = params.amount ?? 600;
      const dy = params.direction === "up" ? -amount : amount;
      await page.mouseWheel(0, dy);
      return { text: `scrolled ${params.direction} ${Math.abs(dy)}px` };
    },

    async key(params: KeyParams): Promise<DriverResult> {
      await page.keyboardPress(params.key);
      return { text: `pressed ${params.key}` };
    },

    async openTab(params: OpenTabParams): Promise<DriverResult> {
      const newPage = await page.newTab();
      tabs.push(newPage);
      active = tabs.length - 1;
      page = newPage;
      // New active tab → previous refs are stale.
      refs = new Map();
      if (params.url) {
        await newPage.goto(params.url, {
          waitUntil: params.waitUntil ?? "domcontentloaded",
        });
        await settleDocument(newPage);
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

    async select({ selector, value }: SelectParams): Promise<DriverResult> {
      const SET_SELECT = `(arg) => {
        const el = document.querySelector(arg.selector);
        if (!el) return false;
        el.value = arg.value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }`;
      // asExpression, not (string, arg): a string is evaluated as an expression and
      // the arg is dropped, so the bare function never ran and every select failed.
      const ok = await page.evaluate<boolean>(asExpression(SET_SELECT, { selector, value }));
      return ok
        ? { ok: true, detail: `selected ${value} in ${selector}` }
        : { ok: false, error: `select: no element matched ${selector}` };
    },

    async evaluate({ script, arg }: EvaluateParams): Promise<DriverResult> {
      // The page has always been able to do this — `select` and `download` are
      // both built on page.evaluate. What was missing was a way for a caller to
      // ask for it, which left anything the fixed primitives cannot express
      // unreachable: reading a field the snapshot does not serialise, or
      // applying a formatting command to one block of a rich-text editor.
      //
      // A STRING script is evaluated as an expression, on Playwright and on
      // Puppeteer alike. So the obvious `(arg) => arg.x + 1` does not run: it
      // evaluates to the function itself, which is not serialisable, and the
      // caller gets `{ok: true}` carrying nothing — a silent false success
      // rather than an error.
      //
      // Wrapping a function-shaped script in a call, with the argument
      // serialised into it, makes `arg` behave the way the tool's schema says
      // it does. Failing loudly instead would also close the trap, but it
      // would leave `arg` as a parameter no caller could actually use.
      const value = await page.evaluate<unknown>(asExpression(script, arg));
      return { ok: true, text: JSON.stringify(value ?? null) };
    },

    async upload({ selector, paths }: UploadParams): Promise<DriverResult> {
      // The path guard runs before the element is touched, so a rejected path
      // never reaches the page and never tells the caller whether it exists.
      const allowed = resolveUploadPaths(paths);
      if (!allowed.ok) return { ok: false, error: `upload: ${allowed.error}` };

      const handle = await page.resolve({ selector }, refs);
      if (!handle) return { ok: false, error: `upload: no element matched ${selector}` };
      try {
        await handle.setInputFiles(allowed.paths);
      } catch (err) {
        // The usual cause is a selector pointing at the styled button rather than
        // the <input type="file"> behind it, and the backend's own message says so
        // more precisely than anything invented here.
        return { ok: false, error: `upload failed: ${(err as Error).message}` };
      }
      return {
        ok: true,
        detail: `attached ${allowed.paths.length} file(s) to ${selector}`,
      };
    },

    async download({ url, filename }: DownloadParams): Promise<DriverResult> {
      // In-page fetch so the session's cookies and origin apply. A server-side
      // fetch would lose the authenticated context the session exists to carry.
      const FETCH_BYTES = `async (arg) => {
        const res = await fetch(arg.url, { credentials: 'include' });
        if (!res.ok) return { ok: false, status: res.status };
        const buf = await res.arrayBuffer();
        return { ok: true, bytes: buf.byteLength };
      }`;
      // Same trap as select: passing (string, arg) returned the function itself,
      // which serialises to undefined, and `out.ok` threw a TypeError.
      const out = await page.evaluate<
        { ok: true; bytes: number } | { ok: false; status: number } | undefined
      >(asExpression(FETCH_BYTES, { url }));
      if (!out) return { ok: false, error: "download failed: the page returned no result" };
      if (!out.ok) return { ok: false, error: `download failed: HTTP ${out.status}` };
      const name = filename ?? url.split("/").pop() ?? "download";
      return { ok: true, detail: `downloaded ${name} (${out.bytes} bytes)` };
    },

    async listTabs(): Promise<TabInfo[]> {
      return tabs.map((p, index) => ({
        index,
        url: p.url(),
        active: index === active,
      }));
    },

    async closeTab({ index }: CloseTabParams): Promise<DriverResult> {
      if (index < 0 || index >= tabs.length) {
        return { ok: false, error: `closeTab: no tab at index ${index}` };
      }
      if (tabs.length === 1) {
        return {
          ok: false,
          error:
            "closeTab: refusing to close the last remaining tab — close the session instead",
        };
      }
      tabs.splice(index, 1);
      if (active >= tabs.length) active = tabs.length - 1;
      else if (index < active) active -= 1;
      // Re-point the active surface. Every other method drives `page`, so leaving
      // it on a spliced-out tab would silently act on a closed page.
      page = tabs[active]!;
      // The removed tab's snapshot refs no longer resolve.
      refs = new Map();
      return { ok: true, detail: `closed tab ${index}; ${tabs.length} remain` };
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
      const buf = await page.screenshotPng();
      return buf.toString("base64");
    },

    async solveCaptcha(): Promise<DriverResult> {
      const solver = solverFromEnv();
      if (!solver) {
        return { text: "captcha solver not configured (set HYPERCRAWL_CAPTCHA_API_KEY)" };
      }
      const res = await solveCaptchaOnPage(solvablePageFor(page), solver);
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

/**
 * Back-compat factory: build a driver from a live Playwright `Page`. Thin wrapper that
 * adapts the page to `DriverPage` and hands it to the shared `createDriver`. Keeps the
 * exact public signature today's callers (mcp-server / cli) and the driver test compile
 * against; behavior is unchanged because `createPlaywrightDriverPage` is a 1:1 mapping.
 */
export function createPlaywrightDriver(initialPage: Page): PageDriver {
  return createDriver(createPlaywrightDriverPage(initialPage));
}

/**
 * Build a driver from a live Puppeteer `Page` (the stealth-backend path). Symmetric with
 * `createPlaywrightDriver`: adapts the Puppeteer page to `DriverPage` and hands it to the
 * shared `createDriver`. Used when a job asks for `backend: "puppeteer"` on the agent — the
 * core `withDrivablePage` opens the page on the Puppeteer backend, and this wraps it.
 */
export function createPuppeteerDriver(initialPage: PuppeteerPage): PageDriver {
  return createDriver(createPuppeteerDriverPage(initialPage));
}
