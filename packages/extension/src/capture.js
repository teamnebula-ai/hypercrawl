// Cookie capture shared by the popup (push to a HyperCrawl server) and the
// background worker (answer cookies.pull over the local bridge). Plain ES
// module: the extension loads unpacked, with no build step.

/** chrome.cookies sameSite -> the bridge Cookie shape. */
function mapSameSite(s) {
  if (s === "lax") return "Lax";
  if (s === "strict") return "Strict";
  if (s === "no_restriction") return "None";
  return "unspecified";
}

/** One chrome.cookies.Cookie -> the Cookie shape HyperCrawl stores. */
export function mapCookie(c) {
  return {
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
    expires: c.expirationDate,
    httpOnly: c.httpOnly,
    secure: c.secure,
    sameSite: mapSameSite(c.sameSite),
  };
}

export function isLinkedInDomain(domain) {
  return typeof domain === "string" && /(^|\.)linkedin\.com$/.test(domain.trim().toLowerCase().replace(/^\./, ""));
}

export function refuseLinkedInCookies(domain, cookies = []) {
  if (isLinkedInDomain(domain) || cookies.some(c => isLinkedInDomain(c.domain))) {
    throw new Error("LinkedIn stays in Chrome. Use Connect LinkedIn in the Collector popup; its cookies cannot be exported.");
  }
}

/**
 * The domain a page's login is saved under: its host without a leading
 * "www.". Other subdomains are kept, because stripping to two labels would turn
 * app.example.co.uk into co.uk. Null for anything that is not a website.
 */
export function sessionDomainForUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  return u.hostname.toLowerCase().replace(/^www\./, "");
}

/**
 * Normalize the configured server URL. Cookies are a login, so they only
 * travel over https, except to a server on this machine.
 */
export function checkServerUrl(raw) {
  const trimmed = (raw || "").trim().replace(/\/+$/, "");
  if (!trimmed) throw new Error("Set the HyperCrawl server URL first.");
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    throw new Error(`Not a URL: ${trimmed}`);
  }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  if (u.protocol !== "https:" && !(local && u.protocol === "http:")) {
    throw new Error("The server URL must use https (http is allowed only for localhost).");
  }
  return trimmed;
}

/**
 * Every cookie the signed-in site uses: the ones set for the domain and its
 * subdomains, plus the ones Chrome would send to this exact page (which picks
 * up cookies set on a parent domain). Each cookie once.
 */
export async function collectSiteCookies(cookiesApi, pageUrl, domain) {
  refuseLinkedInCookies(domain);
  refuseLinkedInCookies(sessionDomainForUrl(pageUrl));
  const [forDomain, forPage] = await Promise.all([
    cookiesApi.getAll({ domain }),
    cookiesApi.getAll({ url: pageUrl }),
  ]);
  refuseLinkedInCookies(domain, [...forDomain, ...forPage]);
  const seen = new Set();
  const out = [];
  for (const c of [...forDomain, ...forPage]) {
    const key = `${c.name}\u0000${c.domain}\u0000${c.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(mapCookie(c));
  }
  return out;
}

/** POST the cookies to the server's /v1/sessions. Returns the saved counts. */
export async function pushSession({ serverUrl, apiKey, domain, cookies, userAgent, localStorage, enrollPool = false, fetchFn = fetch }) {
  refuseLinkedInCookies(domain, cookies);
  const base = checkServerUrl(serverUrl);
  if (!apiKey) throw new Error("Set your HyperCrawl API key first.");
  const res = await fetchFn(`${base}/v1/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    // userAgent and localStorage let the server seed its browser profile as this browser.
    body: JSON.stringify({
      domain, cookies, ...(userAgent ? { userAgent } : {}), ...(localStorage && localStorage.length ? { localStorage } : {}),
      // Opt-in: the server also enrolls this login in its account pool (never sent unless checked).
      ...(enrollPool ? { enrollPool: true } : {}),
    }),
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    // A proxy error page is not JSON; the status below still says what happened.
  }
  if (!res.ok) {
    const detail = (body && body.error) || res.statusText || "no reason given";
    if (res.status === 401) throw new Error(`Wrong account or API key: ${detail}`);
    if (res.status === 422) throw new Error(`Verify failed: ${detail}`);
    throw new Error(`Upload error: HyperCrawl answered ${res.status}: ${detail}`);
  }
  // The server's pool entry (platform and label) comes back only when it was enrolled.
  // verify is the live sign-in result. It is not inside saved, and it carries no cookies.
  return { ...body.saved, ...(body.verify ? { verify: body.verify } : {}), ...(body.pool ? { pool: body.pool } : {}) };
}
