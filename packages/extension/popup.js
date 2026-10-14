import { sessionDomainForUrl, isLinkedInDomain } from "./src/capture.js";
import { siteView, saveSite } from "./src/save-site.js";

const $ = id => document.getElementById(id);
const siteEl = $("site");
const primary = $("primary");
const hintEl = $("hint");
const resultEl = $("result");
const dot = $("dot");
const state = $("state");
const serverInput = $("server");
const keyInput = $("key");
const allowInput = $("allow");

let tabUrl = null;
let domain = null;
let view = siteView(null);
let linkedinConnected = false;

function show(text, kind) {
  resultEl.textContent = text;
  resultEl.className = kind;
}

async function refresh() {
  const s = await chrome.storage.local.get(["allow", "connected", "serverUrl", "apiKey", "linkedinConnected", "savedAt"]);
  allowInput.value = (Array.isArray(s.allow) ? s.allow : []).filter(d => !isLinkedInDomain(d)).join("\n");
  dot.className = "dot " + (s.connected ? "on" : "off");
  state.textContent = s.connected ? "Local HyperCrawl connected" : "Local HyperCrawl not running";
  serverInput.value = s.serverUrl || "";
  keyInput.value = s.apiKey || "";
  linkedinConnected = s.linkedinConnected === true && await chrome.permissions.contains({ permissions: ["scripting"] });
  view = siteView(domain, { linkedinConnected, savedAt: s.savedAt });
  siteEl.textContent = domain || "not a website";
  primary.textContent = view.button;
  primary.disabled = !view.enabled;
  hintEl.textContent = view.hint;
}

async function loadTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabUrl = tab && tab.url ? tab.url : null;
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
  try {
    if (view.mode === "linkedin") {
      await toggleLinkedIn();
    } else if (view.mode === "site") {
      show("Saving…", "");
      const { message } = await saveSite({ cookiesApi: chrome.cookies, storage: chrome.storage.local, tabUrl, domain });
      show(message, "ok");
    }
  } catch (err) {
    show(err && err.message ? err.message : String(err), "err");
  } finally {
    await refresh();
  }
});

$("saveSettings").addEventListener("click", async e => {
  await chrome.storage.local.set({ serverUrl: serverInput.value.trim(), apiKey: keyInput.value.trim() });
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
  if (changes.connected || changes.allow || changes.linkedinConnected) refresh();
});

loadTab();
