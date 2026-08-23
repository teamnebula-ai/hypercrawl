import type {
  PlatformProvider,
  PlatformRequest,
  PlatformContext,
  PlatformResult,
} from "./types.js";
import { linkedinProvider } from "./providers/linkedin.js";
import { beehiivProvider } from "./providers/beehiiv.js";
import { redditProvider } from "./providers/reddit.js";
import { lumaProvider } from "./providers/luma.js";
import { tiktokProvider } from "./providers/tiktok.js";
import { instagramProvider } from "./providers/instagram.js";
import { xProvider } from "./providers/x.js";
import { facebookProvider } from "./providers/facebook.js";

/**
 * The default provider list. Populated as providers land (linkedin, beehiiv,
 * reddit). Every resolver takes an optional override so tests inject fakes
 * without mutating module state.
 */
export const PROVIDERS: PlatformProvider[] = [
  linkedinProvider,
  beehiivProvider,
  redditProvider,
  lumaProvider,
  tiktokProvider,
  instagramProvider,
  xProvider,
  facebookProvider,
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
 * ASKS THE PROVIDER which capability the URL means, via the optional
 * `capabilityForUrl`. `capabilities[0]` is only a guess about what a URL is,
 * and for a provider that routes by URL shape the guess is wrong: LinkedIn
 * leads with "profile", so a /company/<slug> URL was asked for "profile",
 * failed its own route guard, and (because linkedin shortCircuits) HARD FAILED
 * with no rung left to fall back to.
 *
 * Providers that omit the method keep the old behavior: their first declared
 * capability is a provider's default entry point for a bare URL, which is right
 * when one capability covers every URL they serve (beehiiv ["posts"], reddit
 * leading with "posts"). Capability order stays load-bearing for those.
 */
export async function platformFetchDefault(
  url: string,
  ctx: PlatformContext,
  providers: PlatformProvider[] = PROVIDERS,
): Promise<PlatformResult | null> {
  const provider = resolveProviderByUrl(url, providers);
  if (!provider) return null;
  const capability = provider.capabilityForUrl
    ? provider.capabilityForUrl(url)
    : provider.capabilities[0];
  if (!capability) return null;
  return provider.fetch({ capability, url }, ctx);
}

/**
 * HTML-only adapter for core/escalate.ts, whose injected `specialistFetch` dep
 * is typed `(url) => Promise<string | null>`. Keeping that shape is what stops
 * @hypercrawl/core from ever importing @hypercrawl/platforms (no cycle).
 *
 * Delegates to platformFetchDefault so the capability-for-a-URL rule lives in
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
