// What the popup's Save and Scrape buttons do. It runs in the background worker,
// so closing the popup does not cancel a save or lose its result: the next popup
// for that site shows it. Plain ES module, no build step.
import { isLinkedInDomain, sessionDomainForUrl } from "./capture.js";
import { saveLinkedInLogin } from "./linkedin-save.js";
import { collectSiteStorage, saveSite } from "./save-site.js";
import { scrapePage } from "./scrape-page.js";
import { failure } from "./server.js";

/** A result is shown to a later popup for this long. */
export const SHOW_MS = 10 * 60_000;
/** Nothing runs longer than two tries at the server's time limit. */
const RUNNING_MS = 5 * 60_000;

/** What a popup opened on `domain` should show for the last action, or null. */
export function lastResult(action, domain, now = Date.now()) {
  if (!action || !domain || action.domain !== domain) return null;
  if (action.state === "running") return now - action.at < RUNNING_MS ? { text: action.text, kind: "", running: true } : null;
  return now - action.at < SHOW_MS ? { text: action.text, kind: action.state, running: false } : null;
}

export function createActionHandler(api, { log, userAgent, fetchFn, formatTime, now = Date.now }) {
  const storage = api.storage.local;
  const net = fetchFn ? { fetchFn } : {};

  async function saveLogin({ tabId, tabUrl, enrollPool }, domain) {
    if (isLinkedInDomain(domain)) {
      return log.track("save_linkedin", "linkedin.com", () => saveLinkedInLogin({ cookiesApi: api.cookies, storage, userAgent, ...net }));
    }
    return log.track("save_login", domain, async () => {
      const localStorage = await collectSiteStorage({ scripting: api.scripting, tabId, domain });
      return saveSite({ cookiesApi: api.cookies, storage, tabUrl, domain, userAgent, localStorage, enrollPool: enrollPool === true, ...net });
    });
  }

  function scrape({ tabId, tabUrl }) {
    return log.track("scrape_page", null, async () => {
      if (!api.scripting) throw failure("permission_declined", "Allow Chrome's scripting permission to scrape pages.");
      return scrapePage({ scripting: api.scripting, storage, tabId, tabUrl, ...net, ...(formatTime ? { formatTime } : {}) });
    });
  }

  const ACTIONS = { "save.login": [saveLogin, "Saving…"], "scrape.page": [scrape, "Scraping…"] };

  return async (msg, sender) => {
    const [run, text] = (msg && Object.hasOwn(ACTIONS, msg.type) && ACTIONS[msg.type]) || [];
    if (!run) return undefined;
    // Only this extension's popup (an extension page, not a tab) may ask.
    if (!sender || sender.id !== api.runtime.id || sender.tab) {
      return { ok: false, error: "Saves and scrapes are started only from the Collector popup." };
    }
    const domain = sessionDomainForUrl(msg.tabUrl);
    if (!domain) return { ok: false, error: "Open a website first." };
    const remember = (state, shown) => api.storage.session?.set({ action: { domain, state, text: shown, at: now() } });
    await remember("running", text);
    // Chrome may stop a worker whose fetch takes over 30 seconds; an API call resets that clock.
    const awake = setInterval(() => void api.runtime.getPlatformInfo?.(), 20_000);
    try {
      const out = await run(msg, domain);
      await remember("ok", out.message);
      return { ok: true, message: out.message };
    } catch (err) {
      const error = err && err.message ? err.message : String(err);
      await remember("err", error);
      return { ok: false, error };
    } finally {
      clearInterval(awake);
    }
  };
}
