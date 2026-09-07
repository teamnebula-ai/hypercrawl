import path from "node:path";
import { chromium } from "playwright";
import { parseProxyUrl, type PlaywrightProxy } from "@hypercrawl/core";
import {
  startAuthenticatedProxyForwarder,
  type AuthenticatedProxyForwarder,
} from "./proxy-forwarder.js";

type Env = Record<string, string | undefined>;
type PersistentLaunchOptions = NonNullable<
  Parameters<typeof chromium.launchPersistentContext>[1]
>;

interface PersistentContextLike {
  on?(event: "dialog", listener: (dialog: { dismiss(): Promise<void> }) => Promise<void>): unknown;
  pages(): unknown[];
  newPage(): Promise<unknown>;
  close(): Promise<void>;
}

export interface PersistentBrowserConfig {
  profileDir: string;
  cdpHost: string;
  cdpPort: number;
  headless: boolean;
  display?: string;
  executablePath?: string;
  proxy?: PlaywrightProxy;
  proxyBypass?: string;
}

export interface PersistentBrowserDeps {
  launchPersistentContext?: (
    profileDir: string,
    options: PersistentLaunchOptions,
  ) => Promise<PersistentContextLike>;
  startAuthenticatedProxyForwarder?: (
    proxy: PlaywrightProxy,
  ) => Promise<AuthenticatedProxyForwarder>;
  waitForShutdown?: () => Promise<void>;
  log?: (message: string) => void;
}

function parsePort(raw: string | undefined): number {
  const value = raw?.trim() || "9224";
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      "HYPERCRAWL_BROWSER_CDP_PORT must be an integer between 1 and 65535",
    );
  }
  return port;
}

function parseHeadless(raw: string | undefined): boolean {
  const value = raw?.trim() || "0";
  if (value !== "0" && value !== "1") {
    throw new Error("HYPERCRAWL_BROWSER_HEADLESS must be 0 or 1");
  }
  return value === "1";
}

function hasStableProxySession(proxy: PlaywrightProxy): boolean {
  return (
    /(^|,)session-[A-Za-z0-9_-]+/.test(proxy.username ?? "") ||
    /(^|_)session-[A-Za-z0-9_-]+/.test(proxy.password ?? "")
  );
}

function parseProxyBypassDomains(raw: string | undefined): string | undefined {
  const domains = raw
    ?.split(",")
    .map((domain) => domain.trim().toLowerCase())
    .filter(Boolean);
  if (!domains?.length) return undefined;

  const domainPattern =
    /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
  if (domains.some((domain) => !domainPattern.test(domain))) {
    throw new Error(
      "HYPERCRAWL_BROWSER_PROXY_BYPASS_DOMAINS must contain comma-separated domain names",
    );
  }

  return [...new Set(domains)]
    .flatMap((domain) => [domain, `*.${domain}`])
    .join(",");
}

