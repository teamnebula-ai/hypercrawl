/**
 * Browser identity: the per-account bundle of everything a site can cross-check about
 * "who is on the other end" — device (UA family, GPU, screen, viewport, pixel ratio,
 * cores), locale, Accept-Language and timezone.
 */

import { createHash } from "node:crypto";
import {
  profilesFor,
  type FingerprintArch,
  type FingerprintOs,
  type FingerprintProfile,
} from "./fingerprint.js";
import { parseProxyGeo } from "./proxy-geo.js";

/**
 * The Accept-Language header Chrome sends for a language list: the first entry bare,
 * then descending q-values in steps of 0.1 (floored at 0.1), exactly as Chrome
 * formats `intl.accept_languages`. `["en-US","en"]` → `en-US,en;q=0.9`.
 */
export function acceptLanguageFor(languages: readonly string[]): string {
  const list = languages.filter(Boolean);
  if (!list.length) return "en-US,en;q=0.9";
  return list
    .map((lang, i) => (i === 0 ? lang : `${lang};q=${Math.max(0.1, 1 - i / 10).toFixed(1)}`))
    .join(",");
}


/** Where an identity's exit is (owner-set home or the verified exit), any part optional. */
export interface IdentityGeo {
  /** ISO 3166-1 alpha-2 country code, any case ("us", "DE"). */
  country?: string;
  /** Region / state: a US state code or name, a province, etc. */
  region?: string;
  city?: string;
}

/**
 * One browser identity. Every field is derived from a seed (the identity id) so the
 * same account presents the same device in every session; only the geo-derived fields
 * (timezone, locale, Accept-Language) follow the exit.
 */
export interface BrowserIdentity {
  /** The seed: a stable account key such as `tenant:platform:label`. */
  id: string;
  /**
   * Device profile (GPU, platform, cores, screen) drawn once from the seed. Its own
   * `languages` field is the pool default; the identity's `languages` win.
   */
  profile: FingerprintProfile;
  /** Intl / navigator.language locale, e.g. "de-DE". */
  locale: string;
  /** navigator.languages, first entry = locale. */
  languages: string[];
  /** The Accept-Language header (and the CDP override), Chrome-formatted. */
  acceptLanguage: string;
  /** IANA zone; undefined keeps the host's zone (right for a direct, unproxied exit). */
  timezoneId?: string;
  /** Screen as window.screen reports it. */
  screen: { width: number; height: number; availWidth: number; availHeight: number };
  /** Page viewport: a maximized window on that screen, minus the browser's own UI. */
  viewport: { width: number; height: number };
  deviceScaleFactor: number;
  geo?: IdentityGeo;
}

/**
 * A deterministic PRNG in [0, 1) seeded from a string (sha256 → mulberry32). Used so an
 * identity's device draw is a pure function of its id, not of Math.random.
 */
