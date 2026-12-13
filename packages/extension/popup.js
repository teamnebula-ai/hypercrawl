import { sessionDomainForUrl, isLinkedInDomain } from "./src/capture.js";
import { siteView, saveSite, collectSiteStorage } from "./src/save-site.js";
import { saveLinkedInLogin } from "./src/linkedin-save.js";

const $ = id => document.getElementById(id);
const siteEl = $("site");
const primary = $("primary");
const secondary = $("secondary");
const scrape = $("scrape");
const hintEl = $("hint");
const resultEl = $("result");
const dot = $("dot");
const state = $("state");
const serverInput = $("server");
const keyInput = $("key");
const bridgeTokenInput = $("bridgeToken");
const allowInput = $("allow");

let tabUrl = null;
let tabId = null;
let domain = null;
let view = siteView(null);
let linkedinConnected = false;

function show(text, kind) {
  resultEl.textContent = text;
  resultEl.className = kind;
}

async function refresh() {
  const s = await chrome.storage.local.get(["allow", "connected", "serverUrl", "apiKey", "bridgeToken", "linkedinConnected", "savedAt"]);
  allowInput.value = (Array.isArray(s.allow) ? s.allow : []).filter(d => !isLinkedInDomain(d)).join("\n");
  dot.className = "dot " + (s.connected ? "on" : "off");
  state.textContent = s.connected ? "Local HyperCrawl connected" : "Local HyperCrawl not running";
  serverInput.value = s.serverUrl || "";
  keyInput.value = s.apiKey || "";
  if (bridgeTokenInput) bridgeTokenInput.value = s.bridgeToken || "";
  linkedinConnected = s.linkedinConnected === true && await chrome.permissions.contains({ permissions: ["scripting"] });
  view = siteView(domain, { linkedinConnected, hasServer: Boolean(s.serverUrl && s.apiKey), savedAt: s.savedAt });
  siteEl.textContent = domain || "not a website";
  primary.textContent = view.button;
  primary.disabled = !view.enabled;
  $("poolRow").hidden = !view.poolOption;
  if (!view.poolOption) $("poolOption").checked = false;
  secondary.hidden = !view.secondary;
  secondary.textContent = view.secondary || "";
  secondary.disabled = false;
  scrape.disabled = !domain;
  hintEl.textContent = view.hint;
}

async function loadTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabUrl = tab && tab.url ? tab.url : null;
  tabId = tab && typeof tab.id === "number" ? tab.id : null;
  domain = tabUrl ? sessionDomainForUrl(tabUrl) : null;
  await refresh();
}

async function toggleLinkedIn() {
  if (linkedinConnected) {
    await chrome.storage.local.set({ linkedinConnected: false });
    await chrome.permissions.remove({ permissions: ["scripting"] });
  } else {
    // Must be requested directly from this user gesture, before async storage.
    const granted = await chrome.permissions.request({ permissions: ["scripting"] });
    await chrome.storage.local.set({ linkedinConnected: granted });
    if (!granted) show("Chrome permission was declined. LinkedIn remains disconnected.", "err");
  }
}

primary.addEventListener("click", async () => {
  primary.disabled = true;
  // Ask for scripting first, inside the click (Chrome needs the gesture); it
  // returns at once when already granted. Declined: the save goes without localStorage.
  const canScript = view.mode === "site" ? chrome.permissions.request({ permissions: ["scripting"] }).catch(() => false) : Promise.resolve(false);
  try {
    if (view.mode === "linkedin") {
      show("Saving…", "");
      const { message } = await saveLinkedInLogin({ cookiesApi: chrome.cookies, storage: chrome.storage.local, userAgent: navigator.userAgent });
      show(message, "ok");
    } else if (view.mode === "site") {
      show("Saving…", "");
      const localStorage = await canScript ? await collectSiteStorage({ scripting: chrome.scripting, tabId, domain }) : [];
      const enrollPool = $("poolOption").checked === true;
      const { message } = await saveSite({ cookiesApi: chrome.cookies, storage: chrome.storage.local, tabUrl, domain, userAgent: navigator.userAgent, localStorage, enrollPool });
      show(message, "ok");
    }
  } catch (err) {
    show(err && err.message ? err.message : String(err), "err");
  } finally {
    await refresh();
  }
});

secondary.addEventListener("click", async () => {
  secondary.disabled = true;
  try {
    await toggleLinkedIn();
  } catch (err) {
    show(err && err.message ? err.message : String(err), "err");
  } finally {
    await refresh();
  }
});

scrape.addEventListener("click", async () => {
  scrape.disabled = true;
  try {
    // Asked from this click, before any other await, so Chrome sees the gesture.
    // Already granted (for example by Connect LinkedIn) resolves without a prompt.
    if (!await chrome.permissions.request({ permissions: ["scripting"] })) {
      throw new Error("Chrome permission was declined. Scrape this page needs it to read the tab.");
    }
    show("Scraping…", "");
    const reply = await chrome.runtime.sendMessage({ type: "scrape.page", tabId, tabUrl });
    if (!reply || !reply.ok) throw new Error(reply && reply.error ? reply.error : "The Collector worker did not answer.");
    show(reply.message, "ok");
  } catch (err) {
    show(err && err.message ? err.message : String(err), "err");
  } finally {
    await refresh();
  }
});

$("saveSettings").addEventListener("click", async e => {
  await chrome.storage.local.set({
    serverUrl: serverInput.value.trim(),
    apiKey: keyInput.value.trim(),
    ...(bridgeTokenInput ? { bridgeToken: bridgeTokenInput.value.trim() } : {}),
  });
  // Reconnect with the new pairing token.
  chrome.runtime.sendMessage?.({ type: "bridge.connect" })?.catch?.(() => {});
  e.target.textContent = "Saved";
  setTimeout(() => (e.target.textContent = "Save settings"), 1200);
});

$("saveAllow").addEventListener("click", async e => {
  const lines = allowInput.value.split("\n").map(s => s.trim()).filter(s => s && !isLinkedInDomain(s));
  await chrome.storage.local.set({ allow: lines });
  e.target.textContent = "Saved";
  setTimeout(() => (e.target.textContent = "Save list"), 1200);
});

chrome.storage.onChanged.addListener(changes => {
  if (changes.connected || changes.allow || changes.linkedinConnected || changes.serverUrl || changes.apiKey) refresh();
});

loadTab();
// Opening the popup is the event that reaches the local bridge; nothing polls it.
chrome.runtime.sendMessage({ type: "bridge.connect" }).catch(() => {});
