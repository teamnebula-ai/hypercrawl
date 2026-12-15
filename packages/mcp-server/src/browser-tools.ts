import { isLinkedInUrl, isLinkedInDomain, assertNoLinkedInStorageState, LINKEDIN_PROFILE_REQUIRED } from "@hypercrawl/core";
import { createLinkedInVmProfiles } from "./guided-login.js";
import { createDriver, createPlaywrightDriverPage } from "@hypercrawl/browser";
import { sessionDriver } from "./session-driver.js";
import type { DrivablePage } from "@hypercrawl/core";
import { z } from "zod";
import { egressUrl } from "./egress-url.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { PACING_MODE_NAMES, createRefStepper, type CommitGuard, type DriverResult, type PageDriver, type RefStepper } from "@hypercrawl/browser";
import { InMemoryIdempotencyStore, type IdempotencyStore } from "@hypercrawl/scripts";
import { snapshotFeatureEnabled } from "@hypercrawl/shared";
import {
  configuredEgressIsIpRoyal,
  isProxyTunnelFailure,
  mayRouteAroundIpRoyal,
  shouldBypassProxy,
  type StorageState,
} from "@hypercrawl/core";
import type { BrowserSessionStore } from "./browser-sessions.js";
import { looksLikeLoginPage } from "./site-seed.js";
import { sessionAccount } from "@hypercrawl/registry";

type TextResult = { content: Array<{ type: "text"; text: string }> };
const text = (t: string): TextResult => ({ content: [{ type: "text" as const, text: t }] });

/** Retry one failed CONNECT for a GET navigation on the same browser and exit. */
async function navigateWithTunnelRetry<T>(url: string, navigate: () => Promise<T>): Promise<T> {
  try { return await navigate(); } catch (err) {
    if (!/^https?:$/.test(new URL(url).protocol) || shouldBypassProxy(url) || !isProxyTunnelFailure(err)) throw err;
    await new Promise((resolve) => setTimeout(resolve, 500));
    return navigate();
  }
}

/**
 * Run one act step and, when the driver's pacer decided it, add `pacing: {mode, name,
 * reason}` (mode off / light / full; name fast / careful / safe) to the step's result.
 */
async function withPacing(d: PageDriver, step: () => Promise<DriverResult>): Promise<DriverResult & { pacing?: { mode: string; name: string; reason: string } }> {
  const before = d.pacing?.actions ?? 0;
  const result = await step();
  const last = d.pacing?.last;
  if (!d.pacing || d.pacing.actions <= before || !last) return result;
  return { ...result, pacing: { mode: last.mode, name: PACING_MODE_NAMES[last.mode], reason: last.reason } };
}

/**
 * Did a first navigation fail because the default IPRoyal exit failed, on a host
 * allowed to leave it? Measured 2026-11-25: IPRoyal answered every browser
 * session with 407, which Chromium shows as a 30s goto timeout on HTTPS, while
 * direct egress from the VM loaded the same pages at once. Fetches have routed
 * around IPRoyal since #607; browser sessions now do the same. An explicit proxy
 * and the social hosts that need the residential IP keep failing loudly.
 */
function shouldOpenDirect(url: string, explicitProxy: string | undefined, err: unknown): boolean {
  if (explicitProxy !== undefined) return false;
  if (!configuredEgressIsIpRoyal() || !mayRouteAroundIpRoyal({ url })) return false;
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return isProxyTunnelFailure(err) || /timeout \d+ms exceeded|ERR_PROXY_|ERR_TIMED_OUT|\b407\b/i.test(msg);
}

export type StorageStateLike = { cookies?: unknown[]; origins?: unknown[] };
export type SessionResolver = (domain: string) => Promise<StorageStateLike | null>;
export interface BrowserToolsOptions {
  resolveSession?: SessionResolver;
  /** Record that this stored login landed on a sign-in page. */
  markFailed?: (domain: string, account: string) => Promise<unknown>;
  /**
   * Receipts for confirmed ref-step commits (HYPERCRAWL_SNAPSHOT): the action-script receipts
   * store (Postgres when a database is configured). Default: process memory.
   */
  receipts?: IdempotencyStore;
}

