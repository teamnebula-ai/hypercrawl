/**
 * Zero-setup hosted saves. The installer (tmn-hypercrawl prepare_collector.py) can write hosted.json
 * next to the manifest with the teammate's hosted server URL and their existing key. When the popup's
 * Settings are empty, the worker copies those into storage, so "Save this site's login" pushes to the
 * hosted server with no settings screen. Settings the person set themselves always win. No file, an
 * unreadable file or a non-https URL changes nothing.
 */
export async function applyHostedDefaults({ storage, getURL, fetchFn = fetch }) {
  const current = await storage.get(["serverUrl", "apiKey"]);
  if (current.serverUrl || current.apiKey) return false;
  let defaults;
  try {
    const res = await fetchFn(getURL("hosted.json"));
    if (!res.ok) return false;
    defaults = await res.json();
  } catch {
    return false;
  }
  const { serverUrl, apiKey } = defaults ?? {};
  if (typeof serverUrl !== "string" || typeof apiKey !== "string" || !apiKey) return false;
  let url;
  try {
    url = new URL(serverUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  await storage.set({ serverUrl: url.origin, apiKey });
  return true;
}
