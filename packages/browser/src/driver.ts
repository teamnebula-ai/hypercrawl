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
  assessBlock,
  waitForChallengeResolved,
  solverFromEnv,
  solveCaptchaOnPage,
  type ChallengePage,
  type SolvablePage,
  type DriverPage,
  type DriverHandle,
} from "@hypercrawl/core";
import { loadEnvConfig } from "@hypercrawl/shared";
import { pacerFromEnv, TargetNotActionableError, type HumanizeSetting, type Pacer, type PointCheck } from "./pacing.js";
import {
  decidePacing,
  hostOf,
  looksLikeCommitName,
  type FrictionKind,
  type PacingActionKind,
  type PacingChoice,
  type PacingMode,
  type EscalationMode,
} from "./pacing-auto.js";
import { PacingRefusedError, type PacedActionKind } from "./pacing-limits.js";
import { createPlaywrightDriverPage } from "./driver-playwright.js";
import { TARGET_STATE } from "./human-dom.js";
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
  ReadPageOptions,
  ScrollParams,
  SwitchTabParams,
  TypeParams,
  EvaluateParams,
  DriverPacing,
  PacingRecord,
  RefTargets,
  TargetState,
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

/**
 * A blocked page that is a challenge or denial, not just a thin one. A page with little
 * text (a stub, an app shell still loading) also counts as blocked for crawling, but it
 * says nothing about the site scoring this session, so it is not friction.
 */
function looksLikeChallenge(html: string, status?: number): boolean {
  const { blocked, reasons } = assessBlock(html, status);
  return blocked && reasons.some((r) => !r.startsWith("shell:"));
}

/**
 * Wait out a self-solving challenge after a navigation. With `detect`, also report the
 * friction the navigation met: a 429 (rate_limit), or a first document that looked
 * blocked (challenge), whether or not it later solved itself. Detection reads nothing the
 * wait does not already read.
 */
