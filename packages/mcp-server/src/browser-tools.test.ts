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
    type: vi.fn(async () => ({ ok: true, detail: "typed" })),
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

  it("type passes clear through, so keystroke mode is reachable over MCP", async () => {
    // The driver has always had both paths: clear:true replaces the value in
    // one shot, clear:false sends real keystrokes. Only the schema omitted the
    // flag, which left every contenteditable that ignores a value replacement
    // unreachable from MCP. LinkedIn's article title is one of them.
    const s = fakeServer();
    const { store, driver } = storeWithFakeDriver();
    registerBrowserTools(s as never, store);
    const { sessionId } = JSON.parse(
      textOf((await s.call("hypercrawl_browser_open", {})) as never),
    );

    await s.call("hypercrawl_browser_type", {
      sessionId,
      ref: "e1",
      text: "a title",
      clear: false,
    });
    expect(driver.type).toHaveBeenCalledWith(
      expect.objectContaining({ text: "a title", clear: false }),
    );

    await s.call("hypercrawl_browser_type", { sessionId, ref: "e1", text: "b" });
    expect(driver.type).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ clear: expect.anything() }),
    );

    // The handler forwards whatever it is handed, so the call above passes with
    // or without the schema change. What actually decides whether a caller can
    // reach keystroke mode is the declared input schema, so assert on that.
    const config = s.tools.get("hypercrawl_browser_type")!.config as {
      inputSchema: Record<string, unknown>;
    };
    expect(Object.keys(config.inputSchema)).toContain("clear");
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
