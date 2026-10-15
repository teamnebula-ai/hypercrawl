// One-tap Save for the popup: it adapts to the open tab, and Save makes that
// site's login available to HyperCrawl. Plain ES module, no build step.
import { collectSiteCookies, isLinkedInDomain, pushSession, refuseLinkedInCookies } from "./capture.js";

function ago(ms) {
  const min = Math.round(ms / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

/** What the popup shows for the open tab's domain. */
export function siteView(domain, { linkedinConnected = false, hasServer = false, savedAt = {}, now = Date.now() } = {}) {
  if (!domain) {
    return { mode: "none", button: "Open a website to save its login", enabled: false, hint: "" };
  }
  if (isLinkedInDomain(domain)) {
    // Save goes to the hosted server's LinkedIn profile; Connect LinkedIn is the
    // separate page-read consent for local HyperCrawl.
    const last = savedAt && typeof savedAt["linkedin.com"] === "number" ? ` Last saved ${ago(now - savedAt["linkedin.com"])}.` : "";
    return {
      mode: "linkedin",
      button: "Save LinkedIn login",
      enabled: hasServer,
      secondary: linkedinConnected ? "Disconnect LinkedIn" : "Connect LinkedIn",
      hint: hasServer
        ? `Chrome and the server share this LinkedIn session.${last}`
        : "Add a hosted server under Settings to save your LinkedIn login. Chrome and the server share this LinkedIn session.",
    };
  }
  const last = savedAt && typeof savedAt[domain] === "number" ? `Last saved ${ago(now - savedAt[domain])}.` : "Sign in here first, then save.";
  return { mode: "site", button: `Save ${domain} login`, enabled: true, hint: last };
}

/** The allowlist with domain added once. LinkedIn is never allowed. */
export function allowSite(allow, domain) {
  refuseLinkedInCookies(domain);
  const list = Array.isArray(allow) ? allow.filter(d => !isLinkedInDomain(d)) : [];
  return list.includes(domain) ? list : [...list, domain];
}

/**
 * Capture the open site's login. It always allows the site for the local
 * bridge, and also sends it to the hosted server when one is configured.
 * Nothing is recorded unless every step succeeds.
 */
export async function saveSite({ cookiesApi, storage, tabUrl, domain, fetchFn, now = Date.now() }) {
  const cookies = await collectSiteCookies(cookiesApi, tabUrl, domain);
  if (cookies.length === 0) throw new Error(`No cookies for ${domain}. Sign in to ${domain} first.`);

  const s = await storage.get(["allow", "serverUrl", "apiKey", "savedAt"]);
  let message;
  if (s.serverUrl || s.apiKey) {
    const saved = await pushSession({ serverUrl: s.serverUrl, apiKey: s.apiKey, domain, cookies, ...(fetchFn ? { fetchFn } : {}) });
    const noun = saved.cookieCount === 1 ? "cookie" : "cookies";
    const dropped = saved.droppedOversized.length ? `\nLeft out (over 4 KB): ${saved.droppedOversized.join(", ")}` : "";
    message = `Saved ${saved.cookieCount} ${noun} for ${saved.domain}.${dropped}`;
  } else {
    message = `Saved ${domain} for local HyperCrawl (${cookies.length} ${cookies.length === 1 ? "cookie" : "cookies"}). Add a server under Settings to send it to a hosted server.`;
  }

  await storage.set({
    allow: allowSite(s.allow, domain),
    savedAt: { ...(s.savedAt && typeof s.savedAt === "object" ? s.savedAt : {}), [domain]: now },
  });
  return { message };
}
