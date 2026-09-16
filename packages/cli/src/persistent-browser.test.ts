import { describe, expect, it, vi } from "vitest";
import {
  buildPersistentBrowserConfig,
  runPersistentBrowser,
} from "./persistent-browser.js";

const BASE_ENV = {
  HYPERCRAWL_BROWSER_PROFILE_DIR: "/var/lib/example-co-linkedin/profile",
};

describe("buildPersistentBrowserConfig", () => {
  it("uses loopback CDP and headful mode by default", () => {
    expect(buildPersistentBrowserConfig(BASE_ENV)).toEqual({
      profileDir: "/var/lib/example-co-linkedin/profile",
      cdpHost: "127.0.0.1",
      cdpPort: 9224,
      headless: false,
    });
  });

  it("accepts an executable, display, and explicit headless mode", () => {
    expect(
      buildPersistentBrowserConfig({
        ...BASE_ENV,
        HYPERCRAWL_BROWSER_EXECUTABLE_PATH: "/usr/bin/chromium",
        HYPERCRAWL_BROWSER_DISPLAY: ":92",
        HYPERCRAWL_BROWSER_HEADLESS: "1",
      }),
    ).toMatchObject({
      executablePath: "/usr/bin/chromium",
      display: ":92",
      headless: true,
    });
  });

  it("requires an absolute profile path", () => {
    expect(() => buildPersistentBrowserConfig({})).toThrow(/PROFILE_DIR/);
    expect(() =>
      buildPersistentBrowserConfig({
        HYPERCRAWL_BROWSER_PROFILE_DIR: "relative/profile",
      }),
    ).toThrow(/absolute/);
  });

  it("rejects non-loopback hosts and invalid ports", () => {
    expect(() =>
      buildPersistentBrowserConfig({
        ...BASE_ENV,
        HYPERCRAWL_BROWSER_CDP_HOST: "0.0.0.0",
      }),
    ).toThrow(/loopback/);
    for (const port of ["0", "65536", "abc", "22.5"]) {
      expect(() =>
        buildPersistentBrowserConfig({
          ...BASE_ENV,
          HYPERCRAWL_BROWSER_CDP_PORT: port,
        }),
      ).toThrow(/CDP_PORT/);
    }
  });

  it("rejects simultaneous owned-browser and external-CDP modes", () => {
    expect(() =>
      buildPersistentBrowserConfig({
        ...BASE_ENV,
        HYPERCRAWL_BROWSER_CDP: "http://127.0.0.1:9224",
      }),
    ).toThrow(/mutually exclusive/);
  });

  it("requires and applies one stable proxy session", () => {
    const proxyUrl =
      "http://groups-RESIDENTIAL,country-US:pw@proxy.example:8000";
    expect(() =>
      buildPersistentBrowserConfig({
        ...BASE_ENV,
        HYPERCRAWL_BROWSER_PROXY: proxyUrl,
      }),
    ).toThrow(/PROXY_SESSION/);

    expect(
      buildPersistentBrowserConfig({
        ...BASE_ENV,
        HYPERCRAWL_BROWSER_PROXY: proxyUrl,
        HYPERCRAWL_BROWSER_PROXY_SESSION: "r2h-linkedin",
      }).proxy,
    ).toEqual({
      server: "http://proxy.example:8000",
      username: "groups-RESIDENTIAL,country-US,session-r2h-linkedin",
      password: "pw",
    });
  });

  it("accepts an explicit domain list that bypasses the browser proxy", () => {
    expect(
      buildPersistentBrowserConfig({
        ...BASE_ENV,
        HYPERCRAWL_BROWSER_PROXY:
          "http://groups-RESIDENTIAL,country-US:pw@proxy.example:8000",
        HYPERCRAWL_BROWSER_PROXY_SESSION: "r2h-linkedin",
        HYPERCRAWL_BROWSER_PROXY_BYPASS_DOMAINS: " linkedin.com ",
      }).proxyBypass,
    ).toBe("linkedin.com,*.linkedin.com");
  });

  it("rejects proxy bypass domains without a proxy", () => {
    expect(() =>
      buildPersistentBrowserConfig({
        ...BASE_ENV,
        HYPERCRAWL_BROWSER_PROXY_BYPASS_DOMAINS: "linkedin.com",
      }),
    ).toThrow(/requires HYPERCRAWL_BROWSER_PROXY/);
  });

  it("rejects non-domain proxy bypass patterns", () => {
    expect(() =>
      buildPersistentBrowserConfig({
        ...BASE_ENV,
        HYPERCRAWL_BROWSER_PROXY:
          "http://groups-RESIDENTIAL,country-US:pw@proxy.example:8000",
        HYPERCRAWL_BROWSER_PROXY_SESSION: "r2h-linkedin",
        HYPERCRAWL_BROWSER_PROXY_BYPASS_DOMAINS: "https://linkedin.com/*",
      }),
    ).toThrow(/comma-separated domain names/);
  });

  it("accepts IPRoyal's password-based sticky session", () => {
    expect(
      buildPersistentBrowserConfig({
        ...BASE_ENV,
        HYPERCRAWL_BROWSER_PROXY:
          "http://proxy-user:proxy-password_country-us@geo.iproyal.com:12321",
        HYPERCRAWL_BROWSER_PROXY_SESSION: "r2h-linkedin",
      }).proxy,
    ).toEqual({
      server: "http://geo.iproyal.com:12321",
      username: "proxy-user",
      password: "proxy-password_country-us_session-r2h-linkedin",
    });
  });

  it("accepts an existing IPRoyal session instead of repinning it", () => {
    expect(
      buildPersistentBrowserConfig({
        ...BASE_ENV,
        HYPERCRAWL_BROWSER_PROXY:
          "http://proxy-user:proxy-password_country-us_session-providersticky@geo.iproyal.com:12321",
        HYPERCRAWL_BROWSER_PROXY_SESSION: "r2h-linkedin",
      }).proxy,
    ).toEqual({
      server: "http://geo.iproyal.com:12321",
      username: "proxy-user",
      password: "proxy-password_country-us_session-providersticky",
    });
  });

  it("fills an IPRoyal session placeholder before validation", () => {
    expect(
      buildPersistentBrowserConfig({
        ...BASE_ENV,
        HYPERCRAWL_BROWSER_PROXY:
          "http://proxy-user:proxy-password_country-us_session-{session}_lifetime-120@geo.iproyal.com:12321",
        HYPERCRAWL_BROWSER_PROXY_SESSION: "r2h-linkedin",
      }).proxy,
    ).toEqual({
      server: "http://geo.iproyal.com:12321",
      username: "proxy-user",
      password: "proxy-password_country-us_session-r2h-linkedin_lifetime-120",
    });
  });

  it("rejects malformed proxy configuration", () => {
    expect(() =>
      buildPersistentBrowserConfig({
        ...BASE_ENV,
        HYPERCRAWL_BROWSER_PROXY: "not-a-url",
        HYPERCRAWL_BROWSER_PROXY_SESSION: "r2h-linkedin",
      }),
    ).toThrow(/valid proxy URL/);
  });
});