async function settleDocument(driverPage: DriverPage, detect = false): Promise<FrictionKind | undefined> {
  const response = driverPage.navigationResponse?.();
  let friction: FrictionKind | undefined = detect && response?.status === 429 ? "rate_limit" : undefined;
  if (!isSuccessfulPlainDocument(response)) {
    const base = challengePageFor(driverPage);
    let first: string | undefined;
    const idle = driverPage.waitForNetworkIdle?.bind(driverPage);
    await waitForChallengeResolved({
      content: async () => {
        const html = await base.content();
        if (first === undefined) first = html;
        return html;
      },
      waitForTimeout: base.waitForTimeout,
    }, idle ? { networkIdle: idle } : {});
    if (detect && !friction && first !== undefined && looksLikeChallenge(first, response?.status)) friction = "challenge";
  }
  return friction;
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

/**
 * A `DriverPage` that can also capture an aria snapshot with element refs. The
 * Playwright adapter implements it (`page.ariaSnapshot({ mode: "ai" })`, whose
 * `[ref=eN]` refs resolve through Playwright's `aria-ref=` selector engine). Backends
 * without it (Puppeteer) keep the DOM snapshot when aria is asked for.
 */
export interface AriaCapablePage extends DriverPage {
  ariaSnapshot?(): Promise<string>;
  /** Optional raw button/key primitives the human pacer uses when present. */
  mouseDown?(): Promise<void>;
  mouseUp?(): Promise<void>;
  keyDown?(key: string): Promise<void>;
  keyUp?(key: string): Promise<void>;
  /** Insert text as text (no key events); the pacer uses it for newline and tab. */
  insertText?(text: string): Promise<void>;
}

/**
 * A resolved element the human pacer can aim at: its viewport box (null when hidden
 * or detached), a scroll-into-view, and focus. All optional, so mock handles and older
 * adapters still work; without a box the driver clicks through the handle as before.
 */
export interface HumanHandle extends DriverHandle {
  boundingBox?(): Promise<{ x: number; y: number; width: number; height: number } | null>;
  scrollIntoView?(): Promise<void>;
  focus?(): Promise<void>;
  /**
   * Would a press at (fx, fy), as fractions of the element's box, reach this element?
   * null when it would; otherwise why not ("disabled", "covered by div#overlay").
   * The paced click uses it so a covered or disabled target fails loudly instead of
   * pressing whatever sits on top.
   */
  actionable?(fx: number, fy: number): Promise<string | null>;
  /**
   * Put the caret at the end of the element's value (append). false when the element
   * cannot place it itself (the driver then presses End).
   */
  caretToEnd?(): Promise<boolean>;
  /** Ref steps: hidden/disabled reason and form context (see TARGET_STATE); `scroll` centres it first. */
  state?(scroll: boolean): Promise<TargetState>;
  /** Ref steps: would a press at the element's centre reach it? null, else why not. */
  hitTest?(): Promise<string | null>;
  /** Ref steps: choose a <select> option by value or label. */
  selectOption?(value: string): Promise<void>;
}

/** Options for `createDriver`. No pacer = today's behaviour, byte for byte. */
export interface CreateDriverOptions {
  pacer?: Pacer;
  /**
   * HYPERCRAWL_HUMANIZE=auto: choose off / light / full per action (see pacing-auto.ts).
   * Without it a pacer paces every action with its own profile (fixed light or full).
   * Needs `pacer`.
   */
  auto?: AutoPacingOptions;
}

export interface AutoPacingOptions {
  /** The page is bound to an account (an account key or a saved session). */
  accountBound: boolean;
  /** HYPERCRAWL_HUMANIZE_FULL_HOSTS. */
  fullHosts: readonly string[];
  /** HYPERCRAWL_HUMANIZE_SAFE_HOSTS. */
  safeHosts: readonly string[];
  /** HYPERCRAWL_HUMANIZE_ESCALATION; default sticky. */
  escalation?: EscalationMode;
}

/** Options for `createActDriver` (act/session paths). */
export interface ActDriverOptions {
  account?: string;
  session?: string;
  env?: Record<string, string | undefined>;
  sleep?: (ms: number) => Promise<void>;
  /**
   * An injected pacer. It paces every action with its own profile, unless `profile` is
   * "auto", which chooses per action with it.
   */
  pacer?: Pacer;
  /** Humanize setting for this driver, overriding HYPERCRAWL_HUMANIZE ("off" = unpaced). */
  profile?: HumanizeSetting;
  /**
   * The page is bound to an account without an account key (a saved session). Under auto
   * an account-bound page is paced at least careful. Passing `account` implies it; only
   * `account` turns on daily caps and quiet hours.
   */
  accountBound?: boolean;
}

interface AriaNode {
  role: string;
  name?: string;
  attrs: string[];
  ref?: string;
  value?: string;
  /** `/url`, `/placeholder` ... property lines. */
  prop?: string;
  raw: string;
  children: AriaNode[];
}

/** Roles a model can act on; only these keep their `[ref=...]` in the compact tree. */
const ACTIONABLE_ROLES = new Set([
  "link", "button", "textbox", "searchbox", "checkbox", "radio", "combobox", "listbox",
  "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "switch", "slider", "spinbutton", "treeitem",
]);
/** Unnamed wrappers that only group: dropped, their children hoisted. */
const WRAPPER_ROLES = new Set(["generic", "list", "listitem", "group", "none", "presentation", "rowgroup", "table", "tablist", "menu", "menubar", "toolbar", "radiogroup", "directory", "form"]);
/** Unnamed page landmarks: orientation the tree order already gives; hoisted. */
const LANDMARK_ROLES = new Set(["banner", "main", "contentinfo", "search", "complementary", "region", "article", "section"]);
const NODE_LINE = /^([A-Za-z]+)(?: "((?:[^"\\]|\\.)*)")?((?: \[[^\]]*\])*)(?:: ?(.*))?$/;

