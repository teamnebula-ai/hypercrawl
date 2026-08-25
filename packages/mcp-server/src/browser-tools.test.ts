import { describe, it, expect, vi } from "vitest";
import { registerBrowserTools } from "./browser-tools.js";
import { BrowserSessionStore } from "./browser-sessions.js";

/** Minimal McpServer stand-in that records registrations. */
function fakeServer() {
  const tools = new Map<string, { config: unknown; handler: (args: never) => Promise<never> }>();
  return {
    tools,
    registerTool: (
      name: string,
      config: unknown,
      handler: (args: never) => Promise<never>,
    ) => {
      tools.set(name, { config, handler });
    },
    call: (name: string, args: unknown) => tools.get(name)!.handler(args as never),
  };
}

function storeWithFakeDriver() {
  const driver = {
    currentUrl: () => "https://example.com/",
    navigate: vi.fn(async () => ({ ok: true, detail: "navigated" })),
    click: vi.fn(async () => ({ ok: true, detail: "clicked" })),
    screenshot: vi.fn(async () => "iVBORw0KGgo="),
  };
  const store = new BrowserSessionStore({
    open: async () => ({
      drivable: { page: {} as never, close: async () => {} },
      driver: driver as never,
    }),
  });
  return { store, driver };
}

const textOf = (res: { content: Array<{ text?: string }> }) => res.content[0]!.text ?? "";

/** Like storeWithFakeDriver, but records the options each open() received. */
function storeRecordingOpens() {
  const opened: Array<Record<string, unknown>> = [];
  const driver = {
    currentUrl: () => "https://example.com/",
    navigate: vi.fn(async () => ({ ok: true, detail: "navigated" })),
  };
  const store = new BrowserSessionStore({
    open: async (opts) => {
      opened.push(opts as unknown as Record<string, unknown>);
      return {
        drivable: { page: {} as never, close: async () => {} },
        driver: driver as never,
      };
    },
  });
  return { store, opened };
}

const SAVED = { cookies: [{ name: "li_at", value: "x" }], origins: [] };



describe("registerBrowserTools", () => {
  it("registers every browser tool", () => {
    const s = fakeServer();
    registerBrowserTools(s as never, storeWithFakeDriver().store);
    for (const n of [
      "hypercrawl_browser_open",
      "hypercrawl_browser_close",
      "hypercrawl_browser_list",
      "hypercrawl_browser_navigate",
      "hypercrawl_browser_click",
      "hypercrawl_browser_type",
      "hypercrawl_browser_select",
      "hypercrawl_browser_scroll",
      "hypercrawl_browser_key",
      "hypercrawl_browser_screenshot",
      "hypercrawl_browser_read_page",
      "hypercrawl_browser_download",
      "hypercrawl_browser_tab_open",
      "hypercrawl_browser_tab_list",
      "hypercrawl_browser_tab_close",
    ]) {
      expect(s.tools.has(n), `missing ${n}`).toBe(true);
    }
  });

  it("open returns a session id", async () => {
    const s = fakeServer();
    registerBrowserTools(s as never, storeWithFakeDriver().store);
    const res = await s.call("hypercrawl_browser_open", {});
    expect(JSON.parse(textOf(res as never)).sessionId).toBeTypeOf("string");
  });

  it("a primitive on an unknown session fails loudly, not silently", async () => {
    const s = fakeServer();
    registerBrowserTools(s as never, storeWithFakeDriver().store);
    const res = await s.call("hypercrawl_browser_click", {
      sessionId: "nope",
      selector: "#x",
    });
    expect(textOf(res as never)).toContain("no open browser session");
  });

  it("routes a click to the session's driver", async () => {
    const s = fakeServer();
    const { store, driver } = storeWithFakeDriver();
    registerBrowserTools(s as never, store);
    const open = await s.call("hypercrawl_browser_open", {});
    const sessionId = JSON.parse(textOf(open as never)).sessionId;
    await s.call("hypercrawl_browser_click", { sessionId, selector: "#go" });
    expect(driver.click).toHaveBeenCalledWith({ selector: "#go" });
  });

  it("screenshot returns an image block, not text", async () => {
    const s = fakeServer();
    const { store } = storeWithFakeDriver();
    registerBrowserTools(s as never, store);
    const open = await s.call("hypercrawl_browser_open", {});
    const sessionId = JSON.parse(textOf(open as never)).sessionId;
    const res = (await s.call("hypercrawl_browser_screenshot", { sessionId })) as never as {
      content: Array<{ type: string; mimeType?: string }>;
    };
    expect(res.content[0]!.type).toBe("image");
    expect(res.content[0]!.mimeType).toBe("image/png");
  });

  it("surfaces the max_sessions cap as a readable error", async () => {
    const s = fakeServer();
    const store = new BrowserSessionStore({
      open: async () => ({
        drivable: { page: {} as never, close: async () => {} },
        driver: { currentUrl: () => "https://x" } as never,
      }),
      maxSessions: 1,
    });
    registerBrowserTools(s as never, store);
    await s.call("hypercrawl_browser_open", {});
    const res = await s.call("hypercrawl_browser_open", {});
    expect(textOf(res as never)).toContain("max_sessions");
  });
});

