import { describe, it, expect, vi } from "vitest";
import { registerBrowserTools } from "./browser-tools.js";
import { BrowserSessionStore } from "./browser-sessions.js";
import type { PageDriver } from "@hypercrawl/agent";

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

// Typed as the real PageDriver rather than cast away, so adding a method to the
// interface is a compile error here until this fake gains it. The cast that used
// to stand in its place let `evaluate` be registered as a tool and called in a
// test while the fake had no such method, which surfaced only at runtime as
// "d.evaluate is not a function".
function storeWithFakeDriver() {
  const stub = () => vi.fn(async () => ({ ok: true, detail: "ok" }));
  const driver: PageDriver = {
    currentUrl: () => "https://example.com/",
    navigate: vi.fn(async () => ({ ok: true, detail: "navigated" })),
    click: vi.fn(async () => ({ ok: true, detail: "clicked" })),
    type: vi.fn(async () => ({ ok: true, detail: "typed" })),
    evaluate: vi.fn(async () => ({ ok: true, text: "42" })),
    upload: stub(),
    scroll: stub(),
    key: stub(),
    openTab: stub(),
    switchTab: stub(),
    select: stub(),
    download: stub(),
    closeTab: stub(),
    solveCaptcha: stub(),
    listTabs: vi.fn(async () => []),
    readPage: vi.fn(async () => ({ url: "https://example.com/", title: "", markdown: "", elements: [] })),
    screenshot: vi.fn(async () => "iVBORw0KGgo="),
  };
  const store = new BrowserSessionStore({
    open: async () => ({
      drivable: { page: {} as never, close: async () => {} },
      driver,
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

  it("evaluate is off unless a deployment opts in", async () => {
    // Running arbitrary script in a live authenticated session reads anything
    // the page can read and acts as the signed-in user. Like the upload root,
    // it is fail-closed: a version bump must not arm it on deployments that
    // never asked for it.
    const before = process.env.HYPERCRAWL_EVALUATE;
    delete process.env.HYPERCRAWL_EVALUATE;
    const off = fakeServer();
    registerBrowserTools(off as never, storeWithFakeDriver().store);
    expect(off.tools.has("hypercrawl_browser_evaluate")).toBe(false);

    process.env.HYPERCRAWL_EVALUATE = "1";
    const on = fakeServer();
    const { store, driver } = storeWithFakeDriver();
    registerBrowserTools(on as never, store);
    expect(on.tools.has("hypercrawl_browser_evaluate")).toBe(true);

    const { sessionId } = JSON.parse(
      textOf((await on.call("hypercrawl_browser_open", {})) as never),
    );
    await on.call("hypercrawl_browser_evaluate", {
      sessionId,
      script: "() => 42",
      arg: { a: 1 },
    });
    expect(driver.evaluate).toHaveBeenCalledWith({ script: "() => 42", arg: { a: 1 } });

    if (before === undefined) delete process.env.HYPERCRAWL_EVALUATE;
    else process.env.HYPERCRAWL_EVALUATE = before;
  });

  it("type passes clear through, so keystroke mode is reachable over MCP", async () => {
    // The driver has always had both paths: clear:true replaces the value in
    // one shot, clear:false sends real keystrokes. Only the schema omitted the
    // flag, which left keystroke mode unreachable from an MCP client.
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

  it("loads saved cookies before opening and navigating the browser", async () => {
    const s = fakeServer();
    const { store, driver } = storeWithFakeDriver();
    const open = vi.spyOn(store, "open");
    const storageState = {
      cookies: [{ name: "sid", value: "saved", domain: ".example.com", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" as const }],
      origins: [],
    };
    const resolve = vi.fn(async () => storageState);
    registerBrowserTools(s as never, store, resolve);

    await s.call("hypercrawl_browser_open", { url: "https://example.com/profile" });

    expect(resolve).toHaveBeenCalledWith("https://example.com/profile");
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ storageState }), "local");
    expect(driver.navigate).toHaveBeenCalledWith({ url: "https://example.com/profile", waitUntil: "domcontentloaded" });
    expect(resolve.mock.invocationCallOrder[0]).toBeLessThan(open.mock.invocationCallOrder[0]!);
    expect(open.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(driver.navigate).mock.invocationCallOrder[0]!,
    );
  });

  it("marks a stored session expired when the site shows a sign-in page", async () => {
    const s = fakeServer();
    const { store, driver } = storeWithFakeDriver();
    driver.currentUrl = () => "https://www.facebook.com/login.php";
    const markFailed = vi.fn(async () => 1);
    registerBrowserTools(s as never, store, undefined, () => "local", {
      resolveSession: async () => ({
        cookies: [
          { name: "c_user", value: "fixture-user", domain: ".facebook.com", path: "/" },
          { name: "xs", value: "fixture-secret", domain: ".facebook.com", path: "/" },
        ],
        origins: [],
      }),
      markFailed,
    });
    const text = textOf(await s.call("hypercrawl_browser_open", { url: "https://www.facebook.com/", authDomain: "facebook.com" }) as never);
    expect(JSON.parse(text)).toMatchObject({ expired: true, auth: "session:facebook.com" });
    expect(text).toMatch(/sign-in page/);
    expect(text).not.toContain("fixture-secret");
    expect(text).not.toContain("fixture-user");
    expect(markFailed).toHaveBeenCalledWith("facebook.com", "fixture-user");
  });

  it("closes a seeded session when its first navigation throws", async () => {
    const s = fakeServer();
    const { store, driver } = storeWithFakeDriver();
    vi.mocked(driver.navigate).mockRejectedValueOnce(new Error("navigation failed"));
    registerBrowserTools(s as never, store, async () => ({ cookies: [], origins: [] }));

    const res = await s.call("hypercrawl_browser_open", { url: "https://example.com/" });

    expect(textOf(res as never)).toContain("navigation failed");
    expect(store.list()).toHaveLength(0);
  });

  it("retries one refused tunnel on initial navigation without reopening or reseeding", async () => {
    const s = fakeServer();
    const { store, driver } = storeWithFakeDriver();
    const open = vi.spyOn(store, "open");
    const resolve = vi.fn(async () => ({ cookies: [], origins: [] }));
    let errorDocumentPending = true;
    vi.mocked(driver.navigate).mockImplementationOnce(async () => {
      setTimeout(() => { errorDocumentPending = false; }, 100);
      throw new Error("net::ERR_TUNNEL_CONNECTION_FAILED");
    }).mockImplementationOnce(async () => {
      if (errorDocumentPending) throw new Error("navigation interrupted by chrome-error://chromewebdata/");
      return { ok: true, detail: "navigated" };
    });
    registerBrowserTools(s as never, store, resolve);

    const result = await s.call("hypercrawl_browser_open", { url: "https://social.example/people" });

    expect(JSON.parse(textOf(result as never)).sessionId).toBeTypeOf("string");
    expect(driver.navigate).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(store.list()).toHaveLength(1);
  });

  describe("when the default IPRoyal exit fails", () => {
    const IPROYAL = "http://user:pass@geo.iproyal.com:12321";
    const TIMEOUT = 'page.goto: Timeout 30000ms exceeded.\nCall log:\n  - navigating to "https://jobs.example/apply"';

    function harness(env: Record<string, string>) {
      vi.unstubAllEnvs();
      vi.stubEnv("HYPERCRAWL_PROXY", env.HYPERCRAWL_PROXY ?? "");
      const s = fakeServer();
      const { store, driver } = storeWithFakeDriver();
      const open = vi.spyOn(store, "open");
      return { s, store, driver, open };
    }

    it("reopens direct for an ordinary site and says so", async () => {
      const { s, store, driver, open } = harness({ HYPERCRAWL_PROXY: IPROYAL });
      const storageState = { cookies: [], origins: [] };
      vi.mocked(driver.navigate).mockRejectedValueOnce(new Error(TIMEOUT));
      registerBrowserTools(s as never, store, async () => storageState);

      const result = JSON.parse(textOf((await s.call("hypercrawl_browser_open", { url: "https://jobs.example/apply" })) as never));

      expect(result.sessionId).toBeTypeOf("string");
      expect(result.egress).toBe("direct");
      expect(result.note).toMatch(/IPRoyal/);
      expect(open).toHaveBeenCalledTimes(2);
      expect(open.mock.calls[1]![0]).toMatchObject({ proxy: "", storageState });
      expect(store.list()).toHaveLength(1);
      vi.unstubAllEnvs();
    });

    it("keeps social hosts on IPRoyal and fails loudly", async () => {
      const { s, store, driver, open } = harness({ HYPERCRAWL_PROXY: IPROYAL });
      vi.mocked(driver.navigate).mockRejectedValue(new Error(TIMEOUT));
      registerBrowserTools(s as never, store);

      const result = textOf((await s.call("hypercrawl_browser_open", { url: "https://www.instagram.com/x" })) as never);

      expect(result).toContain("Timeout 30000ms");
      expect(open).toHaveBeenCalledTimes(1);
      expect(store.list()).toHaveLength(0);
      vi.unstubAllEnvs();
    });

    it("honours an explicit proxy instead of silently going direct", async () => {
      const { s, store, driver, open } = harness({ HYPERCRAWL_PROXY: IPROYAL });
      vi.mocked(driver.navigate).mockRejectedValue(new Error(TIMEOUT));
      registerBrowserTools(s as never, store);

      const result = textOf((await s.call("hypercrawl_browser_open", { url: "https://jobs.example/apply", proxy: IPROYAL })) as never);

      expect(result).toContain("Timeout 30000ms");
      expect(open).toHaveBeenCalledTimes(1);
      vi.unstubAllEnvs();
    });

    it("does not reroute a non-IPRoyal default proxy", async () => {
      const { s, store, driver, open } = harness({ HYPERCRAWL_PROXY: "http://u:p@proxy.example:8080" });
      vi.mocked(driver.navigate).mockRejectedValue(new Error(TIMEOUT));
      registerBrowserTools(s as never, store);

      const result = textOf((await s.call("hypercrawl_browser_open", { url: "https://jobs.example/apply" })) as never);

      expect(result).toContain("Timeout 30000ms");
      expect(open).toHaveBeenCalledTimes(1);
      vi.unstubAllEnvs();
    });

    it("does not reroute a site error that a proxy cannot cause", async () => {
      const { s, store, driver, open } = harness({ HYPERCRAWL_PROXY: IPROYAL });
      vi.mocked(driver.navigate).mockRejectedValue(new Error("net::ERR_NAME_NOT_RESOLVED"));
      registerBrowserTools(s as never, store);

      const result = textOf((await s.call("hypercrawl_browser_open", { url: "https://jobs.example/apply" })) as never);

      expect(result).toContain("ERR_NAME_NOT_RESOLVED");
      expect(open).toHaveBeenCalledTimes(1);
      vi.unstubAllEnvs();
    });
  });

  it("closes the initial browser after the bounded tunnel retry also fails", async () => {
    const s = fakeServer();
    const { store, driver } = storeWithFakeDriver();
    vi.mocked(driver.navigate).mockRejectedValue(new Error("net::ERR_TUNNEL_CONNECTION_FAILED"));
    registerBrowserTools(s as never, store);

    const result = await s.call("hypercrawl_browser_open", { url: "https://social.example/people" });

    expect(textOf(result as never)).toContain("ERR_TUNNEL_CONNECTION_FAILED");
    expect(driver.navigate).toHaveBeenCalledTimes(2);
    expect(store.list()).toHaveLength(0);
  });

  it("retries navigation on the existing session and keeps it after final failure", async () => {
    const s = fakeServer();
    const { store, driver } = storeWithFakeDriver();
    registerBrowserTools(s as never, store);
    const { sessionId } = JSON.parse(textOf((await s.call("hypercrawl_browser_open", {})) as never));
    vi.mocked(driver.navigate).mockRejectedValue(new Error("net::ERR_PROXY_CONNECTION_FAILED"));

    await expect(s.call("hypercrawl_browser_navigate", {
      sessionId, url: "https://social.example/people", waitUntil: "domcontentloaded",
    })).rejects.toThrow("ERR_PROXY_CONNECTION_FAILED");
    expect(driver.navigate).toHaveBeenCalledTimes(2);
    expect(driver.navigate).toHaveBeenNthCalledWith(2, {
      url: "https://social.example/people", waitUntil: "domcontentloaded",
    });
    expect(store.list()).toHaveLength(1);
  });

  it.each([
    ["https://social.example/people", "HTTP 403 Forbidden"],
    ["https://social.example/checkpoint", "authentication checkpoint"],
    ["https://social.example/people", "navigation TimeoutError"],
    ["https://records.gov/search", "net::ERR_TUNNEL_CONNECTION_FAILED"],
    ["file:///tmp/report.html", "net::ERR_TUNNEL_CONNECTION_FAILED"],
  ])("does not retry target/auth errors or bypass routes: %s / %s", async (url, error) => {
    const s = fakeServer();
    const { store, driver } = storeWithFakeDriver();
    vi.mocked(driver.navigate).mockRejectedValue(new Error(error));
    registerBrowserTools(s as never, store);

    const result = await s.call("hypercrawl_browser_open", { url });

    expect(textOf(result as never)).toContain(error);
    expect(driver.navigate).toHaveBeenCalledTimes(1);
    expect(store.list()).toHaveLength(0);
  });

  it("does not replay a click or a type-and-submit when its action hits a tunnel error", async () => {
    const s = fakeServer();
    const { store, driver } = storeWithFakeDriver();
    registerBrowserTools(s as never, store);
    const { sessionId } = JSON.parse(textOf((await s.call("hypercrawl_browser_open", {})) as never));
    vi.mocked(driver.click).mockRejectedValue(new Error("net::ERR_TUNNEL_CONNECTION_FAILED"));
    vi.mocked(driver.type).mockRejectedValue(new Error("net::ERR_TUNNEL_CONNECTION_FAILED"));

    await expect(s.call("hypercrawl_browser_click", { sessionId, selector: "#submit" }))
      .rejects.toThrow("ERR_TUNNEL_CONNECTION_FAILED");
    await expect(s.call("hypercrawl_browser_type", { sessionId, selector: "#password", text: "fixture", submit: true }))
      .rejects.toThrow("ERR_TUNNEL_CONNECTION_FAILED");
    expect(driver.click).toHaveBeenCalledTimes(1);
    expect(driver.type).toHaveBeenCalledTimes(1);
  });

  it("keeps browser sessions inside their request tenant", async () => {
    const s = fakeServer();
    const { store } = storeWithFakeDriver();
    let tenant = "a";
    registerBrowserTools(s as never, store, undefined, () => tenant);
    const { sessionId } = JSON.parse(textOf((await s.call("hypercrawl_browser_open", {})) as never));

    tenant = "b";
    expect(JSON.parse(textOf((await s.call("hypercrawl_browser_list", {})) as never))).toEqual([]);
    expect(textOf((await s.call("hypercrawl_browser_click", { sessionId, selector: "#go" })) as never))
      .toContain("no open browser session");
    expect(textOf((await s.call("hypercrawl_browser_close", { sessionId })) as never))
      .toContain("no open browser session");

    tenant = "a";
    expect(JSON.parse(textOf((await s.call("hypercrawl_browser_list", {})) as never))).toHaveLength(1);
    expect(textOf((await s.call("hypercrawl_browser_close", { sessionId })) as never))
      .toContain("closed");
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

  it("an act step reports the pacing mode and reason the driver chose for it", async () => {
    const s = fakeServer();
    const { store, driver } = storeWithFakeDriver();
    let actions = 0;
    const last = { mode: "light" as const, reason: "account-bound page", action: "click" as const, host: "example.com", commit: false };
    (driver as { pacing?: unknown }).pacing = {
      setting: "auto",
      get last() { return actions ? last : undefined; },
      get actions() { return actions; },
      counts: { off: 0, light: 1, full: 0 },
      noteFriction: () => {},
      friction: () => [],
    };
    driver.click = vi.fn(async () => { actions++; return { ok: true, detail: "clicked" }; });
    registerBrowserTools(s as never, store);
    const sessionId = JSON.parse(textOf((await s.call("hypercrawl_browser_open", {})) as never)).sessionId;
    const clicked = JSON.parse(textOf((await s.call("hypercrawl_browser_click", { sessionId, selector: "#go" })) as never));
    expect(clicked).toMatchObject({ ok: true, detail: "clicked", pacing: { mode: "light", reason: "account-bound page" } });
    // A step the pacer did not decide (navigation) carries no stale decision.
    const nav = JSON.parse(textOf((await s.call("hypercrawl_browser_navigate", { sessionId, url: "https://example.com/b" })) as never));
    expect(nav.pacing).toBeUndefined();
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

describe("LinkedIn browser session boundary", () => {
  it("requires a configured tenant profile for LinkedIn and rejects imported state", async () => {
    const s = fakeServer(); const { store } = storeWithFakeDriver();
    const open = vi.spyOn(store, "open"); const resolveSession = vi.fn();
    registerBrowserTools(s as never, store, undefined, () => "local", { resolveSession });
    for (const args of [
      { url: "https://www.linkedin.com/feed/" }, { authDomain: "linkedin.com" },
      { url: "https://example.test/", storageState: { cookies: [{ domain: ".linkedin.com", value: "fixture" }], origins: [] } },
    ]) expect(textOf(await s.call("hypercrawl_browser_open", args))).toMatch(/current Chrome profile|LinkedIn server profiles are not configured/);
    expect(open).not.toHaveBeenCalled(); expect(resolveSession).not.toHaveBeenCalled();
  });
  it("cannot navigate, open a tab, or download LinkedIn from an unrelated session", async () => {
    const s = fakeServer(); const { store, driver } = storeWithFakeDriver();
    registerBrowserTools(s as never, store);
    const sessionId = JSON.parse(textOf(await s.call("hypercrawl_browser_open", {}))).sessionId;
    for (const name of ["hypercrawl_browser_navigate", "hypercrawl_browser_tab_open", "hypercrawl_browser_download"])
      expect(textOf(await s.call(name, { sessionId, url: "https://www.linkedin.com/feed/" }))).toContain("current Chrome profile");
    expect(driver.navigate).not.toHaveBeenCalled(); expect(driver.openTab).not.toHaveBeenCalled(); expect(driver.download).not.toHaveBeenCalled();
    await store.dispose();
  });
});