function parseAriaLine(content: string): Omit<AriaNode, "children"> {
  let c = content;
  // YAML single-quoted scalars ('option "Price: low to high"').
  if (c.length > 1 && c.startsWith("'") && c.endsWith("'")) c = c.slice(1, -1).replace(/''/g, "'");
  if (c.startsWith("/")) {
    const i = c.indexOf(":");
    return { role: "", attrs: [], prop: i > 0 ? c.slice(1, i) : c.slice(1), value: i > 0 ? c.slice(i + 1).trim() : "", raw: content };
  }
  const m = NODE_LINE.exec(c);
  if (!m) return { role: "", attrs: [], raw: content };
  const attrs = (m[3] ?? "").match(/\[[^\]]*\]/g) ?? [];
  const ref = attrs.find((a) => a.startsWith("[ref="))?.slice(5, -1);
  let value = m[4]?.trim();
  if (value && value.length > 1 && value.startsWith('"') && value.endsWith('"')) {
    try { value = JSON.parse(value) as string; } catch { /* keep as written */ }
  }
  return {
    role: m[1]!,
    ...(m[2] !== undefined ? { name: m[2].replace(/\\(.)/g, "$1") } : {}),
    attrs: attrs.filter((a) => !a.startsWith("[ref=") && a !== "[cursor=pointer]"),
    ...(ref ? { ref } : {}),
    ...(value ? { value } : {}),
    raw: content,
  };
}

function parseAria(raw: string): AriaNode[] {
  const root: AriaNode = { role: "root", attrs: [], raw: "", children: [] };
  const stack: Array<{ indent: number; node: AriaNode }> = [{ indent: -1, node: root }];
  for (const line of raw.split("\n")) {
    const m = /^(\s*)- (.*)$/.exec(line);
    if (!m) continue;
    const indent = m[1]!.length;
    const node: AriaNode = { ...parseAriaLine(m[2]!), children: [] };
    while (stack.length > 1 && stack[stack.length - 1]!.indent >= indent) stack.pop();
    stack[stack.length - 1]!.node.children.push(node);
    stack.push({ indent, node });
  }
  return root.children;
}

const textOf = (n: AriaNode): string =>
  [n.name ?? "", n.value ?? "", ...n.children.filter((c) => !c.prop).map(textOf)].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
const hasActionable = (n: AriaNode): boolean => ACTIONABLE_ROLES.has(n.role) || n.children.some(hasActionable);
const same = (a: string | undefined, b: string | undefined): boolean =>
  a !== undefined && b !== undefined && a.trim().toLowerCase() === b.trim().toLowerCase();
const q = (s: string): string => JSON.stringify(s);
/** "Trail jacket 1 Trail Jacket 1" (image alt + heading in one link) -> "Trail jacket 1". */
function dedupeName(name: string): string {
  const words = name.split(" ");
  if (words.length % 2 === 0) {
    const half = words.length / 2;
    if (same(words.slice(0, half).join(" "), words.slice(half).join(" "))) return words.slice(0, half).join(" ");
  }
  return name;
}

function renderAria(nodes: AriaNode[], depth: number, parent: AriaNode | null, out: string[]): void {
  const pad = "  ".repeat(depth);
  const siblingNames = nodes.map((n) => n.name).filter((x): x is string => Boolean(x));
  for (const n of nodes) {
    if (n.prop !== undefined) continue; // /url, /placeholder: refs make them redundant
    if (!n.role) { out.push(`${pad}${n.raw}`); continue; }
    if (n.role === "text" || ((n.role === "generic" || n.role === "paragraph") && n.value && !n.children.length && !n.name)) {
      const t = n.value ?? n.name ?? "";
      // A label echoed next to the control it names, or a legend echoing its group.
      if (!t || siblingNames.some((x) => same(x, t)) || same(parent?.name, t)) continue;
      out.push(`${pad}${t}`);
      continue;
    }
    if (n.role === "row") {
      // One line per row, cells in column order; an actionable cell is written inline.
      const cells = n.children.filter((c) => !c.prop).map((c) => {
        if (!hasActionable(c)) return textOf(c);
        const inner: string[] = [];
        renderAria([c], 0, n, inner);
        return inner.map((l) => l.trim()).filter((l) => !/^(cell|gridcell|columnheader)\b/.test(l)).join(", ");
      });
      out.push(`${pad}row: ${cells.filter(Boolean).join(" | ")}`);
      continue;
    }
    if (!n.name && LANDMARK_ROLES.has(n.role)) {
      if (n.value) out.push(`${pad}${n.value}`);
      renderAria(n.children, depth, parent, out);
      continue;
    }
    if (!n.name && WRAPPER_ROLES.has(n.role) && !n.attrs.some((a) => /checked|selected|expanded|pressed|current/.test(a))) {
      if (n.value && !siblingNames.some((x) => same(x, n.value)) && !same(parent?.name, n.value)) out.push(`${pad}${n.value}`);
      renderAria(n.children, depth, parent, out);
      continue;
    }
    if (n.role === "img" && !n.children.length) {
      if (n.name) out.push(`${pad}img ${q(n.name)}`);
      continue;
    }
    const actionable = ACTIONABLE_ROLES.has(n.role);
    const attrs = n.attrs.filter((a) => a !== "[active]").join(" ");
    const value = n.value && !(n.name && n.name.includes(n.value)) ? `: ${n.value}` : "";
    out.push(`${pad}${n.role}${n.name ? ` ${q(dedupeName(n.name))}` : ""}${attrs ? ` ${attrs}` : ""}${actionable && n.ref ? ` [${n.ref}]` : ""}${value}`);
    // A named control's own descendants (its label text, icons, nested heading) repeat
    // its name; keep only descendants that are themselves actionable or add text.
    const kids = actionable && n.name
      ? n.children.filter((c) => hasActionable(c) || (c.role === "option") || !n.name!.includes(textOf(c)))
      : n.children;
    renderAria(kids, depth + 1, n, out);
  }
}