describe("hypercrawl_browser_open authentication", () => {
  it("opens anonymously and says so when neither option is given", async () => {
    const srv = fakeServer();
    const { store, opened } = storeRecordingOpens();
    registerBrowserTools(srv as never, store);

    const res = await srv.call("hypercrawl_browser_open", {});

    expect(JSON.parse(textOf(res as never)).auth).toBe("none");
    expect(opened[0]!.storageState).toBeUndefined();
  });

  it("opens with an inline storageState and passes it to the context", async () => {
    const srv = fakeServer();
    const { store, opened } = storeRecordingOpens();
    registerBrowserTools(srv as never, store);

    const res = await srv.call("hypercrawl_browser_open", { storageState: SAVED });

    expect(JSON.parse(textOf(res as never)).auth).toBe("inline");
    expect(opened[0]!.storageState).toEqual(SAVED);
  });

  it("resolves a stored session by host", async () => {
    const srv = fakeServer();
    const { store, opened } = storeRecordingOpens();
    registerBrowserTools(srv as never, store, {
      resolveSession: async (d) => (d === "linkedin.com" ? SAVED : null),
    });

    const res = await srv.call("hypercrawl_browser_open", { authDomain: "linkedin.com" });

    expect(JSON.parse(textOf(res as never)).auth).toBe("session:linkedin.com");
    expect(opened[0]!.storageState).toEqual(SAVED);
  });

  it("inline storageState wins over authDomain", async () => {
    const srv = fakeServer();
    const { store, opened } = storeRecordingOpens();
    const resolveSession = vi.fn(async () => ({ cookies: [{ name: "other" }] }));
    registerBrowserTools(srv as never, store, { resolveSession });

    const res = await srv.call("hypercrawl_browser_open", {
      authDomain: "linkedin.com",
      storageState: SAVED,
    });

    expect(JSON.parse(textOf(res as never)).auth).toBe("inline");
    expect(opened[0]!.storageState).toEqual(SAVED);
    expect(resolveSession).not.toHaveBeenCalled();
  });

  it("refuses rather than opening anonymously when the host has no session", async () => {
    // The whole point: an anonymous context reads as an expired login, which
    // sends you to re-capture a session that was never the problem.
    const srv = fakeServer();
    const { store, opened } = storeRecordingOpens();
    registerBrowserTools(srv as never, store, { resolveSession: async () => null });

    const res = await srv.call("hypercrawl_browser_open", { authDomain: "linkedin.com" });

    expect(textOf(res as never)).toContain("no stored session");
    expect(opened).toHaveLength(0);
  });

  it("refuses an authDomain when no session store is wired", async () => {
    const srv = fakeServer();
    const { store, opened } = storeRecordingOpens();
    registerBrowserTools(srv as never, store);

    const res = await srv.call("hypercrawl_browser_open", { authDomain: "linkedin.com" });

    expect(textOf(res as never)).toContain("no session store wired");
    expect(opened).toHaveLength(0);
  });
});
