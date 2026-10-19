import { describe, expect, it } from "vitest";
import { normalizeLinkedInReadUrl, isLinkedInPeopleSearchUrl } from "./protocol.js";
import { extractLinkedInConnectionsUrl, extractLinkedInPeople } from "./linkedin-people.js";

const URN = "ACoAAAExampleMemberUrn0001";
const enc = (v: unknown) => encodeURIComponent(JSON.stringify(v));
const search = (query: string) => `https://www.linkedin.com/search/results/people/?${query}`;

describe("LinkedIn connections search URLs", () => {
  it("canonicalises one member's connections list", () => {
    const raw = search(`origin=MEMBER_PROFILE_CANNED_SEARCH&network=${enc(["F", "S"])}&connectionOf=${enc([URN])}`);
    expect(normalizeLinkedInReadUrl(raw)).toBe(search(`connectionOf=${enc([URN])}&network=${enc(["F", "S"])}`));
    expect(isLinkedInPeopleSearchUrl(raw)).toBe(true);
  });

  it("keeps the page number and drops page 1", () => {
    expect(normalizeLinkedInReadUrl(search(`connectionOf=${enc([URN])}&page=3`)))
      .toBe(search(`connectionOf=${enc([URN])}&page=3`));
    expect(normalizeLinkedInReadUrl(search(`connectionOf=${enc([URN])}&page=1`)))
      .toBe(search(`connectionOf=${enc([URN])}`));
  });

  it("accepts the unencoded form LinkedIn shows in the address bar", () => {
    expect(normalizeLinkedInReadUrl(search(`connectionOf=["${URN}"]&network=["F","S","O"]`)))
      .toBe(search(`connectionOf=${enc([URN])}&network=${enc(["F", "S", "O"])}`));
  });

  it.each([
    ["no connectionOf", search(`network=${enc(["F"])}`)],
    ["keyword search", search(`connectionOf=${enc([URN])}&keywords=ceo`)],
    ["tracking token", search(`connectionOf=${enc([URN])}&sid=abc`)],
    ["two members", search(`connectionOf=${enc([URN, URN])}`)],
    ["bad urn", search(`connectionOf=${enc(["../../logout"])}`)],
    ["not json", search(`connectionOf=${URN}`)],
    ["bad network", search(`connectionOf=${enc([URN])}&network=${enc(["X"])}`)],
    ["duplicate network", search(`connectionOf=${enc([URN])}&network=${enc(["F", "F"])}`)],
    ["page zero", search(`connectionOf=${enc([URN])}&page=0`)],
    ["page too high", search(`connectionOf=${enc([URN])}&page=101`)],
    ["repeated param", search(`connectionOf=${enc([URN])}&connectionOf=${enc([URN])}`)],
    ["other search vertical", `https://www.linkedin.com/search/results/companies/?connectionOf=${enc([URN])}`],
    ["fragment", `${search(`connectionOf=${enc([URN])}`)}#x`],
    ["profile with query", "https://www.linkedin.com/in/example/?trk=x"],
  ])("rejects %s", (_name, url) => {
    expect(() => normalizeLinkedInReadUrl(url)).toThrow("collector_url_not_allowed");
  });

  it("still allows the original read pages without a query", () => {
    expect(normalizeLinkedInReadUrl("https://linkedin.com/in/example-user")).toBe("https://www.linkedin.com/in/example-user/");
    expect(isLinkedInPeopleSearchUrl("https://www.linkedin.com/in/example-user/")).toBe(false);
  });
});

// Shape of a sanitized Collector snapshot of a connections search page
// (2026-10 layout): role="listitem" cards, one profile link wrapping the card,
// the name as a nested link inside a paragraph, then degree, headline, location.
const card = (slug: string, name: string, degree: string, headline: string, location: string, extra = "") => `
<div role="listitem"><div><a href="https://www.linkedin.com/in/${slug}/"><div><div>
  <div><p><a href="https://www.linkedin.com/in/${slug}/">${name}<span></span></a><span><span> • ${degree}</span></span></p>
  <div><p><span>${headline}</span></p></div>
  <div><p><span>${location}</span></p></div></div>
</div><div><ul><li></li></ul><div><p>${extra}</p></div></div></div></a></div></div>`;

const page = (cards: string) => `<main><div role="list">${cards}</div><div><a href="https://www.linkedin.com/in/someone-in-a-sidebar/">Sidebar</a></div></main>`;

describe("extractLinkedInPeople", () => {
  it("returns one row per result card with a canonical profile URL", () => {
    const html = page(
      card("jane-doe-123", "Jane Doe", "2nd", "Founder at Example AI", "Portland, Oregon, United States", "Alex and 3 other mutual connections") +
      card("sam-roe", "Sam Roe", "1st", "VP Ops &amp; Strategy", "Remote"),
    );
    expect(extractLinkedInPeople(html)).toEqual([
      { name: "Jane Doe", headline: "Founder at Example AI", location: "Portland, Oregon, United States", degree: "2nd", profileUrl: "https://www.linkedin.com/in/jane-doe-123/" },
      { name: "Sam Roe", headline: "VP Ops & Strategy", location: "Remote", degree: "1st", profileUrl: "https://www.linkedin.com/in/sam-roe/" },
    ]);
  });

  it("deduplicates repeated profiles and skips cards without a profile link", () => {
    const html = page(card("jane-doe-123", "Jane Doe", "2nd", "A", "B") + card("jane-doe-123", "Jane Doe", "2nd", "A", "B") +
      `<div role="listitem"><p>LinkedIn Member</p></div>`);
    expect(extractLinkedInPeople(html)).toHaveLength(1);
  });

  it("leaves missing fields empty instead of guessing", () => {
    const html = page(`<div role="listitem"><a href="https://www.linkedin.com/in/no-details/"><p><a href="https://www.linkedin.com/in/no-details/">No Details</a></p></a></div>`);
    expect(extractLinkedInPeople(html)).toEqual([
      { name: "No Details", headline: "", location: "", degree: "", profileUrl: "https://www.linkedin.com/in/no-details/" },
    ]);
  });

  it("blanks the text fields when a card leads with a mutual-connections line", () => {
    const html = page(`<div role="listitem"><a href="https://www.linkedin.com/in/creator/"><p><a href="https://www.linkedin.com/in/creator/">Alex Roe, Sam Poe &amp; 23 other mutual connections</a></p><p>· 25,266 followers</p></a></div>`);
    expect(extractLinkedInPeople(html)).toEqual([{ name: "", headline: "", location: "", degree: "", profileUrl: "https://www.linkedin.com/in/creator/" }]);
  });
  it("returns an empty list for a page with no result cards", () => {
    expect(extractLinkedInPeople("<main><p>No results found</p></main>")).toEqual([]);
  });
});

describe("extractLinkedInConnectionsUrl", () => {
  const list = search(`connectionOf=${enc([URN])}&network=${enc(["F", "S"])}`);
  it("finds the member's own connections link on a profile, not the mutual-connections link", () => {
    const html = `<main><a href="${search(`connectionOf=${enc([URN])}&network=${enc(["F"])}`)}">Alex and 695 other mutual connections</a>` +
      `<a href="${list}">500+ connections</a></main>`;
    expect(extractLinkedInConnectionsUrl(html)).toBe(list);
  });
  it("returns null when the profile hides its connections or has no link", () => {
    expect(extractLinkedInConnectionsUrl(`<main><span>500+ connections</span></main>`)).toBeNull();
    expect(extractLinkedInConnectionsUrl(`<main><a href="${search("keywords=ceo")}">500+ connections</a></main>`)).toBeNull();
  });
});