/**
 * Compact an AI-mode aria snapshot for the model, keeping every ref a model can act
 * on. Output is one node per line, indented by depth: `role "name" [states] [eN]`
 * (refs only on actionable roles), bare text for text nodes, and
 * `row: a | b | c` for table rows (actionable cells inline). Unnamed wrappers
 * (generic, list, listitem, rowgroup...) and unnamed landmarks are dropped and their
 * children hoisted; `/url` and `/placeholder` lines, labels echoed beside their
 * control, and children that repeat a control's name are dropped.
 */
export function compactAriaSnapshot(raw: string): string {
  const out: string[] = [];
  renderAria(parseAria(raw), 0, null, out);
  return out.join("\n");
}

/** `role "name" [state]... [eN]` anywhere in a line (rows carry several). */
const ARIA_REF_ITEM = /([a-z][\w-]*)(?: "((?:[^"\\]|\\.)*)")?((?: \[[^\]]*\])*?) \[(?:ref=)?((?:f\d+)?e\d+)\]/gi;

/** Elements (role, name, ref) listed in a compact aria snapshot, in tree order. */
export function ariaElements(aria: string): ElementRef[] {
  const out: ElementRef[] = [];
  const seen = new Set<string>();
  for (const m of aria.matchAll(ARIA_REF_ITEM)) {
    const ref = m[4]!;
    if (seen.has(ref)) continue;
    seen.add(ref);
    out.push({ ref, role: m[1]!, name: (m[2] ?? "").replace(/\\(.)/g, "$1"), selector: `aria-ref=${ref}` });
  }
  return out;
}

