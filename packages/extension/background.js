// Symmetric protocol with @hypercrawl/bridge. LinkedIn reads stay in Chrome.
import { mapCookie, refuseLinkedInCookies } from "./src/capture.js";
import { createLinkedInReader } from "./src/linkedin-reader.js";
import { createActionHandler } from "./src/actions.js";
import { createFlowLog } from "./src/flow-log.js";
import { createLinkedInRefresher, saveLinkedInLogin } from "./src/linkedin-save.js";
import { applyHostedDefaults } from "./src/hosted-defaults.js";

const BRIDGE_URL = "ws://127.0.0.1:9867";
// The local bridge is reached on events only: browser start, install or update,
// and the popup opening. Nothing polls 127.0.0.1 on a timer. Saved logins go to
// the hosted server over HTTPS, so a closed local bridge costs nothing.
// 0.8.x registered this as a 30-second repeating alarm; it is cleared at load.
const RETIRED_RECONNECT_ALARM = "collector-reconnect";
const LINKEDIN_REFRESH_ALARM = "linkedin-refresh";
let ws = null;
const linkedInReader = createLinkedInReader(chrome);
chrome.storage.onChanged?.addListener(changes => {
  if (changes.linkedinConnected && changes.linkedinConnected.newValue !== true) linkedInReader.cancel();
});
chrome.permissions?.onRemoved?.addListener(removed => {
  if (removed.permissions?.includes("scripting")) linkedInReader.cancel();
});

function setStatus(connected) {
  chrome.storage.local.set({ connected, lastChange: Date.now() });
}

async function handleRequest(req, socket) {
  if (req.type === "ping") return { pong: true };
  if (req.type === "page.read") {
    return linkedInReader.read(req.url, { isConnected: () => ws === socket && socket.readyState === WebSocket.OPEN });
  }
  if (req.type === "cookies.pull") {
    refuseLinkedInCookies(req.domain);
    const stored = await chrome.storage.local.get("allow");
    const allow = Array.isArray(stored.allow) ? stored.allow : [];
    if (typeof req.domain !== "string" || !allow.includes(req.domain)) {
      throw new Error(`domain ${req.domain} not on Collector allowlist`);
    }
    const raw = await chrome.cookies.getAll({ domain: req.domain });
    refuseLinkedInCookies(req.domain, raw);
    return raw.map(mapCookie);
  }
  throw new Error(`unknown request type: ${req.type}`);
}

function socketActive() {
  return ws !== null && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN);
}

// The bridge refuses web-page origins; when the local server sets
// HYPERCRAWL_BRIDGE_TOKEN it also requires that token, which the user pastes into
// Settings. Browsers cannot set WebSocket headers, so it rides in the query string.
async function bridgeUrl() {
  try {
    const { bridgeToken } = await chrome.storage.local.get("bridgeToken");
    const token = typeof bridgeToken === "string" ? bridgeToken.trim() : "";
    return token ? `${BRIDGE_URL}/?token=${encodeURIComponent(token)}` : BRIDGE_URL;
  } catch {
    return BRIDGE_URL;
  }
}

let connecting = false;
function connect() {
  if (socketActive() || connecting) return;
  connecting = true;
  void bridgeUrl().then(url => {
    connecting = false;
    openSocket(url);
  });
}

function openSocket(url) {
  if (socketActive()) return;
  try {
    ws = new WebSocket(url);
  } catch {
    setStatus(false);
    return;
  }
  const socket = ws;
  socket.onopen = () => setStatus(true);
  // No retry timer: the next browser start, install or popup open reconnects.
  socket.onclose = () => {
    if (ws !== socket) return;
    linkedInReader.cancel();
    setStatus(false);
  };
  socket.onerror = () => {
    // The close handler runs next and records the bridge as not running.
  };
  socket.onmessage = async (ev) => {
    if (ws !== socket || typeof ev.data !== "string" || ev.data.length > 8192) return;
    let req;
    try {
      req = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (!req || typeof req !== "object" || typeof req.id !== "string" || !req.id || req.id.length > 128 || typeof req.type !== "string") return;
    try {
      const result = await handleRequest(req, socket);
      if (ws === socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ id: req.id, ok: true, result }));
    } catch (err) {
      const msg = req.type === "page.read"
        ? (err?.code && /^collector_[a-z_]+$/.test(err.code) ? err.code : "collector_unavailable")
        : (err && err.message ? err.message : String(err));
      if (ws === socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ id: req.id, ok: false, error: msg }));
    }
  };
}

async function clearRetiredReconnectAlarm() {
  if (!chrome.alarms?.clear) return;
  await chrome.alarms.clear(RETIRED_RECONNECT_ALARM);
}

// Saves and scrapes run here, so they finish if the popup closes.
const flowLog = createFlowLog({ storage: chrome.storage.local, version: chrome.runtime?.getManifest?.().version ?? "0" });
const handleAction = createActionHandler(chrome, { log: flowLog, userAgent: navigator.userAgent });
chrome.runtime?.onMessage?.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "bridge.connect") {
    connect();
    sendResponse({ ok: true });
    return false;
  }
  if (msg?.type !== "save.login" && msg?.type !== "scrape.page") return false;
  handleAction(msg, sender).then(sendResponse);
  return true;
});

// After a Save LinkedIn login, keep the server's copy current when Chrome's
// li_at or li_a changes, at most once per 10 minutes (linkedin-save.js).
const linkedInRefresher = createLinkedInRefresher({
  storage: chrome.storage.local,
  send: () => flowLog.track("refresh_linkedin", "linkedin.com", () => saveLinkedInLogin({ cookiesApi: chrome.cookies, storage: chrome.storage.local, userAgent: navigator.userAgent }))
    .then(() => {}, err => console.error("LinkedIn login refresh failed", err)),
  schedule: when => chrome.alarms?.create(LINKEDIN_REFRESH_ALARM, { when }),
});

// Registered at top level so Chrome can wake a stopped worker for these events.
chrome.cookies?.onChanged?.addListener(change => {
  linkedInRefresher.onChanged(change).catch(err => console.error("LinkedIn login refresh failed", err));
});
chrome.alarms?.onAlarm.addListener(alarm => {
  if (alarm.name === LINKEDIN_REFRESH_ALARM) linkedInRefresher.flush().catch(err => console.error("LinkedIn login refresh failed", err));
});
chrome.runtime?.onStartup?.addListener(() => connect());
chrome.runtime?.onInstalled?.addListener(() => connect());

clearRetiredReconnectAlarm().catch(err => console.error("Collector could not clear the retired reconnect alarm", err));
connect();
// Installer-provided hosted server and key, used only while the popup Settings are empty.
void applyHostedDefaults({ storage: chrome.storage.local, getURL: p => chrome.runtime.getURL(p) }).catch(() => {});
