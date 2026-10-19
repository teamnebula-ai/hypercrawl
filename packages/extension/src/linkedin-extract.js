// "Scrape this page" on LinkedIn result lists: Sales Navigator lead and account
// searches, Sales Navigator lead lists, and LinkedIn people search.
//
// extractLinkedInRows is injected into the tab's ISOLATED world, so it stays
// self-contained: no imports, no outer variables. Sales Navigator loads results
// as you scroll its results pane, so it scrolls that pane first, within bounds,
// then reads what the page shows. It never reads cookies, storage, form values
// or hidden elements, and links keep only their canonical path.

/** The LinkedIn list pages this extractor understands; anything else uses the generic one. */
export function isLinkedInListUrl(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== "https:" || !/(^|\.)linkedin\.com$/.test(u.hostname)) return false;
  return /^\/(sales\/search\/(people|company)|sales\/lists\/people|search\/results\/people)(\/|$)/.test(u.pathname);
}

export async function extractLinkedInRows(opts) {
  const { maxRows = 100, idleMs = 1500, maxMs = 8000, stepMs = 250 } = opts || {};
  // LinkedIn shows names in aria-hidden spans and repeats them in .visually-hidden ones for screen readers.
  const HIDDEN = "script,style,template,input,textarea,select,option,button,[hidden],[contenteditable],.visually-hidden";
  const path = location.pathname;
  const kind = /^\/sales\/search\/company/.test(path) ? "linkedin_sales_accounts"
    : /^\/sales\/lists\/people/.test(path) ? "linkedin_sales_list"
    : /^\/sales\/search\/people/.test(path) ? "linkedin_sales_people" : "linkedin_people";
  const sales = kind !== "linkedin_people";

  const squash = (s) => (s || "").replace(/\s+/g, " ").trim();
  const shown = (el) => !!el && !el.closest(HIDDEN) && (typeof el.checkVisibility !== "function"
    || el.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
  const text = (el) => (shown(el) ? squash(el.textContent).slice(0, 500) : "");
  function canonical(href) {
    try {
      const u = new URL(href, location.href);
      if (!/(^|\.)linkedin\.com$/.test(u.hostname)) return "";
      const lead = u.pathname.match(/^\/sales\/(lead|people)\/([^,/]+)/);
      if (lead) return `https://www.linkedin.com/sales/lead/${lead[2]}`;
      const company = u.pathname.match(/^\/(sales\/company|company)\/([^,/]+)/);
      if (company) return `https://www.linkedin.com/${company[1]}/${company[2]}`;
      const profile = u.pathname.match(/^\/in\/([^/]+)/);
      if (profile) return `https://www.linkedin.com/in/${profile[1]}/`;
      return "";
    } catch { return ""; }
  }
  const first = (root, selectors) => {
    for (const s of selectors) { const el = root.querySelector(s); const t = text(el); if (t) return { el, t }; }
    return { el: null, t: "" };
  };
  const degreeOf = (s) => (s.match(/\b(1st|2nd|3rd\+?)/) || [])[1] || "";

  function results() {
    if (kind === "linkedin_sales_list") return [...document.querySelectorAll("main table tbody tr")].filter(shown);
    if (sales) return [...document.querySelectorAll("[data-x-search-result]")].map((el) => el.closest("li") || el).filter(shown);
    return [...document.querySelectorAll("main li")].filter((li) => shown(li) && li.querySelector('a[href*="/in/"]')
      && !li.parentElement.closest("li"));
  }

  // Sales Navigator renders more results as its results pane scrolls.
  if (sales) {
    const pane = document.querySelector("#search-results-container")
      || (results()[0] && (function scroller(el) {
        for (let p = el.parentElement; p; p = p.parentElement) if (p.scrollHeight > p.clientHeight + 10) return p;
        return null;
      })(results()[0]));
    if (pane) {
      const start = Date.now(), top = pane.scrollTop;
      let count = results().length, changed = Date.now();
      while (count < maxRows && Date.now() - start < maxMs && Date.now() - changed < idleMs) {
        pane.scrollTop = pane.scrollHeight;
        await new Promise((r) => setTimeout(r, stepMs));
        const now = results().length;
        if (now > count) { count = now; changed = Date.now(); }
      }
      pane.scrollTop = top;
    }
  }

  function person(root) {
    const row = {};
    const nameHit = first(root, sales
      ? ['[data-anonymize="person-name"]']
      : ['.entity-result__title-text a span[aria-hidden="true"]', 'a[href*="/in/"] span[aria-hidden="true"]', 'a[href*="/in/"]']);
    if (!nameHit.t) return null;
    row.name = nameHit.t;
    const link = (nameHit.el.closest("a[href]") || root.querySelector(sales ? 'a[href*="/sales/lead/"]' : 'a[href*="/in/"]'));
    const profileUrl = link ? canonical(link.getAttribute("href")) : "";
    if (profileUrl) row.profileUrl = profileUrl;
    if (sales) {
      const title = first(root, ['[data-anonymize="title"]', '[data-anonymize="job-title"]']).t;
      const company = first(root, ['[data-anonymize="company-name"]']);
      const location = first(root, ['[data-anonymize="location"]']).t;
      const degree = degreeOf(text(root.querySelector(".artdeco-entity-lockup__degree")) || "");
      if (title) row.title = title;
      if (company.t) row.company = company.t;
      if (location) row.location = location;
      if (degree) row.degree = degree;
      const account = company.el && (company.el.closest("a[href]") || company.el.querySelector("a[href]"));
      if (account && company.t) { row.accountName = company.t; const u = canonical(account.getAttribute("href")); if (u) row.accountUrl = u; }
      return row;
    }
    // People search: classes change often, so fall back to the visible lines after the name.
    const lines = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const t = squash(n.textContent);
      if (t && n.parentElement && shown(n.parentElement) && !n.parentElement.closest("button")) lines.push(t);
    }
    const rest = [...new Set(lines)].filter((t) => t !== row.name && !/^[•·]$/.test(t));
    const degreeLine = rest.find((t) => /^[•·]?\s*(1st|2nd|3rd\+?)\b/.test(t)) || text(root.querySelector(".entity-result__badge-text"));
    const degree = degreeOf(degreeLine || "");
    if (degree) row.degree = degree;
    const info = rest.filter((t) => t !== degreeLine && !/^(Connect|Message|Follow|Pending)$/.test(t) && !/degree connection/i.test(t));
    const title = text(root.querySelector(".entity-result__primary-subtitle")) || info[0] || "";
    const location = text(root.querySelector(".entity-result__secondary-subtitle")) || info[info.indexOf(title) + 1] || "";
    if (title) row.title = title;
    if (location) row.location = location;
    const at = title.match(/ at (.+)$/);
    if (at) row.company = at[1];
    return row;
  }

  function account(root) {
    const name = first(root, ['[data-anonymize="company-name"]']);
    if (!name.t) return null;
    const row = { name: name.t };
    const link = name.el.closest("a[href]") || root.querySelector('a[href*="/sales/company/"]');
    const url = link ? canonical(link.getAttribute("href")) : "";
    if (url) row.accountUrl = url;
    const industry = first(root, ['[data-anonymize="industry"]']).t;
    const location = first(root, ['[data-anonymize="location"]']).t;
    const size = first(root, ['[data-anonymize="company-size"]', 'a[href*="employees"]']).t;
    if (industry) row.industry = industry;
    if (location) row.location = location;
    if (size) row.employees = size;
    return row;
  }

  const seen = new Set();
  const rows = [];
  for (const root of results()) {
    const row = kind === "linkedin_sales_accounts" ? account(root) : person(root);
    if (!row) continue;
    const key = row.profileUrl || row.accountUrl || JSON.stringify(row);
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(row);
    if (rows.length >= maxRows) break;
  }
  const page = new URL(location.href);
  for (const key of [...page.searchParams.keys()]) if (/session|token|trk/i.test(key)) page.searchParams.delete(key);
  return { url: page.origin + page.pathname + page.search, title: squash(document.title).slice(0, 300), kind, rows };
}
