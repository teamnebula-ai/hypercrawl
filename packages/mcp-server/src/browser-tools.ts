import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { PageDriver } from "@hypercrawl/agent";
import type { BrowserSessionStore } from "./browser-sessions.js";

type TextResult = { content: Array<{ type: "text"; text: string }> };
const text = (t: string): TextResult => ({ content: [{ type: "text" as const, text: t }] });

/**
 * The stateful browser surface. Every primitive takes a `sessionId` because
 * driving a page is inherently stateful — click-then-type must hit the same
 * page — while MCP calls are otherwise independent.
 *
 * An unknown sessionId fails LOUDLY. Silently opening a fresh page would make
 * a multi-step interaction look successful while every step landed on a
 * different blank page.
 */
/**
 * Resolve a saved authenticated session for a host, or null when none is
 * stored. Injected the way `deps.authSave` / `deps.authList` are, because the
 * session store lives in the CLI package: an mcp-server started without it has
 * no lookup, and must say so rather than opening an anonymous page that looks
 * authenticated until the first protected fetch.
 */
export type SessionResolver = (domain: string) => Promise<StorageStateLike | null>;

/** Structural storageState. Kept loose here; core validates on use. */
export type StorageStateLike = { cookies?: unknown[]; origins?: unknown[] };

export interface BrowserToolsOptions {
  /** Looks up a stored session by host. Omitted when the server has no store. */
  resolveSession?: SessionResolver;
}

