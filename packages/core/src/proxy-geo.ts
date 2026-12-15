/**
 * Geo-pinned residential exits, provider-neutral.
 *
 * Operators already write a sticky exit as a template with `{session}`; the same
 * template may carry `{country}`, `{region}` and `{city}` wherever their provider expects
 * them (username tokens, host or port). Nothing here names a provider: the operator's
 * template says where each part goes, and `HYPERCRAWL_PROXY_GEO_CASE` says how a
 * multi-word value is spelled. Filling is all-or-nothing: a template that needs a part
 * the caller did not give is an error, never a URL with a literal `{city}` in it (which
 * a provider would reject or silently ignore, sending the account out of a random city).
 */

/** Where an exit should be: any part optional. */
export interface ProxyGeo {
  country?: string;
  region?: string;
  city?: string;
}

export type ProxyGeoPart = keyof ProxyGeo;

/** How a geo value is spelled in the exit URL. */
export type ProxyGeoCase = "lower-alnum" | "lower-underscore" | "lower-dash";

/** A template needs a geo part the caller did not give; maps to a 400 at the edges. */
export class ProxyGeoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProxyGeoError";
  }
}

const GEO_PLACEHOLDER = /\{(country|region|city)\}/g;

/** The geo parts a template asks for, in order of first appearance, without repeats. */
export function proxyTemplateGeoParts(url: string): ProxyGeoPart[] {
  const out: ProxyGeoPart[] = [];
  for (const m of url.matchAll(GEO_PLACEHOLDER)) {
    const part = m[1] as ProxyGeoPart;
    if (!out.includes(part)) out.push(part);
  }
  return out;
}

/** Every `{name}` placeholder still in a URL (a resolved exit must have none). */
export function unfilledProxyPlaceholders(url: string): string[] {
  return [...url.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map((m) => m[1]!);
}

/** The spelling mode from `HYPERCRAWL_PROXY_GEO_CASE` (default lower-alnum). */
export function proxyGeoCase(env: Record<string, string | undefined> = process.env): ProxyGeoCase {
  const v = env.HYPERCRAWL_PROXY_GEO_CASE?.trim().toLowerCase();
  return v === "lower-underscore" || v === "lower-dash" ? v : "lower-alnum";
}

/** Normalise one geo value for a URL: lower-case ASCII, words joined per `mode`. */
export function normalizeGeoPart(value: string, mode: ProxyGeoCase = "lower-alnum"): string {
  const ascii = value.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();
  if (mode === "lower-alnum") return ascii.replace(/[^a-z0-9]/g, "");
  const sep = mode === "lower-underscore" ? "_" : "-";
  return ascii
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .join(sep);
}

/**
 * Fill `{country}`, `{region}`, `{city}` in a sticky exit. Returns the URL and the geo
 * it was filled with (null when the template has no geo placeholder). Throws
 * {@link ProxyGeoError} when the template needs a part `geo` lacks. `{session}` and any
 * other placeholder are left for their own filler.
 */
export function fillProxyGeo(
  template: string,
  geo: ProxyGeo | undefined,
  opts: { case?: ProxyGeoCase } = {},
): { proxyUrl: string; proxyGeo: ProxyGeo | null } {
  const parts = proxyTemplateGeoParts(template);
  if (!parts.length) return { proxyUrl: template, proxyGeo: null };
  const mode = opts.case ?? "lower-alnum";
  const used: ProxyGeo = {};
  for (const part of parts) {
    const raw = geo?.[part]?.trim();
    const value = raw ? normalizeGeoPart(raw, mode) : "";
    if (!value) throw new ProxyGeoError(`geo.${part} is required by the configured proxy`);
    used[part] = value;
  }
  const proxyUrl = template.replace(GEO_PLACEHOLDER, (_m, part: ProxyGeoPart) => used[part]!);
  return { proxyUrl, proxyGeo: used };
}

/**
 * Parse an owner home geo written `country[/region[/city]]` (e.g. `us/or/portland`,
 * `de//berlin`). Undefined for an empty value.
 */
export function parseProxyGeo(raw: string | undefined): ProxyGeo | undefined {
  const v = raw?.trim();
  if (!v) return undefined;
  const [country, region, city] = v.split("/").map((s) => s.trim());
  const out: ProxyGeo = {};
  if (country) out.country = country;
  if (region) out.region = region;
  if (city) out.city = city;
  return Object.keys(out).length ? out : undefined;
}
