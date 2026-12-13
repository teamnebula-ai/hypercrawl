// Reads happen in the user's existing Chrome profile. This module never reads,
// imports, writes, or exports cookies, and never performs page actions.
const MAX_BYTES = 1024 * 1024;
const READ_PATH = /^\/(?:feed\/?|mynetwork(?:\/grow)?\/?|(?:in|company|school)\/[\w-]+\/?)$/;
const PEOPLE_SEARCH_PATH = /^\/search\/results\/people\/?$/;
const JOB_VIEW_PATH = /^\/jobs\/view\/(\d{1,20})\/?$/;
const JOB_SEARCH_PATH = /^\/jobs\/search\/?$/;
const JOB_COLLECTIONS_PATH = /^\/jobs\/collections(?:\/([A-Za-z0-9][\w-]{0,63}))?\/?$/;
const JOB_QUERY_KEYS = new Set(["currentJobId", "keywords", "location", "geoId", "start", "origin"]);
const JOB_TRACKING_KEYS = new Set(["trk", "trackingId", "refId", "eBP", "lipi", "trkEmail", "originalSubdomain", "position", "pageNum", "refresh", "sid"]);
const SEARCH_KEYS = new Set(["connectionOf", "network", "page", "origin"]);
const failure = (code, message) => Object.assign(new Error(message), { code });
const notAllowed = () => failure("collector_url_not_allowed",
  "Only LinkedIn feed, network, profile, company, school, and job pages, or one member's connections search, can be read.");

// Mirrors canonicalJobReadUrl in @hypercrawl/bridge. Keep the query order and
// encoding identical so a Collector tab and the server agree on the page.
function jobText(value) {
  return value.length >= 1 && value.length <= 200 && !/[\u0000-\u001f\u007f<>]/.test(value) && !/:\/\//.test(value);
}
function canonicalJobReadUrl(url, lenient) {
  const view = JOB_VIEW_PATH.exec(url.pathname);
  const collections = JOB_COLLECTIONS_PATH.exec(url.pathname);
  const search = JOB_SEARCH_PATH.test(url.pathname);
  if (!view && !search && !collections) throw notAllowed();
  const keys = [...url.searchParams.keys()];
  if (new Set(keys).size !== keys.length) throw notAllowed();
  if (!lenient && keys.some(key => JOB_TRACKING_KEYS.has(key))) throw notAllowed();
  const identity = keys.filter(key => !JOB_TRACKING_KEYS.has(key));
  if (view) {
    if (identity.length || (!lenient && keys.length)) throw notAllowed();
    return `https://www.linkedin.com/jobs/view/${view[1]}/`;
  }
  if (identity.some(key => !JOB_QUERY_KEYS.has(key))) throw notAllowed();
  const currentJobId = url.searchParams.get("currentJobId");
  if (currentJobId !== null && !/^\d{1,20}$/.test(currentJobId)) throw notAllowed();
  const keywords = url.searchParams.get("keywords");
  if (keywords !== null && !jobText(keywords)) throw notAllowed();
  const location = url.searchParams.get("location");
  if (location !== null && !jobText(location)) throw notAllowed();
  const geoId = url.searchParams.get("geoId");
  if (geoId !== null && !/^\d{1,15}$/.test(geoId)) throw notAllowed();
  const rawStart = url.searchParams.get("start");
  const start = rawStart === null ? null : /^\d{1,4}$/.test(rawStart) ? Number(rawStart) : -1;
  if (start !== null && (start < 0 || start > 1000)) throw notAllowed();
  const origin = url.searchParams.get("origin");
  if (origin !== null && !/^[A-Z0-9_]{1,64}$/.test(origin)) throw notAllowed();
  const slug = collections?.[1];
  const pathname = search ? "/jobs/search/" : slug ? `/jobs/collections/${slug}/` : "/jobs/collections/";
  const pairs = [
    ...(currentJobId ? [["currentJobId", currentJobId]] : []),
    ...(keywords ? [["keywords", keywords]] : []),
    ...(location ? [["location", location]] : []),
    ...(geoId ? [["geoId", geoId]] : []),
    ...(start ? [["start", String(start)]] : []),
    ...(origin ? [["origin", origin]] : []),
  ];
  const query = pairs.map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join("&");
  return `https://www.linkedin.com${pathname}${query ? `?${query}` : ""}`;
}
function isJobReadPath(pathname) {
  return JOB_VIEW_PATH.test(pathname) || JOB_SEARCH_PATH.test(pathname) || JOB_COLLECTIONS_PATH.test(pathname);
}