export function registerBrowserTools(
  server: McpServer,
  store: BrowserSessionStore,
  opts: BrowserToolsOptions = {},
): void {
  const sessionId = z.string().describe("Session id from hypercrawl_browser_open.");

  /** Resolve a session, or return the loud not-found payload. */
  const withSession = async (
    id: string,
    fn: (driver: PageDriver) => Promise<TextResult>,
  ): Promise<TextResult> => {
    const s = store.get(id);
    if (!s) {
      return text(
        `no open browser session "${id}". Open one with hypercrawl_browser_open; ` +
          `list live sessions with hypercrawl_browser_list.`,
      );
    }
    return fn(s.driver);
  };

  server.registerTool(
    "hypercrawl_browser_open",
    {
      description:
        "Open a persistent browser session and return its sessionId. Every other " +
        "hypercrawl_browser_* tool takes that id, so a multi-step interaction " +
        "(click, type, submit) acts on ONE page. Sessions are capped " +
        "(HYPERCRAWL_MAX_SESSIONS, default 4) and idle-swept — close yours when done.",
      inputSchema: {
        url: z.string().url().optional().describe("Navigate here immediately after opening."),
        headless: z.boolean().optional(),
        proxy: z.string().optional(),
        authDomain: z
          .string()
          .optional()
          .describe(
            "Open the page with the stored logged-in session for this host, e.g. " +
              "'linkedin.com'. Fails loudly when no session is stored, rather than " +
              "opening an anonymous page.",
          ),
        storageState: z
          .object({ cookies: z.array(z.unknown()).optional(), origins: z.array(z.unknown()).optional() })
          .passthrough()
          .optional()
          .describe(
            "A Playwright storageState to open with, supplied inline. Wins over " +
              "authDomain, and needs no session store — the way to run authenticated " +
              "where no database is configured.",
          ),
      },
    },
    async ({ url, headless, proxy, authDomain, storageState }) => {
      try {
        // Inline state wins: an explicit credential in the call is a stronger
        // statement of intent than a name to look up.
        let state: StorageStateLike | undefined = storageState as StorageStateLike | undefined;
        let auth = state ? "inline" : "none";

        if (!state && authDomain) {
          if (!opts.resolveSession) {
            return text(
              `hypercrawl_browser_open: authDomain "${authDomain}" was asked for, but this ` +
                "server has no session store wired — it lives in the CLI, so use " +
                "`hypercrawl serve`, or pass storageState inline. Refusing rather than " +
                "opening an anonymous page that would look authenticated until the first " +
                "protected fetch.",
            );
          }
          const found = await opts.resolveSession(authDomain);
          if (!found) {
            return text(
              `hypercrawl_browser_open: no stored session for "${authDomain}". Capture one ` +
                "with hypercrawl_auth_save, or pass storageState inline. Refusing rather " +
                "than opening an anonymous page: an unauthenticated context reads as an " +
                "expired login, which sends you to re-capture a session that was never " +
                "the problem.",
            );
          }
          state = found;
          auth = `session:${authDomain}`;
        }

        const id = await store.open({
          headless,
          proxy,
          ...(state ? { storageState: state } : {}),
        });
        if (url) await store.get(id)?.driver.navigate({ url });
        return text(JSON.stringify({ sessionId: id, url: url ?? null, auth }, null, 2));
      } catch (err) {
        return text(`hypercrawl_browser_open failed: ${(err as Error).message}`);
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
      text((await store.close(id)) ? `closed ${id}` : `no open browser session "${id}"`),
  );

  server.registerTool(
    "hypercrawl_browser_list",
    {
      description: "List open browser sessions with their current URL and idle time.",
      inputSchema: {},
    },
    async () => text(JSON.stringify(store.list(), null, 2)),
  );

  server.registerTool(
    "hypercrawl_browser_navigate",
    {
      description: "Navigate a session's active tab to a URL.",
      inputSchema: {
        sessionId,
        url: z.string().url(),
        waitUntil: z.enum(["load", "domcontentloaded", "networkidle"]).optional(),
      },
    },
    async ({ sessionId: id, url, waitUntil }) =>
      withSession(id, async (d) => text(JSON.stringify(await d.navigate({ url, waitUntil })))),
  );

  server.registerTool(
    "hypercrawl_browser_click",
    {
      description:
        "Click an element. Target by `ref` (from hypercrawl_browser_read_page), `selector`, " +
        "or role+text. Refs are the most reliable across re-renders.",
      inputSchema: {
        sessionId,
        ref: z.string().optional(),
        selector: z.string().optional(),
        role: z.string().optional(),
        text: z.string().optional(),
      },
    },
    async ({ sessionId: id, ...params }) =>
      withSession(id, async (d) => text(JSON.stringify(await d.click(params)))),
  );

  server.registerTool(
    "hypercrawl_browser_type",
    {
      description: "Type text into an element, optionally submitting afterwards.",
      inputSchema: {
        sessionId,
        text: z.string(),
        ref: z.string().optional(),
        selector: z.string().optional(),
        submit: z.boolean().optional(),
      },
    },
    async ({ sessionId: id, ...params }) =>
      withSession(id, async (d) => text(JSON.stringify(await d.type(params)))),
  );

  server.registerTool(
    "hypercrawl_browser_select",
    {
      description: "Choose an option in a <select> dropdown by its value.",
      inputSchema: { sessionId, selector: z.string(), value: z.string() },
    },
    async ({ sessionId: id, selector, value }) =>
      withSession(id, async (d) => text(JSON.stringify(await d.select({ selector, value })))),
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
        text(JSON.stringify(await d.scroll({ direction: direction ?? "down", amount }))),
      ),
  );

  server.registerTool(
    "hypercrawl_browser_key",
    {
      description: "Press a key (Enter, Tab, Escape, ArrowDown, …).",
      inputSchema: { sessionId, key: z.string() },
    },
    async ({ sessionId: id, key }) =>
      withSession(id, async (d) => text(JSON.stringify(await d.key({ key })))),
  );

  server.registerTool(
    "hypercrawl_browser_screenshot",
    {
      description: "Capture a PNG of the session's current viewport.",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) => {
      const s = store.get(id);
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

  server.registerTool(
    "hypercrawl_browser_download",
    {
      description:
        "Fetch a URL from inside the session so its cookies apply, and report the byte count.",
      inputSchema: { sessionId, url: z.string().url(), filename: z.string().optional() },
    },
    async ({ sessionId: id, url, filename }) =>
      withSession(id, async (d) => text(JSON.stringify(await d.download({ url, filename })))),
  );

  server.registerTool(
    "hypercrawl_browser_tab_open",
    {
      description: "Open a new tab in the session and make it active.",
      inputSchema: { sessionId, url: z.string().url().optional() },
    },
    async ({ sessionId: id, url }) =>
      withSession(id, async (d) => text(JSON.stringify(await d.openTab({ url })))),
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
