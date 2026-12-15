/** HTTPS delivery pinned to caller-vetted DNS answers under one deadline. */
import { createRequire } from "node:module";
import type * as Undici from "undici";
import type { LookupFunction } from "node:net";
import type { ResolvedWebhookAddress } from "./webhook-url-guard.js";

// undici is required on first delivery, not at import: it is ~110 modules and most
// processes that import the registry never deliver a webhook. The literal require() keeps
// a bundled (CommonJS) build bundling it; the ESM sources resolve it from this file.
let undiciMod: typeof Undici | undefined;
function undici(): typeof Undici {
  undiciMod ??= (typeof require === "function" ? require("undici") : createRequire(import.meta.url)("undici")) as typeof Undici;
  return undiciMod;
}
const undiciFetch = ((...args: Parameters<typeof Undici.fetch>) => undici().fetch(...args)) as typeof Undici.fetch;

export interface DeliveryResponse {
  status: number;
  body?: { cancel(): Promise<void> } | null;
}

export type DeliveryFetch = (
  url: string,
  init: {
    method: "POST";
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
    redirect: "error";
    addresses: ResolvedWebhookAddress[];
  },
) => Promise<DeliveryResponse>;

interface PinnedAgent { close(): Promise<void>; }
type PinnedAgentFactory = (target: ResolvedWebhookAddress) => PinnedAgent;
type PinnedFetchImpl = (
  url: string,
  init: Record<string, unknown>,
) => Promise<DeliveryResponse>;

/** Return the pinned answer without performing another DNS lookup. */
export function createPinnedLookup(target: ResolvedWebhookAddress): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all) callback(null, [target]);
    else callback(null, target.address, target.family);
  };
}

/** Keep hostname/SNI while trying vetted addresses under the caller's signal. */
export function createPinnedDeliveryFetch(
  fetchImpl: PinnedFetchImpl = undiciFetch as unknown as PinnedFetchImpl,
  createAgent: PinnedAgentFactory = (target) => new (undici().Agent)({
    connect: { lookup: createPinnedLookup(target) },
  }),
): DeliveryFetch {
  return async (url, init) => {
    if (new URL(url).protocol !== "https:")
      throw new Error("webhook delivery requires HTTPS");
    const { addresses, ...request } = init;
    if (addresses.length === 0)
      throw new Error("webhook delivery has no vetted address");
    let lastError: unknown;
    for (const target of addresses) {
      init.signal.throwIfAborted();
      const agent = createAgent(target);
      let response: DeliveryResponse;
      try {
        response = await fetchImpl(url, {
          ...request,
          redirect: "error",
          dispatcher: agent,
        });
      } catch (error) {
        try { await agent.close(); }
        catch (closeError) {
          throw new AggregateError([error, closeError], "webhook request and agent cleanup failed");
        }
        lastError = error;
        if (init.signal.aborted) throw error;
        continue;
      }
      const body = response.body;
      // Expose the acknowledged status before cleanup, including bodyless 204s.
      // The caller cancels this wrapper under its deadline and can persist success
      // even when closing the agent fails.
      let cancelled: Promise<void> | undefined;
      return {
        status: response.status,
        body: {
          cancel: () => cancelled ??= (async () => {
            try { await body?.cancel(); }
            catch (error) {
              try { await agent.close(); }
              catch (closeError) {
                throw new AggregateError([error, closeError], "webhook cancellation and agent cleanup failed");
              }
              throw error;
            }
            await agent.close();
          })(),
        },
      };
    }
    throw lastError ?? new Error("webhook delivery failed for every vetted address");
  };
}

export const pinnedDeliveryFetch: DeliveryFetch = createPinnedDeliveryFetch();