// Mirrors normalizeLinkedInReadUrl in @hypercrawl/bridge. A requested URL must
// be strict; `lenient` only lets the open tab carry extra parameters LinkedIn
// adds itself (such as sid) while the member, network and page stay identical.
function canonicalPeopleSearch(url, lenient) {
  const keys = [...url.searchParams.keys()];
  if (!lenient && (keys.some(key => !SEARCH_KEYS.has(key)) || new Set(keys).size !== keys.length)) throw notAllowed();
  const json = raw => {
    if (raw === null) return undefined;
    try { return JSON.parse(raw); } catch { throw notAllowed(); }
  };
  const members = json(url.searchParams.get("connectionOf"));
  if (!Array.isArray(members) || members.length !== 1 || typeof members[0] !== "string" || !/^[A-Za-z0-9_-]{10,64}$/.test(members[0])) throw notAllowed();
  const network = json(url.searchParams.get("network"));
  if (network !== undefined && (!Array.isArray(network) || network.length === 0 || network.length > 3
      || new Set(network).size !== network.length || network.some(n => !["F", "S", "O"].includes(n)))) throw notAllowed();
  const rawPage = url.searchParams.get("page");
  const page = rawPage === null ? 1 : /^\d{1,3}$/.test(rawPage) ? Number(rawPage) : 0;
  if (page < 1 || page > 100) throw notAllowed();
  const origin = url.searchParams.get("origin");
  if (origin !== null && !/^[A-Z_]{1,64}$/.test(origin)) throw notAllowed();
  let query = `connectionOf=${encodeURIComponent(JSON.stringify(members))}`;
  if (network !== undefined) query += `&network=${encodeURIComponent(JSON.stringify(network))}`;
  if (page > 1) query += `&page=${page}`;
  return `https://www.linkedin.com/search/results/people/?${query}`;
}

export function linkedInReadUrl(raw, { lenient = false } = {}) {
  let url;
  try { url = new URL(raw); } catch { throw failure("collector_url_not_allowed", "LinkedIn read requires a valid URL."); }
  if (url.protocol !== "https:" || !["linkedin.com", "www.linkedin.com"].includes(url.hostname)
      || url.port || url.username || url.password) throw notAllowed();
  if (PEOPLE_SEARCH_PATH.test(url.pathname)) {
    if (url.hash) throw notAllowed();
    return canonicalPeopleSearch(url, lenient);
  }
  if (isJobReadPath(url.pathname)) {
    if (url.hash && !lenient) throw notAllowed();
    return canonicalJobReadUrl(url, lenient);
  }
  if (url.hash || url.search || !READ_PATH.test(url.pathname)) throw notAllowed();
  url.hostname = "www.linkedin.com";
  url.pathname = url.pathname.replace(/\/?$/, "/");
  return url.href;
}

const tabUrl = raw => linkedInReadUrl(raw, { lenient: true });