export function createDriver(initialPage: AriaCapablePage, opts: CreateDriverOptions = {}): PageDriver {
  const pacer = opts.pacer;
  // Tabs tracked in open order; `page` always points at the active tab. `newTab()` on the
  // DriverPage opens another page on the same browser/context (the backend's seam), so the
  // driver can drive many pages while exposing one active surface.
  const tabs: AriaCapablePage[] = [initialPage];
  let active = 0;
  let page: AriaCapablePage = initialPage;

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
  // True after an aria snapshot of the active tab (refs resolve via aria-ref=).
  let ariaMode = false;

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
  function selectorRefs(wanted?: string): Map<string, { selector: string }> {
    const out = new Map<string, { selector: string }>();
    for (const [k, v] of refs) out.set(k, { selector: v.selector });
    // Aria refs stay valid across snapshots of a page, so a ref from an earlier
    // aria snapshot still resolves through the aria-ref engine.
    if (ariaMode && wanted && !out.has(wanted) && /^(f\d+)?e\d+$/.test(wanted)) {
      out.set(wanted, { selector: `aria-ref=${wanted}` });
    }
    return out;
  }

  // ---- Human pacing (only when a pacer was injected; otherwise unused). ----

  const auto = pacer ? opts.auto : undefined;
  /** Incidents on a host; a pacer without a counter falls back to its distinct friction kinds. */
  const incidentsOf = (p: Pacer, host: string): number => p.incidents?.(host) ?? p.friction(host).length;
  let lastDecision: PacingRecord | undefined;
  let decided = 0;
  const counts: Record<PacingMode, number> = { off: 0, light: 0, full: 0 };
  const currentHost = (): string => {
    try {
      return hostOf(page.url());
    } catch {
      return "";
    }
  };

  /**
   * The pacer for one action, or undefined for the unpaced path. Under auto the mode is
   * decided per action (fast = exactly the unpaced code path); otherwise the pacer paces
   * every action with its own profile. Only the page URL is read to decide.
   */
  function choose(action: PacingActionKind, commit: boolean): Pacer | undefined {
    if (!pacer) return undefined;
    const host = currentHost();
    let choice: PacingChoice;
    if (auto) {
      choice = decidePacing({
        host,
        accountBound: auto.accountBound,
        action,
        commit,
        friction: pacer.friction(host),
        fullHosts: auto.fullHosts,
        safeHosts: auto.safeHosts,
        ...(auto.escalation === "stepwise" ? { escalation: "stepwise" as const, incidents: incidentsOf(pacer, host) } : {}),
      });
    } else {
      let url = "";
      try {
        url = page.url();
      } catch {
        url = "";
      }
      const mode = pacer.profileFor(url);
      choice = {
        mode,
        reason: mode === pacer.profile ? `HYPERCRAWL_HUMANIZE=${pacer.profile}` : "host matches HYPERCRAWL_HUMANIZE_FULL_HOSTS",
      };
    }
    lastDecision = { ...choice, action, host, commit };
    decided += 1;
    counts[choice.mode] += 1;
    if (choice.mode === "off") return undefined;
    return auto ? pacer.withProfile(choice.mode) : pacer;
  }

  const pacingView: DriverPacing | undefined = pacer
    ? {
        get setting() {
          return auto ? "auto" : pacer.profile;
        },
        get last() {
          return lastDecision ? { ...lastDecision } : undefined;
        },
        get actions() {
          return decided;
        },
        get counts() {
          return { ...counts };
        },
        noteFriction: (host, kind) => pacer.noteFriction(host, kind),
        friction: (host) => pacer.friction(host),
        incidents: (host) => incidentsOf(pacer, host),
      }
    : undefined;

  /** Gate + dwell + think; a refusal is friction on the host and throws PacingRefusedError. */
  async function gate(kind: PacedActionKind, p: Pacer): Promise<void> {
    const decision = await p.beforeAction(kind, page);
    if (!decision.ok) {
      p.noteFriction(currentHost(), "pacing_refused");
      throw new PacingRefusedError(decision.refusal);
    }
  }

  /** Caps and quiet hours only (no dwell or think): navigation, scripts, downloads. */
  function permit(kind: PacedActionKind): void {
    if (!pacer) return;
    const decision = pacer.permit(kind);
    if (!decision.ok) {
      pacer.noteFriction(currentHost(), "pacing_refused");
      throw new PacingRefusedError(decision.refusal);
    }
  }

  /** After a navigation: wait out a challenge, and record friction the pacer should know about. */
  async function settleAndNote(target: AriaCapablePage): Promise<void> {
    const friction = await settleDocument(target, pacer !== undefined);
    if (friction && pacer) {
      let url = "";
      try {
        url = target.url();
      } catch {
        url = "";
      }
      pacer.noteFriction(hostOf(url), friction);
    }
  }

  /** An explicit commit, or a target whose name (given, or from the last snapshot) reads like one. */
  const isCommitClick = (params: ClickParams): boolean =>
    params.commit === true ||
    looksLikeCommitName(params.text) ||
    (params.ref !== undefined && looksLikeCommitName(refs.get(params.ref)?.ref.name));

  const checkFor = (handle: HumanHandle): PointCheck | undefined =>
    handle.actionable ? (fx, fy) => handle.actionable!(fx, fy) : undefined;

  /** Press via the pacer; a target that would not receive it becomes a loud error. */
  async function pressOn(
    p: Pacer,
    what: "click" | "type",
    box: { x: number; y: number; width: number; height: number },
    check: PointCheck | undefined,
  ): Promise<void> {
    try {
      await p.moveAndClick(page, box, check ? { check } : undefined);
    } catch (err) {
      if (err instanceof TargetNotActionableError) {
        throw new Error(`${what}: target is ${err.reason}; nothing was pressed`);
      }
      throw err;
    }
  }

  /** Bring a handle on screen and read its viewport box; null when it has none. */
  async function boxOf(handle: HumanHandle): Promise<{ x: number; y: number; width: number; height: number } | null> {
    if (!handle.boundingBox) return null;
    try {
      await handle.scrollIntoView?.();
      const box = await handle.boundingBox();
      return box && box.width > 0 && box.height > 0 ? box : null;
    } catch {
      return null;
    }
  }

  /** A coordinate target becomes a small box so the press point still scatters a little. */
  const pointBox = (x: number, y: number): { x: number; y: number; width: number; height: number } => ({
    x: x - 2,
    y: y - 2,
    width: 4,
    height: 4,
  });

  // Resolve before gating, so a target that does not resolve uses no cap slot.
  async function pacedClick(params: ClickParams, p: Pacer): Promise<DriverResult> {
    const handle = (await page.resolve(params, selectorRefs(params.ref))) as HumanHandle | null;
    if (handle) {
      await gate("click", p);
      const box = await boxOf(handle);
      if (box) await pressOn(p, "click", box, checkFor(handle));
      else await handle.click();
      return { text: "clicked" };
    }
    if (params.x !== undefined && params.y !== undefined) {
      await gate("click", p);
      await p.moveAndClick(page, pointBox(params.x, params.y));
      return { text: `clicked at (${params.x}, ${params.y})` };
    }
    throw new Error("click: no resolvable target (need ref/selector/role+text or x/y)");
  }

  async function pacedType(params: TypeParams, p: Pacer): Promise<DriverResult> {
    const handle = (await page.resolve(params, selectorRefs(params.ref))) as HumanHandle | null;
    const clear = params.clear ?? true;
    if (handle) {
      await gate("type", p);
      const box = await boxOf(handle);
      if (!box) {
        // Nothing to aim at: keep today's handle path.
        if (clear) await handle.fill(params.text);
        else await handle.type(params.text);
        if (params.submit) await handle.pressEnter();
        return { text: "typed" };
      }
      await pressOn(p, "type", box, checkFor(handle));
      await handle.focus?.();
      if (clear) await handle.fill("");
      // The focusing click put the caret wherever it landed: an append goes at the end.
      else if (!(await handle.caretToEnd?.())) await page.keyboardPress("End");
      await p.typeText(page, params.text);
      if (params.submit) await handle.pressEnter();
      return { text: "typed" };
    }
    if (params.x !== undefined && params.y !== undefined) {
      await gate("type", p);
      await p.moveAndClick(page, pointBox(params.x, params.y));
      if (clear) await page.keyboardPress("Control+A");
      await p.typeText(page, params.text);
      if (params.submit) await page.keyboardPress("Enter");
      return { text: "typed" };
    }
    throw new Error("type: no resolvable target (need ref/selector/role+text or x/y)");
  }

  // ---- Ref steps (HYPERCRAWL_SNAPSHOT): probes and ref-addressed actions. Only on a backend
  // with aria snapshots, because refs resolve through its aria-ref engine. ----

  async function refHandle(ref: string): Promise<HumanHandle | null> {
    try {
      return (await page.resolve({ ref }, selectorRefs(ref))) as HumanHandle | null;
    } catch {
      return null;
    }
  }

  // The mark lives under a registry symbol, not an enumerable window name, and is reset
  // before every watched press; the listener is added once per document.
  const NAV_WATCH = `(() => { const k = Symbol.for("hypercrawl.nav"); const w = window; ` +
    `if (!w[k]) { w[k] = { started: false }; try { w.navigation && w.navigation.addEventListener("navigate", () => { w[k].started = true; }); } catch {} } ` +
    `w[k].started = false; })()`;
  const NAV_STARTED = `(() => { const m = window[Symbol.for("hypercrawl.nav")]; return m ? m.started : null; })()`;

  const FOCUSED_STATE = `(${TARGET_STATE.toString()})((() => { let a = document.activeElement; while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement; return a; })(), false)`;

  const refTargets: RefTargets | undefined = typeof initialPage.ariaSnapshot === "function"
    ? {
        async documentKey() {
          // A new document gets a new timeOrigin; a same-document navigation changes the URL.
          return String(await page.evaluate<string>("String(performance.timeOrigin) + ' ' + location.href"));
        },
        async state(ref, o) {
          const h = await refHandle(ref);
          if (!h?.state) return null;
          try {
            return await h.state(o?.scroll === true);
          } catch {
            return null;
          }
        },
        async hitTest(ref) {
          const h = await refHandle(ref);
          if (!h?.hitTest) return null;
          try {
            return await h.hitTest();
          } catch (err) {
            return `not reachable (${(err as Error).message.split("\n")[0]})`;
          }
        },
        async focusedState() {
          try {
            return (await page.evaluate<TargetState | null>(FOCUSED_STATE)) ?? null;
          } catch {
            return null;
          }
        },
        async focus(ref) {
          const h = await refHandle(ref);
          if (!h) throw new Error(`focus: ref ${ref} does not resolve`);
          if (h.focus) await h.focus();
          else await h.click();
        },
        async select(ref, value) {
          const h = await refHandle(ref);
          if (!h?.selectOption) return { ok: false, error: `select: ref ${ref} does not resolve to a select` };
          const p = choose("select", false);
          if (p) await gate("select", p);
          await h.selectOption(value);
          return { ok: true, detail: `selected ${value}` };
        },
        async watchNavigation() {
          try {
            await page.evaluate<unknown>(NAV_WATCH);
          } catch {
            /* mid-navigation: nothing to watch */
          }
        },
        async navigationStarted() {
          try {
            // A replaced document has no mark: the navigation has already happened.
            return (await page.evaluate<unknown>(NAV_STARTED)) !== false;
          } catch {
            return true;
          }
        },
        async settle(navigated) {
          if (navigated) {
            for (let i = 0; i < 30; i++) {
              let state = "loading";
              try {
                state = String(await page.evaluate<string>("document.readyState"));
              } catch {
                state = "loading";
              }
              if (state !== "loading") break;
              await new Promise((r) => setTimeout(r, 100));
            }
          }
          let html = "";
          try {
            html = await page.content();
          } catch {
            return undefined;
          }
          if (!looksLikeChallenge(html)) return undefined;
          pacer?.noteFriction(currentHost(), "challenge");
          return "challenge";
        },
      }
    : undefined;

  return {
    async navigate(params: NavigateParams): Promise<DriverResult> {
      permit("navigate");
      await page.goto(params.url, { waitUntil: params.waitUntil ?? "domcontentloaded" });
      // Let an in-browser JS challenge (AWS WAF / Cloudflare) self-solve before the model reads the page.
      await settleAndNote(page);
      return { text: `navigated to ${page.url()}` };
    },

    async click(params: ClickParams): Promise<DriverResult> {
      const p = choose("click", isCommitClick(params));
      if (p) return pacedClick(params, p);
      const handle = await page.resolve(params, selectorRefs(params.ref));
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
      const p = choose("type", params.commit === true || params.submit === true);
      if (p) return pacedType(params, p);
      const handle = await page.resolve(params, selectorRefs(params.ref));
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
      const p = choose("scroll", false);
      if (p) {
        await gate("scroll", p);
        await p.scroll(page, dy);
      } else {
        await page.mouseWheel(0, dy);
      }
      return { text: `scrolled ${params.direction} ${Math.abs(dy)}px` };
    },

    async key(params: KeyParams): Promise<DriverResult> {
      // Enter submits the focused form: a commit (as is any press the caller marks as one).
      const p = choose("key", params.commit === true || /^(?:Numpad)?Enter$/.test(params.key));
      if (p) await gate("key", p);
      await page.keyboardPress(params.key);
      return { text: `pressed ${params.key}` };
    },

    async openTab(params: OpenTabParams): Promise<DriverResult> {
      if (params.url) permit("navigate");
      const newPage: AriaCapablePage = await page.newTab();
      tabs.push(newPage);
      active = tabs.length - 1;
      page = newPage;
      // New active tab → previous refs are stale.
      refs = new Map();
      ariaMode = false;
      if (params.url) {
        await newPage.goto(params.url, {
          waitUntil: params.waitUntil ?? "domcontentloaded",
        });
        await settleAndNote(newPage);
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
      ariaMode = false;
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
      const p = choose("select", false);
      if (p) await gate("select", p);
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
      permit("evaluate");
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
      const p = choose("upload", false);
      if (p) await gate("upload", p);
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
      permit("download");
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
      ariaMode = false;
      return { ok: true, detail: `closed tab ${index}; ${tabs.length} remain` };
    },

    async readPage(opts?: ReadPageOptions): Promise<PageSnapshot> {
      if (opts?.snapshot === "aria" && typeof page.ariaSnapshot === "function") {
        try {
          const [raw, title] = await Promise.all([page.ariaSnapshot(), page.title()]);
          const aria = compactAriaSnapshot(raw);
          const elements = ariaElements(aria);
          // Refs resolve through the backend's aria-ref engine, not data-hc-ref marks.
          refs = new Map(elements.map((e) => [e.ref, { ref: e, selector: e.selector! }]));
          ariaMode = true;
          return { url: page.url(), title, markdown: "", elements, mode: "aria", aria };
        } catch {
          // A page the aria snapshot cannot read (e.g. mid-navigation): use the DOM snapshot.
        }
      }
      const elements = await snapshotElements();
      ariaMode = false;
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

    pacing: pacingView,
    ...(refTargets ? { refTargets } : {}),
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

/**
 * The driver for act/session paths. By default (HYPERCRAWL_HUMANIZE=auto) it chooses a
 * pacing profile per action (`decidePacing`): fast, on exactly the unpaced code path, for
 * anonymous actions; careful for account-bound pages and commit actions; safe on
 * HYPERCRAWL_HUMANIZE_FULL_HOSTS, account-bound pages of HYPERCRAWL_HUMANIZE_SAFE_HOSTS and
 * hosts where this session met friction. light / careful and full / safe pace every action
 * (full also on FULL_HOSTS under light). Seeded per account + session, with the account's
 * daily cap and quiet hours when `account` is given. With HYPERCRAWL_HUMANIZE=off (or 0,
 * fast) it is exactly `createDriver(page)`. Read paths keep using `createDriver`, which
 * never paces unless handed a pacer.
 *
 * Pacing, caps and quiet hours apply only where a caller builds its driver here: a
 * caller that still uses `createDriver`/`createPlaywrightDriver` is not paced.
 */
export function createActDriver(initialPage: AriaCapablePage, opts: ActDriverOptions = {}): PageDriver {
  const env = opts.env ?? process.env;
  const { values } = loadEnvConfig(env);
  const setting: HumanizeSetting = opts.profile ?? values.HYPERCRAWL_HUMANIZE;
  if (opts.profile === "off" || (setting === "off" && !opts.pacer)) return createDriver(initialPage);
  const pacer =
    opts.pacer ??
    pacerFromEnv({
      ...(opts.account !== undefined ? { account: opts.account } : {}),
      ...(opts.session !== undefined ? { session: opts.session } : {}),
      ...(opts.env !== undefined ? { env: opts.env } : {}),
      ...(opts.sleep !== undefined ? { sleep: opts.sleep } : {}),
      profile: setting,
    });
  if (!pacer) return createDriver(initialPage);
  // An injected pacer keeps its fixed profile unless auto was asked for explicitly.
  const auto = opts.pacer ? opts.profile === "auto" : setting === "auto";
  if (!auto) return createDriver(initialPage, { pacer });
  return createDriver(initialPage, {
    pacer,
    auto: {
      accountBound: opts.accountBound === true || opts.account !== undefined,
      fullHosts: values.HYPERCRAWL_HUMANIZE_FULL_HOSTS,
      safeHosts: values.HYPERCRAWL_HUMANIZE_SAFE_HOSTS,
      escalation: values.HYPERCRAWL_HUMANIZE_ESCALATION,
    },
  });
}
