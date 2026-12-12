/**
 * Which way a platform read goes. Reads go direct (the free, logged-out route);
 * posting and logins never ask. A caller that needs the protected route can
 * supply its own ReadRouter.
 */

import { xProvider, type ReadAsk, type ReadOutcome, type ReadRoute } from "@hypercrawl/platforms";
import { buildDirectRenderHtml } from "./browser-capture.js";

type Env = Record<string, string | undefined>;

const HISTORY = 20;

export interface ReadRouter {
  routeRead(ask: ReadAsk): Promise<ReadRoute>;
  onRead(outcome: ReadOutcome): void;
}

export function createReadRouter(deps: {
  tenant: () => string;
  log?: (line: Record<string, unknown>) => void;
}): ReadRouter {
  const log = deps.log ?? ((line) => console.error(`[hypercrawl:read] ${JSON.stringify(line)}`));
  const history = new Map<string, boolean[]>();
  return {
    async routeRead(ask) {
      const route: ReadRoute = "direct";
      log({ event: "route", tenant: deps.tenant(), ...ask, route, decidedBy: "default" });
      return route;
    },
    onRead(outcome) {
      if (outcome.route === "direct") {
        const outcomes = history.get(outcome.platform) ?? [];
        outcomes.push(outcome.records > 0);
        history.set(outcome.platform, outcomes.slice(-HISTORY));
      }
      log({ event: "read", tenant: deps.tenant(), ...outcome });
    },
  };
}

/** Spread into a read's context. Leave out to stay on the account. */
export interface ReadRouting extends ReadRouter {
  directRenderHtml: (navigateUrl: string) => Promise<string | null>;
}

export function buildReadRouting(_env: Env, tenant: () => string): ReadRouting {
  return {
    ...createReadRouter({ tenant }),
    directRenderHtml: buildDirectRenderHtml(),
  };
}

/** Keep X pages off the ladder's metered rung: "" beats HYPERCRAWL_RESIDENTIAL_PROXY. */
export function ladderOverrides(url: string): { residentialProxy?: string } {
  return xProvider.matches(url) ? { residentialProxy: "" } : {};
}

/**
 * An X crawl stays on the routed read: the ladder's other rungs would spend proxy
 * data or put a saved login on the wrong address. Actions drive a real page, so a
 * caller who passes them keeps the ladder.
 */
export function staysOnRoutedRead(url: string, opts?: { actions?: unknown[] }): boolean {
  return xProvider.matches(url) && !opts?.actions?.length;
}

export const X_PAGE_REFUSED =
  "this X page could not be read logged out, and signed-in reads only run through the X reader";
