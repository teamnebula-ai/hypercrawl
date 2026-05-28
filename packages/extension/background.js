// HyperCrawl Collector — connects to ws://localhost:9867 and answers cookies.pull
// from chrome.cookies.getAll. Symmetric protocol with @hypercrawl/bridge.

const BRIDGE_URL = "ws://localhost:9867";
let ws = null;
let reconnectMs = 1000;

function setStatus(connected) {
  chrome.storage.local.set({ connected, lastChange: Date.now() });
}

function mapSameSite(s) {
  if (s === "lax") return "Lax";
  if (s === "strict") return "Strict";
  if (s === "no_restriction") return "None";
  return "unspecified";
}

async function handleRequest(req) {
  if (req.type === "ping") return { pong: true };
  if (req.type === "cookies.pull") {
    const stored = await chrome.storage.local.get("allow");
    const allow = stored.allow || [];
    if (allow.length && !allow.includes(req.domain)) {
      throw new Error(`domain ${req.domain} not on Collector allowlist`);
    }
    const raw = await chrome.cookies.getAll({ domain: req.domain });
    return raw.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      expires: c.expirationDate,
      httpOnly: c.httpOnly,
      secure: c.secure,
      sameSite: mapSameSite(c.sameSite),
    }));
  }
  throw new Error(`unknown request type: ${req.type}`);
}

function connect() {
  try {
    ws = new WebSocket(BRIDGE_URL);
  } catch (err) {
    scheduleReconnect();
    return;
  }
  ws.onopen = () => {
    reconnectMs = 1000;
    setStatus(true);
  };
  ws.onclose = () => {
    setStatus(false);
    scheduleReconnect();
  };
  ws.onerror = () => {
    // close handler will run and reconnect; nothing more to do here
  };
  ws.onmessage = async (ev) => {
    let req;
    try {
      req = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (!req || typeof req !== "object" || !req.id || !req.type) return;
    try {
      const result = await handleRequest(req);
      ws.send(JSON.stringify({ id: req.id, ok: true, result }));
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      ws.send(JSON.stringify({ id: req.id, ok: false, error: msg }));
    }
  };
}

function scheduleReconnect() {
  setTimeout(connect, reconnectMs);
  reconnectMs = Math.min(reconnectMs * 2, 15000);
}

connect();