export function buildPersistentBrowserConfig(
  env: Env,
): PersistentBrowserConfig {
  if (env.HYPERCRAWL_BROWSER_CDP?.trim()) {
    throw new Error(
      "owned persistent-browser mode and HYPERCRAWL_BROWSER_CDP are mutually exclusive",
    );
  }

  const profileDir = env.HYPERCRAWL_BROWSER_PROFILE_DIR?.trim();
  if (!profileDir) {
    throw new Error("HYPERCRAWL_BROWSER_PROFILE_DIR is required");
  }
  if (!path.isAbsolute(profileDir)) {
    throw new Error("HYPERCRAWL_BROWSER_PROFILE_DIR must be an absolute path");
  }

  const cdpHost = env.HYPERCRAWL_BROWSER_CDP_HOST?.trim() || "127.0.0.1";
  if (!["127.0.0.1", "::1", "localhost"].includes(cdpHost.toLowerCase())) {
    throw new Error("HYPERCRAWL_BROWSER_CDP_HOST must be a loopback host");
  }

  const executablePath =
    env.HYPERCRAWL_BROWSER_EXECUTABLE_PATH?.trim() || undefined;
  if (executablePath && !path.isAbsolute(executablePath)) {
    throw new Error(
      "HYPERCRAWL_BROWSER_EXECUTABLE_PATH must be an absolute path",
    );
  }

  const proxyUrl = env.HYPERCRAWL_BROWSER_PROXY?.trim();
  const proxyBypass = parseProxyBypassDomains(
    env.HYPERCRAWL_BROWSER_PROXY_BYPASS_DOMAINS,
  );
  if (proxyBypass && !proxyUrl) {
    throw new Error(
      "HYPERCRAWL_BROWSER_PROXY_BYPASS_DOMAINS requires HYPERCRAWL_BROWSER_PROXY",
    );
  }
  let proxy: PlaywrightProxy | undefined;
  if (proxyUrl) {
    const proxySession = env.HYPERCRAWL_BROWSER_PROXY_SESSION?.trim();
    if (!proxySession) {
      throw new Error(
        "HYPERCRAWL_BROWSER_PROXY_SESSION is required with HYPERCRAWL_BROWSER_PROXY",
      );
    }
    proxy = parseProxyUrl(proxyUrl, proxySession, {} as NodeJS.ProcessEnv);
    if (!proxy) {
      throw new Error("HYPERCRAWL_BROWSER_PROXY must be a valid proxy URL");
    }
    const safeSession = proxySession
      .replace(/[^A-Za-z0-9_-]/g, "")
      .slice(0, 32);
    if (!safeSession || !hasStableProxySession(proxy)) {
      throw new Error(
        "HYPERCRAWL_BROWSER_PROXY must use authenticated session parameters so the configured proxy session pins one exit",
      );
    }
  }

  return {
    profileDir,
    cdpHost,
    cdpPort: parsePort(env.HYPERCRAWL_BROWSER_CDP_PORT),
    headless: parseHeadless(env.HYPERCRAWL_BROWSER_HEADLESS),
    ...(env.HYPERCRAWL_BROWSER_DISPLAY?.trim()
      ? { display: env.HYPERCRAWL_BROWSER_DISPLAY.trim() }
      : {}),
    ...(executablePath ? { executablePath } : {}),
    ...(proxy ? { proxy } : {}),
    ...(proxyBypass ? { proxyBypass } : {}),
  };
}

async function waitForProcessShutdown(): Promise<void> {
  await new Promise<void>((resolve) => {
    const done = (): void => {
      process.off("SIGTERM", done);
      process.off("SIGINT", done);
      resolve();
    };
    process.once("SIGTERM", done);
    process.once("SIGINT", done);
  });
}

export async function runPersistentBrowser(
  env: Env,
  deps: PersistentBrowserDeps = {},
): Promise<void> {
  const config = buildPersistentBrowserConfig(env);
  if (config.display) process.env.DISPLAY = config.display;

  const launch =
    deps.launchPersistentContext ??
    ((profileDir: string, options: PersistentLaunchOptions) =>
      chromium.launchPersistentContext(profileDir, options));
  const forwarder = config.proxy
    ? await (
        deps.startAuthenticatedProxyForwarder ??
        startAuthenticatedProxyForwarder
      )(config.proxy)
    : undefined;
  try {
    const context = await launch(config.profileDir, {
      headless: config.headless,
      args: [
        `--remote-debugging-address=${config.cdpHost}`,
        `--remote-debugging-port=${config.cdpPort}`,
      ],
      ...(config.executablePath
        ? { executablePath: config.executablePath }
        : {}),
      ...(forwarder
        ? {
            proxy: {
              ...forwarder.proxy,
              ...(config.proxyBypass ? { bypass: config.proxyBypass } : {}),
            },
          }
        : {}),
    });

    try {
      // CDP clients observe the same dialog. Another controller may dismiss
      // it first; that protocol race must not terminate the browser owner.
      context.on?.("dialog", async (dialog) => {
        await dialog.dismiss().catch(() => {});
      });
      if (context.pages().length === 0) await context.newPage();
      (deps.log ?? console.error)(
        `hypercrawl persistent browser ready: profile=${config.profileDir} ` +
          `cdp=${config.cdpHost}:${config.cdpPort} headless=${config.headless} ` +
          `proxy=${config.proxy ? "configured" : "none"}`,
      );
      await (deps.waitForShutdown ?? waitForProcessShutdown)();
    } finally {
      await context.close();
    }
  } finally {
    await forwarder?.close();
  }
}