export function seededRng(seed: string): () => number {
  let a = createHash("sha256").update(seed).digest().readUInt32LE(0);
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Height of the browser's own UI (tab strip + toolbar) above the page, per OS. */
const BROWSER_UI_HEIGHT: Record<FingerprintOs, number> = { macOS: 85, Windows: 79, Linux: 74 };

// Country → primary locale. Non-English locales also list English after the local
// language, which is what most browsers in those countries send.
const COUNTRY_LOCALE: Record<string, string> = {
  us: "en-US", gb: "en-GB", uk: "en-GB", ie: "en-IE", ca: "en-CA", au: "en-AU", nz: "en-NZ",
  in: "en-IN", sg: "en-SG", za: "en-ZA", ph: "en-PH",
  de: "de-DE", at: "de-AT", ch: "de-CH", fr: "fr-FR", be: "fr-BE", lu: "fr-LU",
  es: "es-ES", mx: "es-MX", ar: "es-AR", co: "es-CO", cl: "es-CL", pe: "es-PE",
  it: "it-IT", nl: "nl-NL", pt: "pt-PT", br: "pt-BR", se: "sv-SE", no: "nb-NO",
  dk: "da-DK", fi: "fi-FI", pl: "pl-PL", cz: "cs-CZ", ro: "ro-RO", hu: "hu-HU",
  gr: "el-GR", tr: "tr-TR", ua: "uk-UA", il: "he-IL", jp: "ja-JP", kr: "ko-KR",
  tw: "zh-TW", hk: "zh-HK", cn: "zh-CN", id: "id-ID", th: "th-TH", vn: "vi-VN",
  my: "ms-MY", ae: "ar-AE", sa: "ar-SA", eg: "ar-EG",
};

/** The locale and navigator.languages for a country; unknown countries keep en-US. */
export function localeForCountry(country: string | undefined): { locale: string; languages: string[] } {
  const locale = (country && COUNTRY_LOCALE[country.trim().toLowerCase()]) || "en-US";
  return { locale, languages: languagesFor(locale) };
}

/** navigator.languages for a locale: the locale, its base language, then English. */
export function languagesFor(locale: string): string[] {
  const base = locale.split("-")[0]!;
  const out = [locale];
  if (base !== locale) out.push(base);
  if (base !== "en") out.push("en-US", "en");
  return [...new Set(out)];
}

const norm = (s: string | undefined): string => (s ?? "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");

// Single-zone (or one dominant zone) countries.
const COUNTRY_TZ: Record<string, string> = {
  gb: "Europe/London", uk: "Europe/London", ie: "Europe/Dublin", de: "Europe/Berlin", at: "Europe/Vienna",
  ch: "Europe/Zurich", fr: "Europe/Paris", be: "Europe/Brussels", lu: "Europe/Luxembourg", nl: "Europe/Amsterdam",
  es: "Europe/Madrid", pt: "Europe/Lisbon", it: "Europe/Rome", se: "Europe/Stockholm", no: "Europe/Oslo",
  dk: "Europe/Copenhagen", fi: "Europe/Helsinki", pl: "Europe/Warsaw", cz: "Europe/Prague", ro: "Europe/Bucharest",
  hu: "Europe/Budapest", gr: "Europe/Athens", tr: "Europe/Istanbul", ua: "Europe/Kyiv", il: "Asia/Jerusalem",
  jp: "Asia/Tokyo", kr: "Asia/Seoul", tw: "Asia/Taipei", hk: "Asia/Hong_Kong", cn: "Asia/Shanghai",
  sg: "Asia/Singapore", in: "Asia/Kolkata", th: "Asia/Bangkok", vn: "Asia/Ho_Chi_Minh", my: "Asia/Kuala_Lumpur",
  ph: "Asia/Manila", ae: "Asia/Dubai", sa: "Asia/Riyadh", eg: "Africa/Cairo", za: "Africa/Johannesburg",
  nz: "Pacific/Auckland", ar: "America/Argentina/Buenos_Aires", co: "America/Bogota", cl: "America/Santiago",
  pe: "America/Lima",
  // Multi-zone countries: the most populous zone, used only when region/city is unknown.
  us: "America/New_York", ca: "America/Toronto", au: "Australia/Sydney", br: "America/Sao_Paulo",
  mx: "America/Mexico_City", id: "Asia/Jakarta",
};

const ET = "America/New_York", CT = "America/Chicago", MT = "America/Denver", PT = "America/Los_Angeles";
// US states by code and name (dominant zone of the state).
const US_STATES: Array<[string, string, string]> = [
  ["al", "alabama", CT], ["ak", "alaska", "America/Anchorage"], ["az", "arizona", "America/Phoenix"], ["ar", "arkansas", CT],
  ["ca", "california", PT], ["co", "colorado", MT], ["ct", "connecticut", ET], ["de", "delaware", ET], ["dc", "districtofcolumbia", ET],
  ["fl", "florida", ET], ["ga", "georgia", ET], ["hi", "hawaii", "Pacific/Honolulu"], ["id", "idaho", MT], ["il", "illinois", CT],
  ["in", "indiana", "America/Indiana/Indianapolis"], ["ia", "iowa", CT], ["ks", "kansas", CT], ["ky", "kentucky", ET], ["la", "louisiana", CT],
  ["me", "maine", ET], ["md", "maryland", ET], ["ma", "massachusetts", ET], ["mi", "michigan", "America/Detroit"], ["mn", "minnesota", CT],
  ["ms", "mississippi", CT], ["mo", "missouri", CT], ["mt", "montana", MT], ["ne", "nebraska", CT], ["nv", "nevada", PT],
  ["nh", "newhampshire", ET], ["nj", "newjersey", ET], ["nm", "newmexico", MT], ["ny", "newyork", ET], ["nc", "northcarolina", ET],
  ["nd", "northdakota", CT], ["oh", "ohio", ET], ["ok", "oklahoma", CT], ["or", "oregon", PT], ["pa", "pennsylvania", ET],
  ["ri", "rhodeisland", ET], ["sc", "southcarolina", ET], ["sd", "southdakota", CT], ["tn", "tennessee", CT], ["tx", "texas", CT],
  ["ut", "utah", MT], ["vt", "vermont", ET], ["va", "virginia", ET], ["wa", "washington", PT], ["wv", "westvirginia", ET],
  ["wi", "wisconsin", CT], ["wy", "wyoming", MT],
];

// Regions of the other multi-zone countries.
const REGION_TZ: Record<string, Record<string, string>> = {
  ca: { bc: "America/Vancouver", britishcolumbia: "America/Vancouver", ab: "America/Edmonton", alberta: "America/Edmonton",
    sk: "America/Regina", saskatchewan: "America/Regina", mb: "America/Winnipeg", manitoba: "America/Winnipeg",
    on: "America/Toronto", ontario: "America/Toronto", qc: "America/Toronto", quebec: "America/Toronto",
    ns: "America/Halifax", novascotia: "America/Halifax", nb: "America/Moncton", newbrunswick: "America/Moncton",
    nl: "America/St_Johns", newfoundlandandlabrador: "America/St_Johns" },
  au: { nsw: "Australia/Sydney", newsouthwales: "Australia/Sydney", vic: "Australia/Melbourne", victoria: "Australia/Melbourne",
    qld: "Australia/Brisbane", queensland: "Australia/Brisbane", wa: "Australia/Perth", westernaustralia: "Australia/Perth",
    sa: "Australia/Adelaide", southaustralia: "Australia/Adelaide", tas: "Australia/Hobart", tasmania: "Australia/Hobart",
    act: "Australia/Sydney", nt: "Australia/Darwin", northernterritory: "Australia/Darwin" },
};

// Cities owners are likely to name, for countries with more than one zone.
const CITY_TZ: Record<string, Record<string, string>> = {
  us: { newyork: ET, nyc: ET, boston: ET, washington: ET, philadelphia: ET, atlanta: ET, miami: ET, detroit: "America/Detroit",
    chicago: CT, dallas: CT, houston: CT, austin: CT, minneapolis: CT, nashville: CT, neworleans: CT,
    denver: MT, saltlakecity: MT, phoenix: "America/Phoenix", albuquerque: MT,
    losangeles: PT, sanfrancisco: PT, sanjose: PT, sandiego: PT, seattle: PT, portland: PT, lasvegas: PT,
    anchorage: "America/Anchorage", honolulu: "Pacific/Honolulu" },
  ca: { toronto: "America/Toronto", montreal: "America/Toronto", ottawa: "America/Toronto", vancouver: "America/Vancouver",
    calgary: "America/Edmonton", edmonton: "America/Edmonton", winnipeg: "America/Winnipeg", halifax: "America/Halifax" },
  au: { sydney: "Australia/Sydney", melbourne: "Australia/Melbourne", brisbane: "Australia/Brisbane", perth: "Australia/Perth",
    adelaide: "Australia/Adelaide", hobart: "Australia/Hobart", darwin: "Australia/Darwin", canberra: "Australia/Sydney" },
  br: { saopaulo: "America/Sao_Paulo", riodejaneiro: "America/Sao_Paulo", manaus: "America/Manaus", recife: "America/Recife" },
  mx: { mexicocity: "America/Mexico_City", guadalajara: "America/Mexico_City", monterrey: "America/Monterrey", tijuana: "America/Tijuana",
    cancun: "America/Cancun" },
};

/**
 * The IANA timezone for a geo from built-in tables: city, then region, then the
 * country's dominant zone. Undefined when the country is unknown (no network lookup).
 */
export function timezoneForGeo(geo: IdentityGeo): string | undefined {
  const country = norm(geo.country);
  if (!country) return undefined;
  const city = norm(geo.city);
  const region = norm(geo.region);
  const byCity = CITY_TZ[country]?.[city];
  if (city && byCity) return byCity;
  if (region) {
    if (country === "us") {
      const hit = US_STATES.find(([code, name]) => code === region || name === region);
      if (hit) return hit[2];
    }
    const byRegion = REGION_TZ[country]?.[region];
    if (byRegion) return byRegion;
  }
  return COUNTRY_TZ[country];
}

export interface CreateIdentityInput {
  /** Stable seed, e.g. `tenant:platform:label`. */
  id: string;
  /** The running browser's OS and CPU; the device is drawn on these. */
  os: FingerprintOs;
  architecture?: FingerprintArch;
  /** Owner home / exit location: drives timezone and the default locale. */
  geo?: IdentityGeo;
  /** Owner override for the language (an American abroad keeps en-US). */
  locale?: string;
  /** Explicit IANA zone (e.g. from a verified exit); wins over the geo table. */
  timezoneId?: string;
}

/** Build the identity for `id`; pure and deterministic. */
export function createBrowserIdentity(input: CreateIdentityInput): BrowserIdentity {
  const rng = seededRng(`identity:${input.id}`);
  const pool = profilesFor({ os: input.os, ...(input.architecture ? { architecture: input.architecture } : {}) });
  const profile = pool[Math.min(pool.length - 1, Math.floor(rng() * pool.length))]!;
  const { locale, languages } = input.locale
    ? { locale: input.locale, languages: languagesFor(input.locale) }
    : localeForCountry(input.geo?.country);
  const timezoneId = input.timezoneId ?? (input.geo ? timezoneForGeo(input.geo) : undefined);
  const screen = { ...profile.screen };
  const viewport = {
    width: screen.availWidth,
    height: screen.availHeight - BROWSER_UI_HEIGHT[profile.os],
  };
  return {
    id: input.id,
    profile,
    locale,
    languages,
    acceptLanguage: acceptLanguageFor(languages),
    ...(timezoneId ? { timezoneId } : {}),
    screen,
    viewport,
    deviceScaleFactor: profile.os === "macOS" ? 2 : 1,
    ...(input.geo ? { geo: { ...input.geo } } : {}),
  };
}

function hostFingerprintOs(): FingerprintOs {
  return process.platform === "darwin" ? "macOS" : process.platform === "win32" ? "Windows" : "Linux";
}

function hostFingerprintArch(): FingerprintArch {
  return process.arch === "arm64" || process.arch === "arm" ? "arm" : "x86";
}

let defaultIdentity: BrowserIdentity | null = null;

/**
 * The identity used when the caller names none: a fixed seed on this host's OS/CPU,
 * en-US, the host's own timezone (which matches a direct exit). Consistent across
 * locale, languages and header, and the same for every unnamed session.
 */
export function defaultBrowserIdentity(): BrowserIdentity {
  defaultIdentity ??= createBrowserIdentity({ id: "default", os: hostFingerprintOs(), architecture: hostFingerprintArch() });
  return defaultIdentity;
}

/** Native Playwright context options for an identity (nothing here patches JS). */
export function identityContextOptions(identity: BrowserIdentity): {
  locale: string;
  timezoneId?: string;
  viewport: { width: number; height: number };
  screen: { width: number; height: number };
  deviceScaleFactor: number;
  extraHTTPHeaders: Record<string, string>;
} {
  return {
    locale: identity.locale,
    ...(identity.timezoneId ? { timezoneId: identity.timezoneId } : {}),
    viewport: { ...identity.viewport },
    screen: { width: identity.screen.width, height: identity.screen.height },
    deviceScaleFactor: identity.deviceScaleFactor,
    extraHTTPHeaders: { "Accept-Language": identity.acceptLanguage },
  };
}

/**
 * Native context options for an identity with an optional explicit viewport (the
 * vision / Computer-Use loop). An explicit viewport means "screenshots in CSS pixels":
 * the pixel ratio drops to 1 (a macOS identity's 2 would return 2x screenshots while
 * clicks stay in CSS pixels) and the screen grows to hold the viewport if needed.
 */
export function identityViewportOptions(
  identity: BrowserIdentity,
  viewport?: { width: number; height: number },
): ReturnType<typeof identityContextOptions> {
  const base = identityContextOptions(identity);
  if (!viewport) return base;
  return {
    ...base,
    viewport: { width: viewport.width, height: viewport.height },
    screen: { width: Math.max(base.screen.width, viewport.width), height: Math.max(base.screen.height, viewport.height) },
    deviceScaleFactor: 1,
  };
}

/** The same identity speaking `locale` (device and timezone unchanged). */
export function withIdentityLocale(identity: BrowserIdentity, locale: string): BrowserIdentity {
  if (identity.locale === locale) return identity;
  // An explicit locale override is "<locale>, en" (header "<locale>,en;q=0.9"), the
  // shape callers have always sent; navigator.languages follows the same list.
  const languages = [...new Set([locale, "en"])];
  return { ...identity, locale, languages, acceptLanguage: acceptLanguageFor(languages) };
}

/** The identity an open spec asks for: its own, else the host default, with `locale` applied. */
export function specIdentity(spec: { identity?: BrowserIdentity; locale?: string }): BrowserIdentity {
  const base = spec.identity ?? defaultBrowserIdentity();
  return spec.locale ? withIdentityLocale(base, spec.locale) : base;
}

/**
 * The identity for a pooled account: seeded from `tenant:platform:label` (the same key
 * the account's sticky exit is pinned with), drawn on this host's OS/CPU, with
 * timezone/locale from the exit geo (the account's stored `proxy_geo`, else the
 * operator's HYPERCRAWL_PROXY_HOME_GEO, else none: en-US and the host's zone). Stable
 * for the account's lifetime on a given host OS. Every account path (pool captures,
 * pinned Instagram browsers, guided login, site profiles) opens with this.
 */
export function accountBrowserIdentity(input: {
  tenantId: string;
  platform: string;
  label: string;
  /** The geo the account's exit was filled with (stored `proxy_geo`); empty = unknown. */
  geo?: IdentityGeo | Record<string, string | undefined> | null;
  locale?: string;
  timezoneId?: string;
  /** Read for HYPERCRAWL_PROXY_HOME_GEO when the account has no stored geo. */
  env?: Record<string, string | undefined>;
}): BrowserIdentity {
  const stored = input.geo && Object.values(input.geo).some(Boolean) ? (input.geo as IdentityGeo) : undefined;
  // Same fallback assignAccountExit uses to fill an exit template: the operator's home.
  const geo = stored ?? parseProxyGeo((input.env ?? process.env).HYPERCRAWL_PROXY_HOME_GEO);
  return createBrowserIdentity({
    id: `${input.tenantId}:${input.platform}:${input.label}`,
    os: hostFingerprintOs(),
    architecture: hostFingerprintArch(),
    ...(geo ? { geo } : {}),
    ...(input.locale ? { locale: input.locale } : {}),
    ...(input.timezoneId ? { timezoneId: input.timezoneId } : {}),
  });
}