// Chrome copies this function into an isolated world. Keep it self-contained;
// returning DOM text does not expose the page's JS variables or browser cookies.
export function snapshotLinkedInPage() {
  const login = document.querySelector('input[type="password"], form[action*="login"], .authwall');
  // Both LinkedIn layouts have navigation to My Network. The classic layout
  // uses a feed link; the newer banner uses a Home button plus messaging and
  // notifications links. Require exact same-site paths in a visible nav.
  const navs = document.querySelectorAll('#global-nav, .global-nav__nav, nav');
  const authenticated = !login && [...navs].some(nav => {
    const style = getComputedStyle(nav);
    if (nav.hidden || nav.getAttribute("aria-hidden") === "true" || style.display === "none" || style.visibility === "hidden"
        || nav.getClientRects().length === 0) return false;
    const paths = new Set();
    for (const anchor of nav.querySelectorAll("a[href]")) {
      try {
        const target = new URL(anchor.getAttribute("href"), location.href);
        if (target.protocol === "https:" && ["linkedin.com", "www.linkedin.com"].includes(target.hostname)
            && !target.port && !target.username && !target.password && !target.search && !target.hash) {
          paths.add(target.pathname.replace(/\/$/, ""));
        }
      } catch { /* Unsupported links do not count as authenticated navigation. */ }
    }
    return paths.has("/mynetwork") && (paths.has("/feed") || (paths.has("/messaging") && paths.has("/notifications")));
  });
  if (!authenticated) return { url: location.href, authenticated: false, authRequired: !!login };
  const source = document.querySelector("main");
  if (!source) return { url: location.href, authenticated: false, authRequired: false };

  // Rebuild the readable DOM with a small tag/attribute allowlist. Form values,
  // hidden content, executable markup, data attributes, and URL query tokens are
  // never copied. Avoid innerHTML snapshots, which can include hydration secrets.
  const skip = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "IFRAME", "FRAME", "OBJECT", "EMBED", "SVG", "CANVAS",
    "FORM", "INPUT", "TEXTAREA", "SELECT", "OPTION", "BUTTON", "LINK", "META", "TEMPLATE"]);
  const tags = new Set(["A", "P", "DIV", "SPAN", "MAIN", "SECTION", "ARTICLE", "HEADER", "FOOTER", "NAV",
    "H1", "H2", "H3", "H4", "H5", "H6", "UL", "OL", "LI", "DL", "DT", "DD", "BR", "HR", "STRONG",
    "EM", "B", "I", "BLOCKQUOTE", "PRE", "CODE", "TABLE", "THEAD", "TBODY", "TR", "TH", "TD", "TIME"]);
  let visited = 0;
  function copy(node) {
    if (++visited > 50000) throw new Error("LinkedIn page exceeds the safe snapshot limit.");
    if (node.nodeType === 3) return document.createTextNode(node.textContent || "");
    if (node.nodeType === 1 && node.tagName === "BUTTON") {
      const jobPage = /^\/jobs\/(?:view\/\d+|search|collections)(?:\/|$)/.test(location.pathname);
      const label = (node.textContent || "").replace(/\s+/g, " ").trim();
      if (jobPage && (label === "Easy Apply" || label === "Apply")) {
        const kept = document.createElement("span");
        kept.textContent = label;
        return kept;
      }
      return null;
    }
    if (node.nodeType !== 1 || skip.has(node.tagName) || node.hidden || node.getAttribute("aria-hidden") === "true"
        || node.hasAttribute("contenteditable") || ["textbox", "dialog"].includes(node.getAttribute("role"))
        || node.getAttribute("aria-modal") === "true") return null;
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden") return null;
    const out = document.createElement(tags.has(node.tagName) ? node.tagName.toLowerCase() : "div");
    // List roles mark result cards on search pages; no other attribute is copied.
    const role = node.getAttribute("role");
    if (role === "list" || role === "listitem") out.setAttribute("role", role);
    if (node.tagName === "A") {
      try {
        const href = new URL(node.getAttribute("href"), location.href);
        const jobPage = /^\/jobs\/(?:view\/\d+|search|collections)(?:\/|$)/.test(location.pathname);
        const label = `${node.textContent || ""} ${node.getAttribute("aria-label") || ""}`.replace(/\s+/g, " ").trim();
        if (href.protocol === "https:" && ["linkedin.com", "www.linkedin.com"].includes(href.hostname)
            && !href.username && !href.password && !href.port
            && /^\/(?:(?:in|company|school)\/[\w-]+|feed|mynetwork(?:\/grow)?|jobs\/view\/\d+|jobs\/search|jobs\/collections(?:\/[\w-]+)?)\/?$/.test(href.pathname)) {
          href.search = ""; href.hash = "";
          out.setAttribute("href", href.href);
        } else if (jobPage && href.protocol === "https:" && !href.username && !href.password && !href.port && /\bapply\b/i.test(label)) {
          // An external apply target. LinkedIn sometimes wraps it in its own
          // redirect; keep the destination, not the tracking wrapper.
          let dest = href;
          if (["linkedin.com", "www.linkedin.com"].includes(href.hostname)) {
            const embedded = href.searchParams.get("url");
            try { dest = embedded ? new URL(embedded) : null; } catch { dest = null; }
          }
          if (dest && dest.protocol === "https:" && !dest.username && !dest.password
              && !["linkedin.com", "www.linkedin.com"].includes(dest.hostname) && dest.href.length <= 2000) {
            out.setAttribute("href", dest.href);
          }
        } else if (href.protocol === "https:" && ["linkedin.com", "www.linkedin.com"].includes(href.hostname)
            && !href.username && !href.password && !href.port && /^\/search\/results\/people\/?$/.test(href.pathname)
            && href.searchParams.has("connectionOf")) {
          // A profile's "N connections" link. Keep only the member and network
          // filters; tracking parameters are dropped like every other link.
          const kept = new URL("https://www.linkedin.com/search/results/people/");
          for (const key of ["connectionOf", "network"]) {
            const value = href.searchParams.get(key);
            if (value !== null) kept.searchParams.set(key, value);
          }
          out.setAttribute("href", kept.href);
        }
      } catch { /* Leave unsupported links as text. */ }
    }
    for (const child of node.childNodes) {
      const clean = copy(child);
      if (clean) out.appendChild(clean);
    }
    return out;
  }
  const clean = copy(source);
  const result = {
    url: location.href,
    title: document.title.slice(0, 256),
    html: clean.outerHTML,
    text: clean.textContent.replace(/\s+/g, " ").trim(),
    authenticated: true,
    source: "chrome-profile",
  };
  if (new TextEncoder().encode(JSON.stringify(result)).length > 1024 * 1024) {
    throw new Error("LinkedIn page exceeds the safe snapshot limit.");
  }
  return result;
}

