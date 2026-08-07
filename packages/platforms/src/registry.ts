import type {
  PlatformProvider,
  PlatformRequest,
  PlatformContext,
  PlatformResult,
} from "./types.js";
import { linkedinProvider } from "./providers/linkedin.js";
import { beehiivProvider } from "./providers/beehiiv.js";
import { redditProvider } from "./providers/reddit.js";

/**
 * The default provider list. Populated as providers land (linkedin, beehiiv,
 * reddit). Every resolver takes an optional override so tests inject fakes
 * without mutating module state.
 */
export const PROVIDERS: PlatformProvider[] = [
  linkedinProvider,
  beehiivProvider,
  redditProvider,
];

/** The provider that handles this URL's domain, or null. Never throws. */
export function resolveProviderByUrl(
  url: string,
  providers: PlatformProvider[] = PROVIDERS,
): PlatformProvider | null {
  return providers.find((p) => p.matches(url)) ?? null;
}

/** The provider with this id, or null. */
export function resolveProviderById(
  id: string,
  providers: PlatformProvider[] = PROVIDERS,
): PlatformProvider | null {
  return providers.find((p) => p.id === id) ?? null;
}

/**
 * Route a request to its provider. Resolution order: explicit `url` first
 * (preserving the acquire() ladder's URL-addressed behavior), then
 * `input.platform` for direct addressing.
 *
 * Returns null when no provider matches OR the matched provider does not
 * declare the requested capability — both are INAPPLICABLE, so the caller
 * skips rather than fails. A provider's own transient errors propagate.
 */
export async function platformFetch(
  req: PlatformRequest,
  ctx: PlatformContext,
  providers: PlatformProvider[] = PROVIDERS,
): Promise<PlatformResult | null> {
  const provider = req.url
    ? resolveProviderByUrl(req.url, providers)
    : typeof req.input?.platform === "string"
      ? resolveProviderById(req.input.platform, providers)
      : null;

  if (!provider) return null;
  if (!provider.capabilities.includes(req.capability)) return null;
  return provider.fetch(req, ctx);
}

/**
 * Structured URL-addressed fetch for the acquire ladder's rung 6.
 *
 * Uses the provider's OWN first declared capability rather than a fixed one:
 * providers differ (linkedin leads with "profile", beehiiv with "posts"), and
 * a hardcoded capability makes every provider that does not declare it silently
 * unreachable by URL. Capability order is therefore load-bearing — the first
 * entry is a provider's default entry point for a bare URL.
 */
export async function platformFetchDefault(
  url: string,
  ctx: PlatformContext,
  providers: PlatformProvider[] = PROVIDERS,
): Promise<PlatformResult | null> {
  const provider = resolveProviderByUrl(url, providers);
  if (!provider) return null;
  const capability = provider.capabilities[0];
  if (!capability) return null;
  return provider.fetch({ capability, url }, ctx);
}

/**
 * HTML-only adapter for core/escalate.ts, whose injected `specialistFetch` dep
 * is typed `(url) => Promise<string | null>`. Keeping that shape is what stops
 * @hypercrawl/core from ever importing @hypercrawl/platforms (no cycle).
 *
 * Delegates to platformFetchDefault so the `capabilities[0]` rule lives in
 * exactly one place.
 */
export async function platformFetchHtml(
  url: string,
  ctx: PlatformContext,
  providers: PlatformProvider[] = PROVIDERS,
): Promise<string | null> {
  const r = await platformFetchDefault(url, ctx, providers);
  return r?.html ?? null;
}