describe("runPersistentBrowser", () => {
  it("absorbs dialog dismissal races with attached clients", async () => {
    const listeners = new Map<string, (dialog: { dismiss(): Promise<void> }) => Promise<void>>();
    const dismiss = vi.fn(async () => { throw new Error("No dialog is showing"); });
    await runPersistentBrowser(BASE_ENV, {
      launchPersistentContext: async () => ({
        pages: () => [{}], newPage: async () => ({}), close: async () => {},
        on: (name: string, fn: (dialog: { dismiss(): Promise<void> }) => Promise<void>) => { listeners.set(name, fn); },
      }),
      waitForShutdown: async () => {
        expect(listeners.has("dialog")).toBe(true);
        await listeners.get("dialog")!({ dismiss });
      },
      log: () => {},
    });
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it("keeps one blank tab and closes the persistent context on shutdown", async () => {
    const close = vi.fn(async () => {});
    const newPage = vi.fn(async () => ({ goto: vi.fn(async () => {}) }));
    const context = { pages: () => [], newPage, close };
    const launchPersistentContext = vi.fn(async () => context);
    const log = vi.fn();

    await runPersistentBrowser(BASE_ENV, {
      launchPersistentContext,
      waitForShutdown: async () => {},
      log,
    });

    expect(launchPersistentContext).toHaveBeenCalledWith(
      "/var/lib/example-co-linkedin/profile",
      expect.objectContaining({
        headless: false,
        args: expect.arrayContaining([
          "--remote-debugging-address=127.0.0.1",
          "--remote-debugging-port=9224",
        ]),
      }),
    );
    expect(newPage).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(JSON.stringify(log.mock.calls)).not.toContain("proxy.example");
    expect(JSON.stringify(log.mock.calls)).not.toContain("pw");
  });

  it("does not open a second tab when the context already has one", async () => {
    const close = vi.fn(async () => {});
    const newPage = vi.fn(async () => ({}));

    await runPersistentBrowser(BASE_ENV, {
      launchPersistentContext: async () => ({
        pages: () => [{}],
        newPage,
        close,
      }),
      waitForShutdown: async () => {},
    });

    expect(newPage).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it("gives Chromium an unauthenticated loopback proxy for CDP reuse", async () => {
    const contextClose = vi.fn(async () => {});
    const forwarderClose = vi.fn(async () => {});
    const launchPersistentContext = vi.fn(async () => ({
      pages: () => [{}],
      newPage: vi.fn(async () => ({})),
      close: contextClose,
    }));
    const startAuthenticatedProxyForwarder = vi.fn(async () => ({
      proxy: { server: "http://127.0.0.1:43123" },
      close: forwarderClose,
    }));

    await runPersistentBrowser(
      {
        ...BASE_ENV,
        HYPERCRAWL_BROWSER_PROXY:
          "http://groups-RESIDENTIAL,country-US:pw@proxy.example:8000",
        HYPERCRAWL_BROWSER_PROXY_SESSION: "r2h-linkedin",
        HYPERCRAWL_BROWSER_PROXY_BYPASS_DOMAINS: "linkedin.com",
      },
      {
        launchPersistentContext,
        startAuthenticatedProxyForwarder,
        waitForShutdown: async () => {},
      },
    );

    expect(startAuthenticatedProxyForwarder).toHaveBeenCalledWith({
      server: "http://proxy.example:8000",
      username: "groups-RESIDENTIAL,country-US,session-r2h-linkedin",
      password: "pw",
    });
    expect(launchPersistentContext).toHaveBeenCalledWith(
      "/var/lib/example-co-linkedin/profile",
      expect.objectContaining({
        proxy: {
          server: "http://127.0.0.1:43123",
          bypass: "linkedin.com,*.linkedin.com",
        },
      }),
    );
    expect(contextClose).toHaveBeenCalledOnce();
    expect(forwarderClose).toHaveBeenCalledOnce();
  });
});
