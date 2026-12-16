// How each save and scrape went: the flow, the time it took and, when it failed,
// a reason from a fixed list. Saves add the site. Never cookies, page addresses
// or rows. Kept in Chrome until the server has it, so a failure to reach the
// server is reported once it is reachable. Plain ES module, no build step.
import { checkServerUrl } from "./capture.js";

export const KEEP = 50;
const SITE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;

export function createFlowLog({ storage, version, fetchFn = (...args) => fetch(...args), now = Date.now }) {
  // One change at a time: two flows ending together must not lose an event.
  let queue = Promise.resolve();

  async function add(event) {
    const s = await storage.get(["flowLog", "serverUrl", "apiKey"]);
    if (!s.serverUrl || !s.apiKey) return;
    const events = [...(Array.isArray(s.flowLog) ? s.flowLog : []), event].slice(-KEEP);
    await storage.set({ flowLog: events });
    const res = await fetchFn(`${checkServerUrl(s.serverUrl)}/v1/extension/events`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${s.apiKey}`, "x-hypercrawl-extension": version },
      body: JSON.stringify({ version, events }),
      signal: AbortSignal.timeout(10_000),
    });
    // A refused body would be refused again, so it goes too.
    if (res.ok || res.status === 400) await storage.set({ flowLog: [] });
  }

  return {
    /** Run a flow and record how it went. Recording never changes the result or delays it. */
    async track(flow, site, run) {
      const at = now();
      let reason;
      try {
        return await run();
      } catch (err) {
        reason = err?.reason ?? "other";
        throw err;
      } finally {
        const event = { flow, at, ms: Math.min(Math.max(0, now() - at), 3_600_000), ...(reason ? { reason } : {}), ...(SITE.test(site ?? "") ? { site } : {}) };
        queue = queue.then(() => add(event)).catch(() => { /* kept in storage for the next try */ });
      }
    },
  };
}