export function createLinkedInReader(api, { timeoutMs = 20000, pollMs = 200 } = {}) {
  let active = null;
  const pause = () => new Promise(resolve => setTimeout(resolve, pollMs));
  async function consent() {
    const stored = await api.storage.local.get("linkedinConnected");
    if (stored.linkedinConnected !== true) throw failure("collector_not_enabled", "Connect LinkedIn in the Collector popup to read your current Chrome session.");
    if (!await api.permissions.contains({ permissions: ["scripting"] })) throw failure("collector_permission_required", "Connect LinkedIn in the Collector popup to grant Chrome permission.");
  }
  async function read(rawUrl, { isConnected = () => true } = {}) {
    const url = linkedInReadUrl(rawUrl);
    if (active) throw failure("collector_busy", "A LinkedIn read is already in progress. Try again after it finishes.");
    let rejectCanceled;
    const canceled = new Promise((_, reject) => { rejectCanceled = reject; });
    const op = { stopped: false, owned: null, closing: null, cancel: null };
    active = op;
    const check = () => {
      if (op.stopped || !isConnected()) throw failure("collector_unavailable", "LinkedIn read was canceled or the bridge disconnected.");
    };
    const closeOwned = async () => {
      if (op.owned !== null && !op.closing) {
        op.closing = api.tabs.remove(op.owned).catch(() => {});
      }
      if (op.closing) await op.closing;
    };
    op.cancel = (code, reason) => {
      if (op.stopped) return;
      op.stopped = true;
      void closeOwned();
      rejectCanceled(failure(code, reason));
    };
    const timer = setTimeout(() => op.cancel("collector_timeout", "LinkedIn read timed out. Your existing tabs were left open."), timeoutMs);
    const task = (async () => {
      try {
        await consent(); check();
        const tabs = await api.tabs.query({ url: ["https://www.linkedin.com/*", "https://linkedin.com/*"] });
        check();
        let tab = tabs.find(candidate => {
          try { return candidate.id !== undefined && !candidate.incognito && tabUrl(candidate.url) === url; }
          catch { return false; }
        });
        if (!tab) {
          tab = await api.tabs.create({ url, active: false });
          if (Number.isInteger(tab.id)) op.owned = tab.id;
          check();
        }
        if (!Number.isInteger(tab.id)) throw new Error("Chrome did not return a readable tab.");
        while (true) {
          check();
          const current = await api.tabs.get(tab.id); check();
          if (current.incognito) throw new Error("LinkedIn reads do not use incognito tabs.");
          // The requested page must stay put. Reject login, checkpoints, and any
          // redirect before injecting or returning data.
          if (current.url && current.url !== "about:blank" && tabUrl(current.url) !== url) {
            throw failure("collector_navigation_changed", "LinkedIn navigated away from the requested page. Sign in on the normal website.");
          }
          if (current.pendingUrl && tabUrl(current.pendingUrl) !== url) {
            throw failure("collector_navigation_changed", "LinkedIn is redirecting away from the requested page.");
          }
          if (current.status !== "complete" || !current.url || current.url === "about:blank") { await pause(); continue; }
          await consent(); check();
          const frames = await api.scripting.executeScript({ target: { tabId: tab.id }, world: "ISOLATED", func: snapshotLinkedInPage });
          check();
          if (!Array.isArray(frames) || frames.length !== 1 || frames[0].frameId !== 0) {
            throw new Error("Chrome returned an invalid LinkedIn snapshot.");
          }
          const result = frames[0].result;
          if (!result || tabUrl(result.url) !== url) throw failure("collector_navigation_changed", "LinkedIn snapshot URL changed.");
          if (result.authRequired) throw failure("collector_auth_required", "LinkedIn needs sign-in. Open linkedin.com in your normal Chrome profile.");
          if (result.authenticated !== true) { await pause(); continue; }
          if (result.source !== "chrome-profile" || typeof result.title !== "string" || typeof result.html !== "string"
              || typeof result.text !== "string") {
            throw new Error("Chrome returned an invalid or oversized LinkedIn snapshot.");
          }
          if (new TextEncoder().encode(JSON.stringify(result)).length > MAX_BYTES) throw failure("collector_page_too_large", "Chrome returned an oversized LinkedIn snapshot.");
          const finalTab = await api.tabs.get(tab.id); check();
          if (tabUrl(finalTab.url) !== url || finalTab.pendingUrl || finalTab.incognito) {
            throw failure("collector_navigation_changed", "LinkedIn navigated during the read.");
          }
          await consent(); check();
          return { url, title: result.title, html: result.html, text: result.text, authenticated: true, source: "chrome-profile" };
        }
      } finally {
        await closeOwned();
        clearTimeout(timer);
        if (active === op) active = null;
      }
    })();
    return Promise.race([task, canceled]);
  }
  return { read, cancel: () => active?.cancel("collector_unavailable", "LinkedIn read canceled because the bridge disconnected.") };
}
