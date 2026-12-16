import { cheerioLoad } from "./lazy-deps.js";
import { linkedInJobFields } from "./linkedin-job.js";
import { isLinkedInPeopleSearchUrl, normalizeLinkedInReadUrl, type LinkedInPerson } from "./protocol.js";

const PROFILE_PATH = /^\/in\/[\w%-]+\/?$/;
const DEGREE = /^(?:•\s*)?(1st|2nd|3rd\+?)$/;
const MAX_PEOPLE = 100;

const clean = (value: string) => value.replace(/\s+/g, " ").trim();

function profileUrl(href: string | undefined): string | null {
  if (!href) return null;
  try {
    const url = new URL(href, "https://www.linkedin.com/");
    if (url.protocol !== "https:" || url.hostname !== "www.linkedin.com" || !PROFILE_PATH.test(url.pathname)) return null;
    return `https://www.linkedin.com${url.pathname.replace(/\/?$/, "/")}`;
  } catch { return null; }
}

/**
 * Parse result cards from a sanitized Collector snapshot of a people search page.
 * Each card is a role="listitem" block: a profile link, the name as a nested link
 * inside a paragraph, a degree badge, then headline and location paragraphs.
 * Missing fields stay empty rather than being guessed from neighbouring text.
 */
export function extractLinkedInPeople(html: string): LinkedInPerson[] {
  const $ = cheerioLoad(html);
  const people: LinkedInPerson[] = [];
  const seen = new Set<string>();
  $('[role="listitem"]').each((_, item) => {
    if (people.length >= MAX_PEOPLE) return false;
    const card = $(item);
    const link = card.find("a[href]").toArray().map(a => profileUrl($(a).attr("href"))).find(Boolean);
    if (!link || seen.has(link)) return;
    seen.add(link);
    const paragraphs = card.find("p").toArray();
    const nameIndex = paragraphs.findIndex(p => $(p).find("a[href]").toArray().some(a => profileUrl($(a).attr("href")) === link));
    const nameP = nameIndex >= 0 ? $(paragraphs[nameIndex]) : undefined;
    // Nested links do not survive HTML parsing intact (the outer card link is
    // re-opened around the name), so read the name from the paragraph text with
    // the degree badge removed rather than from one anchor.
    let degree = "";
    const nameCopy = nameP?.clone();
    nameCopy?.find("span").each((_, span) => {
      const match = DEGREE.exec(clean($(span).text()));
      if (match) { degree ||= match[1] ?? ""; $(span).remove(); }
    });
    const name = nameCopy ? clean(nameCopy.text()) : "";
    const after = nameIndex >= 0 ? paragraphs.slice(nameIndex + 1).map(p => clean($(p).text())).filter(Boolean) : [];
    // Some cards (e.g. creator-mode members) lead with a mutual-connections line
    // instead of the name. Leave the text fields empty rather than mislabel them;
    // the profile URL is still right and enrichment fills the rest.
    if (/\bmutual connections?\b|\bare mutual\b/i.test(name)) {
      people.push({ name: "", headline: "", location: "", degree, profileUrl: link });
      return;
    }
    people.push({ name, headline: after[0] ?? "", location: after[1] ?? "", degree, profileUrl: link });
  });
  return people;
}

/**
 * The structured fields a LinkedIn read adds for its kind of page. A profile's connectionsUrl is
 * null when the member hides the list. The local browser returns text rather than the page, so a
 * list it did not see is left out instead of being reported as hidden.
 */
export function linkedInPageFields(page: { url: string; html: string; source: string }) {
  const connectionsUrl = /\/in\/[\w-]+\/$/.test(page.url) ? extractLinkedInConnectionsUrl(page.html) : undefined;
  return {
    ...(isLinkedInPeopleSearchUrl(page.url) ? { people: extractLinkedInPeople(page.html) } : {}),
    ...(connectionsUrl || (connectionsUrl === null && page.source !== "local-browser") ? { connectionsUrl } : {}),
    ...linkedInJobFields(page.url, page.html),
  };
}

/**
 * The member's own connections list on a profile snapshot: the people-search link
 * whose text names a connection count ("500+ connections"), not the
 * mutual-connections link. Returns the canonical read URL, or null when the
 * profile hides its list.
 */
export function extractLinkedInConnectionsUrl(html: string): string | null {
  const $ = cheerioLoad(html);
  for (const a of $("a[href]").toArray()) {
    const text = clean($(a).text());
    const href = $(a).attr("href") ?? "";
    if (!/\bconnections?\b/i.test(text) || /\bmutual\b/i.test(text) || !isLinkedInPeopleSearchUrl(href)) continue;
    return normalizeLinkedInReadUrl(href);
  }
  return null;
}
