// "Save LinkedIn login": the only code in the Collector that reads LinkedIn
// cookies. It sends them, with Chrome's user agent, to the hosted server, which
// keeps them only in the tenant's own LinkedIn browser profile. The local
// bridge (cookies.pull), the allowlist and the generic Save still refuse
// LinkedIn (see refuseLinkedInCookies in capture.js). Plain ES module.
import { checkServerUrl, isLinkedInDomain, mapCookie } from "./capture.js";

/** At most one automatic re-send per this many milliseconds. */
export const REFRESH_MS = 10 * 60_000;
const WATCHED = new Set(["li_at", "li_a"]);

/** Every linkedin.com cookie Chrome holds; anything not LinkedIn's is dropped. */
async function collectLinkedInCookies(cookiesApi) {
  const raw = await cookiesApi.getAll({ domain: "linkedin.com" });
  const cookies = raw.filter(c => isLinkedInDomain(c.domain)).map(mapCookie);
  if (!cookies.some(c => c.name === "li_at" && c.value)) {
    throw new Error("Sign in to LinkedIn in this Chrome profile first, then save again.");
  }
  return cookies;
}

/** Send this Chrome's LinkedIn login to the server and remember that it was saved. */
export async function saveLinkedInLogin({ cookiesApi, storage, userAgent, fetchFn = fetch, now = Date.now() }) {
  const s = await storage.get(["serverUrl", "apiKey", "savedAt"]);
  if (!s.serverUrl || !s.apiKey) {
    throw new Error("Add a hosted server and API key under Settings first. LinkedIn logins are saved only to a server.");
  }
  const base = checkServerUrl(s.serverUrl);
  const cookies = await collectLinkedInCookies(cookiesApi);
  const res = await fetchFn(`${base}/v1/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${s.apiKey}` },
    body: JSON.stringify({ domain: "linkedin.com", cookies, userAgent }),
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    // A proxy error page is not JSON; the status still says what happened.
  }
  if (!res.ok) throw new Error(`HyperCrawl answered ${res.status}: ${(body && body.error) || res.statusText || "no reason given"}`);
  await storage.set({
    linkedinSaved: true,
    linkedinRefreshAt: now,
    savedAt: { ...(s.savedAt && typeof s.savedAt === "object" ? s.savedAt : {}), "linkedin.com": now },
  });
  return { message: `Saved your LinkedIn login to the server (${cookies.length} cookies).` };
}

/**
 * Keep the server's copy current: when Chrome's li_at or li_a changes after a
 * Save, re-send at most once per REFRESH_MS. A change inside the window asks
 * `schedule(when)` for one catch-up, which calls flush().
 */
export function createLinkedInRefresher({ storage, send, schedule, now = Date.now }) {
  async function due() {
    const s = await storage.get(["linkedinSaved", "linkedinRefreshAt"]);
    if (s.linkedinSaved !== true) return null;
    const last = typeof s.linkedinRefreshAt === "number" ? s.linkedinRefreshAt : 0;
    return { wait: last + REFRESH_MS - now(), when: last + REFRESH_MS };
  }
  async function run() {
    const d = await due();
    if (!d) return;
    if (d.wait > 0) {
      schedule(d.when);
      return;
    }
    await storage.set({ linkedinRefreshAt: now() });
    await send();
  }
  return {
    async onChanged(change) {
      const c = change && change.cookie;
      if (!c || change.removed || !WATCHED.has(c.name) || !isLinkedInDomain(c.domain)) return;
      await run();
    },
    flush: run,
  };
}