/** Receipts of confirmed ref-step commits share the action-script table under this script id. */
export const REF_STEP_RECEIPT_ID = "ref-step";
const processReceipts = new InMemoryIdempotencyStore();

/** A ref stepper's commit guard over a receipts store, scoped to the calling tenant. */
export function receiptCommitGuard(store: IdempotencyStore, tenant: () => string): CommitGuard {
  return {
    async claim(c) {
      const r = await store.claim({ scope: tenant(), key: c.key, scriptId: REF_STEP_RECEIPT_ID, scriptVersion: 1 });
      if (r.claimed) return { claimed: true };
      return { claimed: false, status: r.existing.status, ...(r.existing.result !== undefined && r.existing.result !== null ? { result: r.existing.result } : {}) };
    },
    settle: (c, status, result) => store.settle(tenant(), c.key, status, result),
    release: (c) => store.release(tenant(), c.key),
  };
}

/**
 * The stateful browser surface. Every primitive takes a `sessionId` because
 * driving a page is inherently stateful — click-then-type must hit the same
 * page — while MCP calls are otherwise independent.
 *
 * An unknown sessionId fails LOUDLY. Silently opening a fresh page would make
 * a multi-step interaction look successful while every step landed on a
 * different blank page.
 */
export function registerBrowserTools(
  server: McpServer,
  store: BrowserSessionStore,
  resolveStorageState?: (url: string) => Promise<StorageState | undefined>,
  tenantId: () => string = () => "local",
  opts: BrowserToolsOptions = {},
): void {
  const sessionId = z.string().describe('Session id from hypercrawl_browser {action:"open"}.');

  /** Resolve a session, or return the loud not-found payload. */
  const withSession = async (
    id: string,
    fn: (driver: PageDriver) => Promise<TextResult>,
  ): Promise<TextResult> => {
    const s = store.get(id, tenantId());
    if (!s) {
      return text(
        `no open browser session "${id}". Open one with hypercrawl_browser {action:"open"}; ` +
          `list live sessions with hypercrawl_browser {action:"list"}.`,
      );
    }
    if (isLinkedInUrl(s.driver.currentUrl()) && !s.linkedInProfile) return text(LINKEDIN_PROFILE_REQUIRED);
    return fn(s.driver);
  };

  server.registerTool(
    "hypercrawl_browser_open",
    {
      description:
        "Open a persistent browser session and return its sessionId. Every other " +
        "hypercrawl_browser_* tool takes that id, so a multi-step interaction " +
        "(click, type, submit) acts on ONE page. Sessions are capped " +
        "(HYPERCRAWL_MAX_SESSIONS, default 4) and idle-swept — close yours when done. " +
        "Supply storageState inline or authDomain for a stored session. Inline state wins. " +
        "A URL with a saved session also seeds the browser before navigation. " +
        "The auth field reports the selected source, not whether the site accepted the login.",
      inputSchema: {
        url: egressUrl().optional().describe("Navigate here immediately after opening."),
        headless: z.boolean().optional(),
        proxy: z.string().optional(),
        authDomain: z.string().trim().min(1).optional().describe("Stored session host; refuses a missing or unavailable session before opening."),
        storageState: z.object({ cookies: z.array(z.unknown()).default([]), origins: z.array(z.unknown()).default([]) })
          .passthrough().optional().describe("Inline Playwright state; takes precedence over host or URL lookup and needs no database."),
      },
    },
    async ({ url, headless, proxy, authDomain, storageState: inline }) => {
      let id: string | undefined;
      const owner = tenantId();
      try {
        if ((url && isLinkedInUrl(url)) || (authDomain && isLinkedInDomain(authDomain))) {
          if (inline || proxy) throw new Error("LinkedIn uses the tenant server profile and its pinned proxy");
          const profiles = createLinkedInVmProfiles(process.env);
          if (!profiles) throw new Error("LinkedIn server profiles are not configured");
          id = await store.open({}, owner, async () => {
            const profile = await profiles.open(owner, { mode: "read", headless: false, wait: false });
            const drivable: DrivablePage = { page: profile.browser.page as DrivablePage["page"], close: () => profile.close() };
            return { drivable, driver: sessionDriver(createPlaywrightDriverPage(drivable.page), { account: `${owner}:linkedin` }) };
          });
          await store.get(id, owner)!.driver.navigate({ url: url ?? "https://www.linkedin.com/feed/", waitUntil: "domcontentloaded" });
          return text(JSON.stringify({ sessionId: id, url: url ?? "https://www.linkedin.com/feed/", auth: "linkedin-vm-profile" }));
        }
        assertNoLinkedInStorageState(inline);
        let storageState: StorageState | undefined = inline;
        let auth = inline ? "inline" : "none";
        if (!inline && authDomain !== undefined) {
          if (!opts.resolveSession) return text('hypercrawl_browser {action:"open"}: no session store wired; pass storageState inline or use hypercrawl serve with a session store.');
          const found = await opts.resolveSession(authDomain);
          if (!found) return text(`hypercrawl_browser {action:"open"}: no stored session for "${authDomain}"; capture one or pass storageState inline.`);
          storageState = { ...found, cookies: found.cookies ?? [], origins: found.origins ?? [] };
          auth = `session:${authDomain}`;
        } else if (!inline && url) {
          storageState = await resolveStorageState?.(url);
          if (storageState) auth = `session:${new URL(url).hostname}`;
        }
        assertNoLinkedInStorageState(storageState);
        const openAndNavigate = async (egress: string | undefined): Promise<void> => {
          const openedId = await store.open({ headless, proxy: egress, ...(storageState ? { storageState } : {}) }, owner);
          id = openedId;
          if (!url) return;
          const target = url;
          await navigateWithTunnelRetry(target, () => store.get(openedId, owner)!.driver.navigate({ url: target, waitUntil: "domcontentloaded" }));
        };
        const finish = async (extra?: Record<string, unknown>) => {
          const landed = id ? (store.get(id, owner)?.driver.currentUrl() ?? "") : "";
          const askedForLogin = Boolean(url && looksLikeLoginPage(url));
          if (storageState && !askedForLogin && looksLikeLoginPage(landed)) {
            const host = authDomain || (url ? new URL(url).hostname : "");
            const cookies = Array.isArray(storageState.cookies) ? storageState.cookies : [];
            const who = host ? sessionAccount(host, cookies) : undefined;
            const account = who && who.known && who.signedIn ? who.account : "";
            if (host && opts.markFailed) {
              try { await opts.markFailed(host, account); }
              catch (err) {
                console.error(`hypercrawl: could not mark ${host} session expired: ${err instanceof Error ? err.message : "unknown"}`);
              }
            }
            const expiry = "Stored session is expired: the site showed a sign-in page. Save a fresh login in the Collector.";
            const prior = typeof extra?.note === "string" ? `${extra.note} ` : "";
            return text(JSON.stringify({
              sessionId: id, url: url ?? null, auth, expired: true, ...extra,
              note: `${prior}${expiry}`,
            }, null, 2));
          }
          const setting = id ? store.get(id, owner)?.driver.pacing?.setting : undefined;
          return text(JSON.stringify({ sessionId: id, url: url ?? null, auth, ...extra, ...(setting ? { pacing: { setting } } : {}) }, null, 2));
        };
        try {
          await openAndNavigate(proxy);
        } catch (err) {
          if (!url || !shouldOpenDirect(url, proxy, err)) throw err;
          if (id) await store.close(id, owner);
          id = undefined;
          await openAndNavigate("");
          const reason = (err instanceof Error ? err.message : String(err)).split("\n")[0];
          return finish({ egress: "direct", note: `IPRoyal exit failed (${reason}); reopened without a proxy` });
        }
        return finish();
      } catch (err) {
        if (id) await store.close(id, owner);
        return text(`hypercrawl_browser {action:"open"} failed: ${(err as Error).message}`);
      }
    },
  );

  server.registerTool(
    "hypercrawl_browser_close",
    {
      description: "Close a browser session and release its Chromium context.",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) =>
      text((await store.close(id, tenantId())) ? `closed ${id}` : `no open browser session "${id}"`),
  );

  server.registerTool(
    "hypercrawl_browser_list",
    {
      description: "List open browser sessions with their current URL and idle time.",
      inputSchema: {},
    },
    async () => text(JSON.stringify(store.list(tenantId()), null, 2)),
  );

  server.registerTool(
    "hypercrawl_browser_navigate",
    {
      description: "Navigate a session's active tab to a URL.",
      inputSchema: {
        sessionId,
        url: egressUrl(),
        waitUntil: z.enum(["load", "domcontentloaded", "networkidle"]).optional(),
      },
    },
    async ({ sessionId: id, url, waitUntil }) =>
      isLinkedInUrl(url) && !store.get(id, tenantId())?.linkedInProfile ? text(LINKEDIN_PROFILE_REQUIRED) : withSession(id, async (d) => text(JSON.stringify(await navigateWithTunnelRetry(url, () => d.navigate({ url, waitUntil }))))),
  );

  server.registerTool(
    "hypercrawl_browser_click",
    {
      description:
        "Click an element. Target by `ref` (from hypercrawl_browser {action:\"read_page\"}), `selector`, " +
        "or role+text. Refs are the most reliable across re-renders.",
      inputSchema: {
        sessionId,
        ref: z.string().optional(),
        selector: z.string().optional(),
        role: z.string().optional(),
        text: z.string().optional(),
        x: z.number().nonnegative().optional(),
        y: z.number().nonnegative().optional(),
      },
    },
    async ({ sessionId: id, ...params }) =>
      withSession(id, async (d) => text(JSON.stringify(await withPacing(d, () => d.click(params))))),
  );

  server.registerTool(
    "hypercrawl_browser_type",
    {
      description:
        "Type text into an element, optionally submitting afterwards. Defaults " +
        "to replacing the field's value in one shot. Pass `clear: false` to " +
        "send real keystrokes instead, appending to whatever is already there " +
        "— use it for an editor that responds to typing but not to a value " +
        "replacement, and when you mean to add to a field rather than reset it.",
      inputSchema: {
        sessionId,
        text: z.string(),
        ref: z.string().optional(),
        selector: z.string().optional(),
        clear: z.boolean().optional(),
        submit: z.boolean().optional(),
      },
    },
    async ({ sessionId: id, ...params }) =>
      withSession(id, async (d) => text(JSON.stringify(await withPacing(d, () => d.type(params))))),
  );

  // Off unless a deployment opts in. Running arbitrary script in a live,
  // authenticated session is the broadest thing this surface can do: it reads
  // anything the page can read and acts as the signed-in user. The upload root
  // is gated the same way and for the same reason, and a version bump should
  // not arm either one on deployments that never asked for it.
  if ((process.env.HYPERCRAWL_EVALUATE ?? "").trim() === "1") {
    server.registerTool(
      "hypercrawl_browser_evaluate",
      {
        description:
          "Run JavaScript in the page and return its JSON result. Use when the " +
          "fixed primitives cannot express what you need: reading a field " +
          "read_page does not serialise, or applying a formatting command to " +
          "one block of a rich-text editor. `script` is an expression or an " +
          "`(arg) => …` function; `arg` must be serialisable.",
        inputSchema: {
          sessionId,
          script: z.string(),
          arg: z.unknown().optional(),
        },
      },
      async ({ sessionId: id, script, arg }) =>
        withSession(id, async (d) => text(JSON.stringify(await d.evaluate({ script, arg })))),
    );
  }

  server.registerTool(
    "hypercrawl_browser_upload",
    {
      description:
        "Attach local files to a file input. `selector` must target the " +
        '<input type="file"> itself, not the button styled over it: the picker a ' +
        "button opens is a native dialog no automation can reach, and a hidden " +
        "input is still settable. Paths must be absolute and inside " +
        "HYPERCRAWL_UPLOAD_ROOT, which is unset (and uploading therefore off) " +
        "unless a deployment opts in.",
      inputSchema: {
        sessionId,
        selector: z.string(),
        paths: z.array(z.string()).min(1),
      },
    },
    async ({ sessionId: id, selector, paths }) =>
      withSession(id, async (d) => text(JSON.stringify(await withPacing(d, () => d.upload({ selector, paths }))))),
  );

  server.registerTool(
    "hypercrawl_browser_select",
    {
      description: "Choose an option in a <select> dropdown by its value.",
      inputSchema: { sessionId, selector: z.string(), value: z.string() },
    },
    async ({ sessionId: id, selector, value }) =>
      withSession(id, async (d) => text(JSON.stringify(await withPacing(d, () => d.select({ selector, value }))))),
  );

  server.registerTool(
    "hypercrawl_browser_scroll",
    {
      description:
        "Scroll the page up or down. The driver scrolls the page itself, so there is no " +
        "element target and no horizontal axis.",
      inputSchema: {
        sessionId,
        // ScrollParams is {direction: "up"|"down"; amount?: number} — the driver has no
        // horizontal scroll and no per-element target, so the schema does not offer them.
        direction: z.enum(["up", "down"]).optional().describe("Defaults to down."),
        amount: z.number().optional(),
      },
    },
    async ({ sessionId: id, direction, amount }) =>
      withSession(id, async (d) =>
        text(JSON.stringify(await withPacing(d, () => d.scroll({ direction: direction ?? "down", amount })))),
      ),
  );

  server.registerTool(
    "hypercrawl_browser_key",
    {
      description: "Press a key (Enter, Tab, Escape, ArrowDown, …).",
      inputSchema: { sessionId, key: z.string() },
    },
    async ({ sessionId: id, key }) =>
      withSession(id, async (d) => text(JSON.stringify(await withPacing(d, () => d.key({ key }))))),
  );

  server.registerTool(
    "hypercrawl_browser_screenshot",
    {
      description: "Capture a PNG of the session's current viewport.",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) => {
      const s = store.get(id, tenantId());
      if (!s) return text(`no open browser session "${id}"`);
      const b64 = await s.driver.screenshot();
      return { content: [{ type: "image" as const, data: b64, mimeType: "image/png" }] };
    },
  );

  server.registerTool(
    "hypercrawl_browser_read_page",
    {
      description:
        "Compact snapshot of the page's interactive elements with stable `ref` ids. " +
        "Call this before clicking or typing — refs survive re-renders that break selectors.",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) =>
      withSession(id, async (d) => text(JSON.stringify(await d.readPage(), null, 2))),
  );

  // HYPERCRAWL_SNAPSHOT=1 (experimental): ref snapshots and one ref step at a time, through
  // the session's own driver (pacing, caps, friction). Not registered with the flag off.
  if (snapshotFeatureEnabled()) {
    const steppers = new WeakMap<PageDriver, RefStepper>();
    const stepperFor = (d: PageDriver): RefStepper => {
      let s = steppers.get(d);
      if (!s) {
        s = createRefStepper(d, { commitGuard: receiptCommitGuard(opts.receipts ?? processReceipts, tenantId) });
        steppers.set(d, s);
      }
      return s;
    };
    const json = (v: { ok: boolean }) => ({
      ...(v.ok ? {} : { isError: true as const }),
      content: [{ type: "text" as const, text: JSON.stringify(v) }],
    });
    const session = (id: string): { driver: PageDriver } | { error: TextResult & { isError: true } } => {
      const s = store.get(id, tenantId());
      if (!s) return { error: { isError: true, ...text(`no open browser session "${id}". Open one with hypercrawl_session {action:"open"}.`) } };
      if (isLinkedInUrl(s.driver.currentUrl()) && !s.linkedInProfile) return { error: { isError: true, ...text(LINKEDIN_PROFILE_REQUIRED) } };
      return { driver: s.driver };
    };

    server.registerTool(
      "hypercrawl_browser_observe",
      {
        description:
          "Experimental (HYPERCRAWL_SNAPSHOT): compact snapshot of the session's page, one line per node with @eN " +
          "refs on controls, and a snapshotId for hypercrawl_browser_step.",
        inputSchema: { sessionId, maxLines: z.number().int().min(1).max(5000).optional(), interactive: z.boolean().optional() },
      },
      async ({ sessionId: id, maxLines, interactive }) => {
        const s = session(id);
        if ("error" in s) return s.error;
        const r = await stepperFor(s.driver).snapshot({
          ...(maxLines !== undefined ? { maxLines } : {}),
          ...(interactive ? { interactive: true } : {}),
        });
        if (!r.ok) return json(r);
        const header = `snapshotId: ${r.snapshotId} · ${r.url} · ${r.lines} lines${r.truncated ? ` of ${r.totalLines}` : ""} · ${r.refs} refs`;
        return text(`${header}\n${r.title ? `title: ${r.title}\n` : ""}${r.text}`);
      },
    );

    server.registerTool(
      "hypercrawl_browser_step",
      {
        description:
          "Experimental (HYPERCRAWL_SNAPSHOT): one step by ref (or role+name) from the latest snapshotId: click, fill " +
          "(text), select (value), press (key), scroll, wait (text, ms or urlChange), navigate (url). Returns what " +
          "changed and a new snapshotId. Typed errors: stale_ref, ambiguous_target, not_found, not_actionable, " +
          "needs_confirmation (an irreversible step: repeat with confirm:true), pacing_refused, duplicate_commit (a " +
          "confirmed commit runs once per idempotencyKey, or per page, control and field values without one).",
        inputSchema: {
          sessionId,
          snapshotId: z.string().min(1),
          op: z.enum(["click", "fill", "select", "press", "scroll", "wait", "navigate"]),
          ref: z.string().optional(),
          role: z.string().optional(),
          name: z.string().optional(),
          text: z.string().optional(),
          value: z.string().optional(),
          key: z.string().optional(),
          direction: z.enum(["up", "down"]).optional(),
          amount: z.number().optional(),
          ms: z.number().int().min(0).max(15_000).optional(),
          urlChange: z.boolean().optional(),
          url: egressUrl().optional(),
          waitUntil: z.enum(["load", "domcontentloaded", "networkidle"]).optional(),
          confirm: z.boolean().optional(),
          idempotencyKey: z.string().min(1).max(200).optional(),
        },
      },
      async ({ sessionId: id, ...req }) => {
        const s = session(id);
        if ("error" in s) return s.error;
        if (req.url && isLinkedInUrl(req.url) && !store.get(id, tenantId())?.linkedInProfile) return { isError: true as const, ...text(LINKEDIN_PROFILE_REQUIRED) };
        return json(await stepperFor(s.driver).step(req));
      },
    );
  }

  server.registerTool(
    "hypercrawl_browser_download",
    {
      description:
        "Fetch a URL from inside the session so its cookies apply, and report the byte count.",
      inputSchema: { sessionId, url: egressUrl(), filename: z.string().optional() },
    },
    async ({ sessionId: id, url, filename }) =>
      isLinkedInUrl(url) && !store.get(id, tenantId())?.linkedInProfile ? text(LINKEDIN_PROFILE_REQUIRED) : withSession(id, async (d) => text(JSON.stringify(await d.download({ url, filename })))),
  );

  server.registerTool(
    "hypercrawl_browser_tab_open",
    {
      description: "Open a new tab in the session and make it active.",
      inputSchema: { sessionId, url: egressUrl().optional() },
    },
    async ({ sessionId: id, url }) =>
      url && isLinkedInUrl(url) && !store.get(id, tenantId())?.linkedInProfile ? text(LINKEDIN_PROFILE_REQUIRED) : withSession(id, async (d) => text(JSON.stringify(await d.openTab({ url })))),
  );

  server.registerTool(
    "hypercrawl_browser_tab_list",
    {
      description: "List the session's open tabs, flagging the active one.",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) =>
      withSession(id, async (d) => text(JSON.stringify(await d.listTabs(), null, 2))),
  );

  server.registerTool(
    "hypercrawl_browser_tab_close",
    {
      description: "Close a tab by index. Will not close the last remaining tab.",
      inputSchema: { sessionId, index: z.number().int().nonnegative() },
    },
    async ({ sessionId: id, index }) =>
      withSession(id, async (d) => text(JSON.stringify(await d.closeTab({ index })))),
  );
}
