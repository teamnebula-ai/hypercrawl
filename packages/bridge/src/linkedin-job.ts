import { cheerioLoad } from "./lazy-deps.js";
import { isLinkedInJobUrl } from "./protocol.js";

const COMPANY_PATH = /^\/company\/([\w-]+)\/?$/;
const WORKPLACE = /\b(On-site|Hybrid|Remote)\b/i;
const EMPLOYMENT = /\b(Full-time|Part-time|Contract|Temporary|Internship|Volunteer)\b/i;
const PAY = /\$\s?\d[\d,]*(?:\.\d+)?(?:\s*(?:-|–|—|to)\s*\$?\s?\d[\d,]*(?:\.\d+)?)?(?:\s*(?:\/|per)\s*(?:hour|hr|year|yr|month|mo)|\s+an?\s+(?:hour|year|month))?/i;
const POSTED = /(?:reposted|posted)\s+\d+\s+(?:minute|hour|day|week|month|year)s?\s+ago/i;

const clean = (value: string) => value.replace(/\s+/g, " ").trim();

type DomNode = { type: string; data?: string; name?: string; children?: DomNode[] };

/** Visible text with a break between elements, so `Hybrid</div><div>Full-time` stays two words. */
function readableText(root: DomNode | undefined): string {
  if (!root) return "";
  const parts: string[] = [];
  const walk = (node: DomNode) => {
    if (node.type === "text") {
      if (node.data?.trim()) parts.push(node.data);
      return;
    }
    if (node.type !== "tag") return;
    for (const child of node.children ?? []) walk(child);
    parts.push(" ");
  };
  walk(root);
  return clean(parts.join(" "));
}

export interface LinkedInJob {
  title: string;
  company: string;
  companyUrl: string;
  location: string;
  workplaceType: string;
  employmentType: string;
  pay: string;
  postedDate: string;
  description: string;
  easyApply: boolean;
  applyUrl: string;
}

function companyOf(href: string | undefined): { name: string; url: string } | null {
  if (!href) return null;
  try {
    const url = new URL(href, "https://www.linkedin.com/");
    const slug = url.protocol === "https:" && url.hostname === "www.linkedin.com" ? COMPANY_PATH.exec(url.pathname)?.[1] : undefined;
    if (!slug) return null;
    return { name: "", url: `https://www.linkedin.com/company/${slug}/` };
  } catch { return null; }
}

/** An off-LinkedIn https apply target, or the destination wrapped in a LinkedIn `url=` redirect. */
function externalApply(href: string | undefined, depth = 0): string {
  if (!href || depth > 2) return "";
  try {
    const url = new URL(href, "https://www.linkedin.com/");
    if (url.protocol !== "https:" || url.username || url.password || url.href.length > 2000) return "";
    if (url.hostname === "linkedin.com" || url.hostname.endsWith(".linkedin.com")) {
      return externalApply(url.searchParams.get("url") ?? undefined, depth + 1);
    }
    return url.href;
  } catch { return ""; }
}

/**
 * Job detail from a Collector snapshot or the server profile's `<main>`.
 * Missing fields stay empty. Returns null when the page has no job title.
 */
export function extractLinkedInJob(html: string): LinkedInJob | null {
  const $ = cheerioLoad(html);
  const titles = $("h1").toArray().map(el => clean($(el).text())).filter(title => title && !/^(?:search|jobs|linkedin)$/i.test(title));
  const title = (titles[0] ?? "").slice(0, 300);
  if (!title) return null;

  const companyLink = $("a[href]").toArray().map(el => {
    const company = companyOf($(el).attr("href"));
    return company ? { ...company, name: clean($(el).text()).slice(0, 200) } : null;
  }).find(company => company && company.name);
  const head = readableText(($("main").get(0) ?? $.root().get(0)) as DomNode | undefined).slice(0, 2000);
  let location = "";
  $("span, p, div, li").each((_, el) => {
    if (location) return;
    if ($(el).find("h1, a").length) return;
    const text = clean($(el).text());
    if (text.length < 3 || text.length > 120 || !text.includes("·") || !WORKPLACE.test(text)) return;
    const candidate = clean((text.split("·")[0] ?? "").replace(WORKPLACE, "").replace(EMPLOYMENT, ""));
    if (candidate && !WORKPLACE.test(candidate)) location = candidate;
  });
  const workplace = head.match(WORKPLACE)?.[1] ?? "";
  const employment = head.match(EMPLOYMENT)?.[1] ?? "";
  let easyApply = /\bEasy Apply\b/.test(head);
  let applyUrl = "";
  $("a[href]").each((_, el) => {
    const label = clean(`${$(el).text()} ${$(el).attr("aria-label") ?? ""}`);
    if (/\beasy apply\b/i.test(label)) easyApply = true;
    if (!applyUrl && /\bapply\b/i.test(label) && !/\beasy apply\b/i.test(label)) applyUrl = externalApply($(el).attr("href"));
  });

  let description = "";
  const about = $("h1, h2, h3, h4").filter((_, el) => /^about the job$/i.test(clean($(el).text()))).first();
  if (about.length) {
    const parts: string[] = [];
    let sibling = about.next();
    while (sibling.length && parts.join("\n").length < 8000) {
      const tag = String(sibling.prop("tagName") ?? "");
      const children = sibling.children().toArray();
      const text = children.length
        ? children.map(child => clean($(child).text())).filter(Boolean).join("\n")
        : clean(sibling.text());
      if (/^h[1-4]$/i.test(tag) && /^about the company$/i.test(text)) break;
      if (text && !/^about the job$/i.test(text)) parts.push(text);
      sibling = sibling.next();
    }
    description = parts.join("\n").slice(0, 8000);
  }
  if (!description) {
    let best = "";
    $("p").each((_, el) => {
      const text = clean($(el).text());
      if (text.length > best.length) best = text;
    });
    if (best.length >= 80) description = best.slice(0, 8000);
  }

  return {
    title,
    company: companyLink?.name ?? "",
    companyUrl: companyLink?.url ?? "",
    location,
    workplaceType: workplace,
    employmentType: employment,
    pay: head.match(PAY)?.[0]?.replace(/\s+/g, " ").trim() ?? "",
    postedDate: head.match(POSTED)?.[0] ?? "",
    description,
    easyApply,
    applyUrl,
  };
}

/** Structured job fields for a page the job allowlist accepted; otherwise nothing. */
export function linkedInJobFields(url: string, html: string): { job: LinkedInJob } | Record<string, never> {
  if (!isLinkedInJobUrl(url)) return {};
  const job = extractLinkedInJob(html);
  return job ? { job } : {};
}
