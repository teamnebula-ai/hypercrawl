// "Scrape this page": read the rows on the tab the user clicked from, in Chrome,
// and save them on the hosted HyperCrawl server as a dataset for the API key's
// tenant. The server deletes it 72 hours later. Plain ES module, no build step.
import { checkServerUrl, sessionDomainForUrl } from "./capture.js";
import { failure, postJson } from "./server.js";
import { extractPageRows } from "./page-extract.js";
import { extractLinkedInRows, isLinkedInListUrl } from "./linkedin-extract.js";

const defaultTime = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/** Extract and upload. Only page text and links leave Chrome: never cookies or HTML. */
export async function scrapePage({ scripting, storage, tabId, tabUrl, fetchFn, formatTime = defaultTime }) {
  if (!sessionDomainForUrl(tabUrl)) throw new Error("Open a website to scrape it.");
  const s = await storage.get(["serverUrl", "apiKey"]);
  if (!s.serverUrl || !s.apiKey) {
    throw new Error("Scrape this page saves to a hosted HyperCrawl server. Set the server URL and API key under Settings.");
  }
  const base = checkServerUrl(s.serverUrl);
  // LinkedIn result lists (Sales Navigator searches and lead lists, people search)
  // load as you scroll and hide names from the generic reader, so they get their own.
  const injection = isLinkedInListUrl(tabUrl)
    ? { target: { tabId }, world: "ISOLATED", func: extractLinkedInRows, args: [{}] }
    : { target: { tabId }, world: "ISOLATED", func: extractPageRows };
  const frames = await scripting.executeScript(injection);
  const page = frames && frames[0] && frames[0].result;
  if (!page || !Array.isArray(page.rows) || page.rows.length === 0) {
    throw failure("nothing_found", "No list or table found on this page.");
  }
  const body = await postJson(`${base}/v1/datasets`, {
    // Never retried: a second upload would be a second dataset.
    apiKey: s.apiKey, ...(fetchFn ? { fetchFn } : {}),
    body: { sourceUrl: page.url, title: page.title, kind: page.kind, rows: page.rows },
    explain: (status, detail) => `HyperCrawl answered ${status}: ${detail}`,
  });
  if (typeof body.datasetId !== "string") throw failure("other", "HyperCrawl answered without a dataset id.");
  const noun = body.itemCount === 1 ? "row" : "rows";
  return {
    message: `Saved ${body.itemCount} ${noun} as dataset ${body.datasetId}, deleted ${formatTime(body.expiresAt)}.`,
    datasetId: body.datasetId,
  };
}

/**
 * The background worker's handler for the popup's scrape request. It runs in
 * the worker so the upload finishes even if the popup closes. Only this
 * extension's popup (an extension page, not a tab) may ask.
 */
export function createScrapeHandler(api, { fetchFn, formatTime } = {}) {
  return async (msg, sender) => {
    if (!msg || msg.type !== "scrape.page") return undefined;
    if (!sender || sender.id !== api.runtime.id || sender.tab) {
      return { ok: false, error: "Scrape requests come only from the Collector popup." };
    }
    if (!api.scripting) return { ok: false, error: "Allow Chrome's scripting permission to scrape pages." };
    try {
      const out = await scrapePage({
        scripting: api.scripting, storage: api.storage.local, tabId: msg.tabId, tabUrl: msg.tabUrl,
        ...(fetchFn ? { fetchFn } : {}), ...(formatTime ? { formatTime } : {}),
      });
      return { ok: true, ...out };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  };
}
