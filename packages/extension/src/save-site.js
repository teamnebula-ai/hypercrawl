// One-tap Save for the popup: it adapts to the open tab, and Save makes that
// site's login available to HyperCrawl. Plain ES module, no build step.
import { collectSiteCookies, isLinkedInDomain, pushSession, refuseLinkedInCookies } from "./capture.js";
import { failure } from "./server.js";

function ago(ms) {
  const min = Math.round(ms / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

/** Sites with an account pool on the server (the pool option is offered only for these). */
export const POOL_DOMAINS = ["x.com", "twitter.com", "instagram.com", "facebook.com", "tiktok.com"];

export function poolEnrollable(domain) {
  return typeof domain === "string" && POOL_DOMAINS.some(d => domain === d || domain.endsWith(`.${d}`));
}

/** What the popup shows for the open tab's domain. */
export function siteView(domain, { linkedinConnected = false, hasServer = false, savedAt = {}, now = Date.now() } = {}) {
  if (!domain) {
    return { mode: "none", button: "Open a website to save its login", enabled: false, hint: "", poolOption: false };
  }
  if (isLinkedInDomain(domain)) {
    // Save goes to the hosted server's LinkedIn profile; Connect LinkedIn is the
    // separate page-read consent for local HyperCrawl.
    const last = savedAt && typeof savedAt["linkedin.com"] === "number" ? ` Last saved ${ago(now - savedAt["linkedin.com"])}.` : "";
    return {
      mode: "linkedin",
      button: "Save LinkedIn login",
      enabled: hasServer,
      poolOption: false,
      secondary: linkedinConnected ? "Disconnect LinkedIn" : "Connect LinkedIn",
      hint: hasServer
        ? `Chrome and the server share this LinkedIn session.${last}`
        : "Add a hosted server under Settings to save your LinkedIn login. Chrome and the server share this LinkedIn session.",
    };
  }
  if (!hasServer) {
    return {
      mode: "site",
      button: `Save ${domain} login`,
      enabled: false,
      poolOption: false,
      hint: "Not paired. Add the hosted server URL and API key under Settings. Save sends nothing until then.",
    };
  }
  const last = savedAt && typeof savedAt[domain] === "number" ? `Last saved ${ago(now - savedAt[domain])}.` : "Sign in here first, then save.";
  return { mode: "site", button: `Save ${domain} login`, enabled: true, hint: last, poolOption: poolEnrollable(domain) };
}

/** The allowlist with domain added once. LinkedIn is never allowed. */
export function allowSite(allow, domain) {
  refuseLinkedInCookies(domain);
  const list = Array.isArray(allow) ? allow.filter(d => !isLinkedInDomain(d)) : [];
  return list.includes(domain) ? list : [...list, domain];
}

/** The server's caps (mcp-server site-seed.ts): keys and bytes of localStorage per save. */
export const MAX_STORAGE_KEYS = 200;
export const MAX_STORAGE_BYTES = 256 * 1024;

/**
 * Runs inside the tab (ISOLATED world, which shares the page's storage): the
 * origin's localStorage keys and values. Never the DOM, so never form values.
 */
export function readTabStorage() {
  const items = [];
  for (let i = 0; i < localStorage.length; i++) {
    const name = localStorage.key(i);
    if (name !== null) items.push({ name, value: localStorage.getItem(name) ?? "" });
  }
  return { origin: location.origin, items };
}

/**
 * The open tab's localStorage for the save, read only after the person
 * presses Save. Top frame only, the site's own https origin only, capped.
 * Anything unreadable (no permission, a chrome:// page) sends nothing.
 */
export async function collectSiteStorage({ scripting, tabId, domain }) {
  if (!scripting || typeof tabId !== "number") return [];
  let frames;
  try {
    frames = await scripting.executeScript({ target: { tabId }, world: "ISOLATED", func: readTabStorage });
  } catch {
    return [];
  }
  const top = (frames || []).find(f => f && f.frameId === 0 && f.result);
  if (!top) return [];
  let host;
  try {
    const url = new URL(top.result.origin);
    if (url.protocol !== "https:") return [];
    host = url.hostname.toLowerCase();
  } catch {
    return [];
  }
  if (host !== domain && !host.endsWith(`.${domain}`)) return [];
  const kept = [];
  let bytes = 0;
  for (const item of Array.isArray(top.result.items) ? top.result.items : []) {
    if (kept.length >= MAX_STORAGE_KEYS) break;
    const size = new TextEncoder().encode(JSON.stringify(item)).length;
    // Leave room for the origin and JSON framing under the server's cap.
    if (bytes + size > MAX_STORAGE_BYTES - 1024) continue;
    bytes += size;
    kept.push({ name: String(item.name), value: String(item.value) });
  }
  return kept.length ? [{ origin: top.result.origin, localStorage: kept }] : [];
}

/**
 * Capture the open site's login and upload it. A missing server or key is
 * "not paired" and changes nothing. The server must verify the login; only
 * then is the site allowlisted and the save time recorded.
 */
/**
 * @param {{ cookiesApi: object, storage: object, tabUrl: string, domain: string, fetchFn?: Function, userAgent?: string, localStorage?: unknown[], enrollPool?: boolean, now?: number }} opts
 *   enrollPool: also enroll this login in the server's account pool (sent only when true).
 */
function uploadFailure(err) {
  const message = err instanceof Error ? err.message : String(err);
  if (/^(Not paired|Wrong account|Verify failed|Upload error)/.test(message)) throw err instanceof Error ? err : new Error(message);
  throw failure(err?.reason ?? "other", `Upload error: ${message}`);
}

export async function saveSite({ cookiesApi, storage, tabUrl, domain, fetchFn, userAgent, localStorage, enrollPool = false, now = Date.now() }) {
  const cookies = await collectSiteCookies(cookiesApi, tabUrl, domain);
  if (cookies.length === 0) throw failure("no_cookies", `No cookies for ${domain}. Sign in to ${domain} first.`);

  const s = await storage.get(["allow", "serverUrl", "apiKey", "savedAt"]);
  if (!s.serverUrl || !s.apiKey) {
    throw new Error("Not paired: add the hosted server URL and API key under Settings. Nothing was sent to the cloud.");
  }
  let saved;
  try {
    saved = await pushSession({
      serverUrl: s.serverUrl, apiKey: s.apiKey, domain, cookies,
      ...(userAgent ? { userAgent } : {}), ...(localStorage && localStorage.length ? { localStorage } : {}), ...(fetchFn ? { fetchFn } : {}),
      ...(enrollPool ? { enrollPool: true } : {}),
    });
  } catch (err) {
    uploadFailure(err);
  }
  if (!saved.verify || saved.verify.ok !== true) {
    const reason = saved.verify && saved.verify.reason ? saved.verify.reason : "the server did not confirm the login";
    throw failure("not_signed_in", `Verify failed: ${reason}`);
  }
  const noun = saved.cookieCount === 1 ? "cookie" : "cookies";
  const dropped = saved.droppedOversized.length ? `\nLeft out (over 4 KB): ${saved.droppedOversized.join(", ")}` : "";
  const profile = saved.profile ? " The server signed in its own browser profile with it, and crawls reuse that." : "";
  const pool = saved.pool ? ` Also enrolled in the account pool as ${saved.pool.label}.` : "";
  const message = `Synced and verified: ${saved.cookieCount} ${noun} for ${saved.domain}.${profile}${pool}${dropped}`;

  await storage.set({
    allow: allowSite(s.allow, domain),
    savedAt: { ...(s.savedAt && typeof s.savedAt === "object" ? s.savedAt : {}), [domain]: now },
  });
  return { message };
}
