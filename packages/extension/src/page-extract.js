// "Scrape this page": the structured rows on the open tab, read in Chrome.
//
// Chrome copies extractPageRows into the page's ISOLATED world, so it must stay
// self-contained: no imports, no outer variables. It reads only what the page
// shows. It never touches cookies, storage, form values, hidden inputs or
// hidden elements, and it returns text and links, never HTML. Links lose their
// query string and fragment, which is where pages put tracking and session tokens.
export function extractPageRows() {
  const MAX_ROWS = 2000, MAX_FIELDS = 64, MAX_VALUE = 4000, MAX_TEXTS = 40, MAX_LINKS = 10;
  const SKIP = "script,style,noscript,template,svg,input,textarea,select,option,button,[contenteditable]:not([contenteditable=false]),[hidden],[aria-hidden=true]";

  const clip = (s) => (s.length > MAX_VALUE ? s.slice(0, MAX_VALUE) : s);
  const squash = (s) => (s || "").replace(/\s+/g, " ").trim();
  const shown = (el) => !el.closest(SKIP) && (typeof el.checkVisibility !== "function"
    || el.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
  function cleanUrl(href) {
    try {
      const u = new URL(href, location.href);
      if (u.protocol !== "https:" && u.protocol !== "http:") return null;
      return u.origin + u.pathname;
    } catch { return null; }
  }
  /** Visible text, one entry per element that directly holds it, in page order. */
  function texts(root) {
    const out = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let last = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      const text = squash(node.textContent);
      if (!parent || !text || !shown(parent)) continue;
      if (parent === last) out[out.length - 1] += " " + text;
      else out.push(text);
      last = parent;
    }
    return [...new Set(out.map(squash))].filter(Boolean);
  }
  function links(root) {
    const anchors = root.matches?.("a[href]") ? [root] : [];
    anchors.push(...root.querySelectorAll("a[href]"));
    return [...new Set(anchors.filter(shown).map((a) => cleanUrl(a.getAttribute("href"))).filter(Boolean))];
  }
  function keyFor(label, index, used) {
    let key = squash(label).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48) || `column_${index + 1}`;
    while (used.has(key)) key = `${key}_${index + 1}`;
    used.add(key);
    return key;
  }

  function fromTable(table) {
    const all = [...table.rows].filter(shown);
    const head = table.tHead?.rows[0] || (all[0] && [...all[0].cells].every((c) => c.tagName === "TH") ? all[0] : null);
    const body = all.filter((r) => r !== head && r.parentElement?.tagName !== "THEAD");
    const used = new Set();
    const width = Math.max(0, ...body.map((r) => r.cells.length));
    const keys = Array.from({ length: Math.min(width, MAX_FIELDS / 2) }, (_, i) =>
      keyFor(head?.cells[i] ? texts(head.cells[i]).join(" ") : "", i, used));
    return body.map((r) => {
      const row = {};
      keys.forEach((key, i) => {
        const cell = r.cells[i];
        if (!cell) return;
        const value = texts(cell).join(" ");
        if (value) row[key] = clip(value);
        const link = links(cell)[0];
        if (link) row[`${key}_url`] = link;
      });
      return row;
    }).filter((row) => Object.keys(row).length > 0);
  }

  function fromCard(card) {
    const row = {};
    const heading = card.querySelector("h1,h2,h3,h4,h5,h6");
    const title = heading && shown(heading) ? texts(heading).join(" ") : "";
    const parts = texts(card).slice(0, MAX_TEXTS);
    const urls = links(card).slice(0, MAX_LINKS);
    if (title || parts[0]) row.title = clip(title || parts[0]);
    if (urls[0]) row.url = urls[0];
    parts.forEach((t, i) => { row[`text_${i + 1}`] = clip(t); });
    urls.slice(1).forEach((u, i) => { row[`link_${i + 2}`] = u; });
    return row;
  }

  /** The largest run of same-shaped siblings that carry text: a result list. */
  function bestCards() {
    let best = null;
    for (const parent of document.body.querySelectorAll("*")) {
      if (parent.children.length < 3 || parent.closest("nav,header,footer,table") || !shown(parent)) continue;
      const groups = new Map();
      for (const child of parent.children) {
        if (!shown(child)) continue;
        const shape = child.tagName + "." + [...child.classList].sort().join(".") + ">" +
          [...child.children].map((c) => c.tagName).join(",");
        groups.set(shape, [...(groups.get(shape) || []), child]);
      }
      for (const members of groups.values()) {
        if (members.length < 3) continue;
        const textLength = members.reduce((n, m) => n + squash(m.textContent).length, 0) / members.length;
        if (textLength < 3) continue;
        const score = members.length * Math.min(textLength, 300) * (members.some((m) => m.querySelector("a[href]")) ? 2 : 1);
        if (!best || score > best.score) best = { score, members };
      }
    }
    return best ? best.members : [];
  }

  const tables = [...document.querySelectorAll("table")].filter((t) => shown(t) && t.rows.length >= 2);
  const table = tables.sort((a, b) => b.rows.length - a.rows.length)[0];
  const cards = bestCards();
  const useTable = table && table.rows.length - 1 >= cards.length;
  const rows = (useTable ? fromTable(table) : cards.map(fromCard))
    .filter((row) => Object.keys(row).length > 0).slice(0, MAX_ROWS);
  const page = new URL(location.href);
  return {
    url: page.origin + page.pathname + page.search,
    title: squash(document.title).slice(0, 300),
    kind: useTable ? "table" : "cards",
    rows,
  };
}
