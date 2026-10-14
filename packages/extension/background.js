// Symmetric protocol with @hypercrawl/bridge. LinkedIn reads stay in Chrome.
import { mapCookie, refuseLinkedInCookies } from "./src/capture.js";
import { createLinkedInReader } from "./src/linkedin-reader.js";
import { createScrapeHandler } from "./src/scrape-page.js";

const BRIDGE_URL = "ws://127.0.0.1:9867";
// Chrome stops an idle MV3 worker and drops its setTimeout retries with it.
// This alarm wakes the worker every 30 s (Chrome's minimum) to reconnect.
const RECONNECT_ALARM = "collector-reconnect";
let ws = null;
let reconnectMs = 1000;
let reconnectTimer = null;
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

function connect() {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (socketActive()) return;
  try {
    ws = new WebSocket(BRIDGE_URL);
  } catch (err) {
    scheduleReconnect();
    return;
  }
  const socket = ws;
  socket.onopen = () => {
    reconnectMs = 1000;
    setStatus(true);
  };
  socket.onclose = () => {
    if (ws !== socket) return;
    linkedInReader.cancel();
    setStatus(false);
    scheduleReconnect();
  };
  socket.onerror = () => {
    // close handler will run and reconnect; nothing more to do here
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

function scheduleReconnect() {
  if (reconnectTimer !== null) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, reconnectMs);
  reconnectMs = Math.min(reconnectMs * 2, 15000);
}

async function ensureReconnectAlarm() {
  if (!chrome.alarms) return;
  if (await chrome.alarms.get(RECONNECT_ALARM)) return;
  await chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 });
}

// "Scrape this page" runs here, so the upload finishes if the popup closes.
const handleScrape = createScrapeHandler(chrome);
chrome.runtime?.onMessage?.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== "scrape.page") return false;
  handleScrape(msg, sender).then(sendResponse);
  return true;
});

// Registered at top level so Chrome can wake a stopped worker for these events.
chrome.alarms?.onAlarm.addListener(alarm => {
  if (alarm.name === RECONNECT_ALARM) connect();
});
chrome.runtime?.onStartup?.addListener(() => connect());
chrome.runtime?.onInstalled?.addListener(() => connect());

ensureReconnectAlarm().catch(err => console.error("Collector reconnect alarm was not registered", err));
connect();
