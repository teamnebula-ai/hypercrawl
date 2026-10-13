import { collectSiteCookies, pushSession, sessionDomainForUrl, isLinkedInDomain } from "./src/capture.js";

const ta = document.getElementById("allow");
const dot = document.getElementById("dot");
const state = document.getElementById("state");
const saveBtn = document.getElementById("save");
const serverInput = document.getElementById("server");
const keyInput = document.getElementById("key");
const saveSettingsBtn = document.getElementById("saveSettings");
const siteEl = document.getElementById("site");
const sendBtn = document.getElementById("send");
const resultEl = document.getElementById("result");
const linkedinBtn = document.getElementById("linkedin");
const linkedinState = document.getElementById("linkedinState");
let linkedinConnected = false;

let tabUrl = null;
let domain = null;

function show(text, kind) {
  resultEl.textContent = text;
  resultEl.className = kind;
}

async function refresh() {
  const s = await chrome.storage.local.get(["allow", "connected", "serverUrl", "apiKey", "linkedinConnected"]);
  ta.value = (Array.isArray(s.allow) ? s.allow : []).filter(domain => !isLinkedInDomain(domain)).join("\n");
  const connected = !!s.connected;
  dot.className = "dot " + (connected ? "on" : "off");
  state.textContent = connected ? "Connected to bridge" : "Disconnected";
  serverInput.value = s.serverUrl || "";
  keyInput.value = s.apiKey || "";
  linkedinConnected = s.linkedinConnected === true && await chrome.permissions.contains({ permissions: ["scripting"] });
  linkedinBtn.textContent = linkedinConnected ? "Disconnect LinkedIn" : "Connect LinkedIn";
  linkedinState.textContent = linkedinConnected ? "Page reads enabled. Cookies stay in Chrome." : "Not connected";
}

async function loadTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabUrl = tab && tab.url ? tab.url : null;
  domain = tabUrl ? sessionDomainForUrl(tabUrl) : null;
  siteEl.textContent = domain || "not a website";
  sendBtn.disabled = !domain || isLinkedInDomain(domain);
  if (isLinkedInDomain(domain)) show("Use Connect LinkedIn above. LinkedIn cookies stay in Chrome.", "");
}

linkedinBtn.addEventListener("click", async () => {
  try {
    if (linkedinConnected) {
      await chrome.storage.local.set({ linkedinConnected: false });
      await chrome.permissions.remove({ permissions: ["scripting"] });
    } else {
      // Must be requested directly from this user gesture, before async storage.
      const granted = await chrome.permissions.request({ permissions: ["scripting"] });
      await chrome.storage.local.set({ linkedinConnected: granted });
      if (!granted) show("Chrome permission was declined. LinkedIn remains disconnected.", "err");
    }
    await refresh();
  } catch (err) { show(err.message || String(err), "err"); }
});

sendBtn.addEventListener("click", async () => {
  sendBtn.disabled = true;
  show("Sending…", "");
  try {
    const { serverUrl, apiKey } = await chrome.storage.local.get(["serverUrl", "apiKey"]);
    const cookies = await collectSiteCookies(chrome.cookies, tabUrl, domain);
    if (cookies.length === 0) throw new Error(`No cookies for ${domain}. Sign in to the site first.`);
    const saved = await pushSession({ serverUrl, apiKey, domain, cookies });
    const dropped = saved.droppedOversized.length
      ? `\nLeft out (over 4 KB): ${saved.droppedOversized.join(", ")}`
      : "";
    const noun = saved.cookieCount === 1 ? "cookie" : "cookies";
    show(`Saved ${saved.cookieCount} ${noun} for ${saved.domain}.${dropped}`, "ok");
  } catch (err) {
    show(err && err.message ? err.message : String(err), "err");
  } finally {
    sendBtn.disabled = !domain || isLinkedInDomain(domain);
  }
});

saveSettingsBtn.addEventListener("click", async () => {
  await chrome.storage.local.set({ serverUrl: serverInput.value.trim(), apiKey: keyInput.value.trim() });
  saveSettingsBtn.textContent = "Saved";
  setTimeout(() => (saveSettingsBtn.textContent = "Save settings"), 1200);
});

saveBtn.addEventListener("click", async () => {
  const lines = ta.value.split("\n").map((s) => s.trim()).filter(s => s && !isLinkedInDomain(s));
  await chrome.storage.local.set({ allow: lines });
  saveBtn.textContent = "Saved";
  setTimeout(() => (saveBtn.textContent = "Save"), 1200);
});

chrome.storage.onChanged.addListener((changes) => {
  if (changes.connected || changes.allow || changes.linkedinConnected) refresh();
});

refresh();
loadTab();
