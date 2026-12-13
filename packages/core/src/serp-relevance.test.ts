import { describe, it, expect } from "vitest";
import { inferSerpNavigation, normalizeSerpContext, serpResultsDegraded, serpResultsOffTopic, rankContextualSerpResults, rankRelevantSerpResults } from "./serp-relevance.js";

const junk = [{ url: "https://www.pkmn.help/", title: "Pokémon Type Calculator" }];
describe("SERP topic validation", () => {
  it("does not let context add a second site restriction", () => {
    expect(normalizeSerpContext("local models site:other.example flight")).toBe("local models flight");
  });
  it("rejects the unrelated results returned for Instinct's flight research", () => {
    expect(serpResultsOffTopic("loveholidays 35B M5 Max flight", junk)).toBe(true);
  });
  it.each([
    [{ title: "Running local LLMs on an M5 ten-hour flight", url: "https://deploy.live/post" }],
    [{ title: "A journey", snippet: "The loveholidays engineer used an M5 laptop", url: "https://example.org/" }],
    [{ title: "A journey", url: "https://example.org/m5/flight" }],
  ])("keeps title, snippet and URL evidence", result => {
    expect(serpResultsOffTopic("loveholidays 35B M5 Max flight", [result])).toBe(false);
  });
  it("rejects the first-word-only results from Instinct's live Bing probe", () => {
    expect(serpResultsOffTopic("loveholidays 35B M5 Max flight", [
      { title: "loveholidays", url: "https://loveholidays.com/holidays" },
      { title: "Holidays", snippet: "Easy flight and hotel packages", url: "https://loveholidays.ie/" },
    ])).toBe(true);
    expect(serpResultsOffTopic("founder post running local models offline Ollama on a flight", [
      { title: "Founder definition", url: "https://dictionary.test/founder" },
      { title: "Founders Federal Credit Union", url: "https://credit.test/" },
    ])).toBe(true);
  });
  it("rejects generic overlap from an unrelated topical page", () => {
    expect(serpResultsOffTopic("Running local LLMs offline on a ten-hour flight", [
      {
        title: "Running Clubs Near Me | Find Local Group Runs",
        snippet: "Find a local running group near you with weekly coaching and runs.",
        url: "https://www.runninggroups.org/",
      },
    ])).toBe(true);
  });
  it("requires a named device or model when the query names several", () => {
    expect(serpResultsOffTopic("loveholidays 35B M5 Max flight", [
      { title: "loveholidays flight and hotel packages", url: "https://loveholidays.ie" },
    ])).toBe(true);
    expect(serpResultsOffTopic("loveholidays 35B M5 Max flight", [
      { title: "Ten-hour flight", snippet: "I used an M5 Max laptop", url: "https://deploy.live/post" },
    ])).toBe(false);
  });
  it("requires a single model identifier and a topic match", () => {
    const query = "loveholidays M5 Max flight";
    const generic = [{ title: "loveholidays holidays", url: "https://loveholidays.com/" }];
    const topical = [{
      title: "M5 Max flight",
      snippet: "A loveholidays engineer ran a local model offline",
      url: "https://deploy.live/article",
    }];
    expect(serpResultsOffTopic(query, generic)).toBe(true);
    expect(rankRelevantSerpResults(query, generic)).toEqual([]);
    expect(serpResultsOffTopic("M5 Max flight", [{ title: "Buy MacBook Pro M5 Max", url: "https://apple.test" }])).toBe(true);
    expect(serpResultsOffTopic(query, topical)).toBe(false);
    expect(rankRelevantSerpResults(query, topical)).toEqual(topical);
  });
  it("accepts identifier-only comparisons without inventing a topic term", () => {
    expect(serpResultsOffTopic("M5 Pro vs M4 Pro", [
      { title: "M5 Pro vs M4 Pro benchmark", url: "https://example.org/compare" },
    ])).toBe(false);
  });
  it("does not combine one-word matches from unrelated rows", () => {
    expect(serpResultsOffTopic("loveholidays 35B M5 Max flight", [
      { title: "Holiday booking", url: "https://loveholidays.com/" },
      { title: "Flight booking", url: "https://travel.test/" },
    ])).toBe(true);
  });
  it("does not count a requested site as topic evidence", () => {
    expect(serpResultsOffTopic("site:pkmn.help local models flight", junk)).toBe(true);
  });
  it("rejects unrelated short and repeated queries while leaving stopwords alone", () => {
    for (const q of ["hypercrawl", "foo bar", "flight flight flight"])
      expect(serpResultsOffTopic(q, junk)).toBe(true);
    expect(serpResultsOffTopic("what are the", junk)).toBe(false);
  });
  it("does not turn empty results into a relevance failure", () => {
    expect(serpResultsOffTopic("loveholidays models flight", [])).toBe(false);
  });
  it("allows singular and plural variants", () => {
    expect(serpResultsOffTopic("federal agency events", [{ title: "An event", url: "https://example.org" }])).toBe(false);
  });
  it("does not mistake substring overlap for evidence", () => {
    expect(serpResultsOffTopic("local models max", [{ title: "Maxwell", url: "https://example.org/" }])).toBe(true);
  });
  it("keeps non-English vocabulary and fullwidth normalization", () => {
    expect(serpResultsOffTopic("avion modèle voyage", [{ title: "Un modèle", url: "https://ex.org" }])).toBe(false);
    expect(serpResultsOffTopic("ＦＬＩＧＨＴ local models", [{ title: "flight", url: "https://ex.org" }])).toBe(false);
  });
});

describe("individual result relevance", () => {
  const query = "loveholidays 35B M5 Max flight";
  const article = { title: "Local models on an M5 flight", snippet: "A loveholidays engineer used a 35B model", url: "https://deploy.live/article" };
  it("removes company profiles and coincidental model matches from a mixed set", () => {
    expect(rankRelevantSerpResults(query, [
      { title: "loveholidays VP", url: "https://linkedin.com/profile" },
      { title: "Coffee shop salad", snippet: "M5 Max LED bulbs", url: "https://recipes.test" },
      article,
      { title: "Yearbook", snippet: "M5 in Max Arnold", url: "https://yearbooks.test" },
    ])).toEqual([article]);
  });
  it("keeps a topical flight result when it includes a specific anchor", () => {
    expect(rankRelevantSerpResults("Running local LLMs offline on a ten-hour flight", [
      { title: "Running local LLMs on an M5 ten-hour flight", url: "https://deploy.live/post" },
      {
        title: "Running Clubs Near Me | Find Local Group Runs",
        snippet: "Find a local running group near you with weekly coaching and runs.",
        url: "https://www.runninggroups.org/",
      },
    ])).toEqual([{ title: "Running local LLMs on an M5 ten-hour flight", url: "https://deploy.live/post" }]);
  });
  it("ranks stronger query evidence first and keeps equal-score order", () => {
    const weaker = { title: "M5 flight", url: "https://other.test" };
    expect(rankRelevantSerpResults(query, [weaker, article, { ...article, url: "https://copy.test" }]))
      .toEqual([article, { ...article, url: "https://copy.test" }, weaker]);
  });
  it("keeps short and multilingual evidence without substring matches", () => {
    expect(rankRelevantSerpResults("foo bar", junk)).toEqual([]);
    expect(rankRelevantSerpResults("avion modèle voyage", [{ title: "Un modèle", url: "https://ex.org" }])).toHaveLength(1);
    expect(rankRelevantSerpResults("local models max", [{ title: "Maxwell", url: "https://ex.org" }])).toEqual([]);
  });
  it("keeps identifier-only comparison rows", () => {
    const row = { title: "M5 Pro vs M4 Pro benchmark", url: "https://example.org/compare" };
    expect(rankRelevantSerpResults("M5 Pro vs M4 Pro", [row])).toEqual([row]);
  });
  it("preserves multilingual hardware evidence and normalizes fullwidth tokens", () => {
    const translated = { title: "와이파이 없는 10시간", snippet: "M5 Max loveholidays", url: "https://ai.test" };
    expect(rankRelevantSerpResults(query, [translated])).toEqual([translated]);
    expect(rankRelevantSerpResults("ＦＬＩＧＨＴ local models", [{ title: "flight", url: "https://ex.org" }])).toHaveLength(1);
  });
  it("returns no relevant rows for a mismatched set without mutating the input", () => {
    const rows = Object.freeze([Object.freeze({ title: "M5 Max deal", url: "https://shop.test" })]);
    expect(rankRelevantSerpResults(query, rows)).toEqual([]);
    expect(rankRelevantSerpResults(query, [])).toEqual([]);
  });
});

describe("short query evidence", () => {
  const ianaHomepage = {
    title: "Internet Assigned Numbers Authority", url: "https://www.iana.org/",
    snippet: "IANA coordinates DNS, IP addressing, Internet protocols and time zones.",
  };
  const ianaMentions = [
    { title: "IANA Time Zones Database", url: "https://datetime.app/iana-timezones", snippet: "Browse IANA time zones." },
    { title: "IANA.Network - Home", url: "https://www.iana.network/", snippet: "Innovation Across Nucleic Acids (IANA) network." },
    { title: "IETF | Internet Assigned Numbers Authority (IANA) functions", url: "https://www.ietf.org/process/iana/", snippet: "IANA coordinates Internet protocol resources." },
  ];
  it.each(["IANA", "iana", "ＩＡＮＡ", "Internet Assigned Numbers Authority"])("prefers the actual IANA source for entity query %s", query => {
    const rows = Object.freeze([...ianaMentions, ianaHomepage]);
    expect(rankRelevantSerpResults(query, rows)[0]).toBe(ianaHomepage);
    expect(rows.at(-1)).toBe(ianaHomepage);
  });
  it("does not infer source authority from lookalike hosts, paths or tracking parameters", () => {
    const lookalikes = ["https://iana.org.evil.test/", "https://notiana.org/", "https://evil.test/iana.org", "https://evil.test/?url=https://iana.org/"]
      .map(url => ({ ...ianaHomepage, url }));
    expect(rankRelevantSerpResults("IANA", [...lookalikes, ianaHomepage])[0]).toBe(ianaHomepage);
    expect(rankRelevantSerpResults("IANA", ianaMentions)).toEqual(ianaMentions);
  });
  it("keeps topical IANA queries on the existing evidence rule", () => {
    expect(rankRelevantSerpResults("IANA time zones", [...ianaMentions, ianaHomepage])[0]).toBe(ianaMentions[0]);
    expect(rankRelevantSerpResults("IANA network", [ianaHomepage, ...ianaMentions])).toEqual([ianaMentions[1]]);
    const autonomousSystems = { title: "IANA AS numbers", url: "https://article.test/iana-as", snippet: "IANA autonomous system registry." };
    expect(rankRelevantSerpResults("IANA AS", [ianaHomepage, autonomousSystems])[0]).toBe(autonomousSystems);
  });
  it.each(["IANA", "NASA", "SQLite", "AI", "Ollama"])("ranks exact %s evidence before unrelated upstream rows", query => {
    const official = { title: `${query} documentation`, url: `https://${query.toLowerCase()}.org/` };
    const article = { title: `Using ${query}`, url: "https://article.test/overview" };
    expect(rankRelevantSerpResults(query, [...junk, article, official])).toEqual([official, article]);
    expect(serpResultsOffTopic(query, junk)).toBe(true);
  });
  it("requires both terms and does not count a tracking query as topic evidence", () => {
    const query = "python asyncio";
    const useful = { title: "Python asyncio documentation", url: "https://docs.python.org/3/library/asyncio.html" };
    expect(rankRelevantSerpResults(query, [
      { title: "Python homepage", url: "https://python.org/" },
      { title: "Weather today", url: "https://weather.test/?q=python+asyncio" }, useful,
    ])).toEqual([useful]);
  });
  it("preserves site-only queries and requires the topic for short site queries", () => {
    const rows = [{ title: "Welcome", url: "https://docs.example.org/" }];
    expect(rankRelevantSerpResults("site:docs.example.org", rows)).toEqual(rows);
    expect(rankRelevantSerpResults("site:docs.example.org asyncio", rows)).toEqual([]);
  });
  it("prefers the exact topic page over related news while preserving news queries", () => {
    const news = { title: "Changes to HTTP service for example domains - iana.org",
      url: "https://www.iana.org/news/2024/example-domain-http-methods", snippet: "Example domains provide HTTP service." };
    const topic = { title: "Example Domains - iana.org",
      url: "https://www.iana.org/help/example-domains?a", snippet: "Example domains are reserved for documentation." };
    const secondTopic = { ...topic, url: "https://www.iana.org/help/example-domains?5" };
    const rows = Object.freeze([news, topic, secondTopic]);
    expect(rankRelevantSerpResults("site:iana.org example domains", rows)).toEqual([topic, secondTopic, news]);
    expect(rankRelevantSerpResults("site:iana.org changes to HTTP service for example domains", rows)[0]).toBe(news);
    expect(rows[0]).toBe(news);
  });
});

describe("publisher-qualified topic navigation", () => {
  const source = { title: "Root Zone Database - Internet Assigned Numbers Authority", url: "https://www.iana.org/domains/root/db" };
  const reserved = { title: "IANA-managed Reserved Domains", url: "https://www.iana.org/domains/reserved", snippet: "Example domains maintained for documentation." };
  const topic = { title: "Example Domains", url: "https://www.iana.org/help/example-domains", snippet: "Domains for illustrative examples." };
  it("uses an observed publisher to distinguish the exact topic from organization mentions", () => {
    const mention = { title: "Internet Assigned Numbers Authority example domains overview", url: "https://article.test/overview" };
    expect(rankRelevantSerpResults("Internet Assigned Numbers Authority example domains", [mention, source, reserved, topic])[0]).toBe(topic);
  });
  it("works for another publisher, either query order, without hostname rules", () => {
    const index = { title: "Reference index | Acme Data Systems", url: "https://docs.acme.test/reference" };
    const related = { title: "Acme Data Systems connection pooling news", url: "https://docs.acme.test/news" };
    const exact = { title: "Connection Pooling | Acme Data Systems", url: "https://docs.acme.test/pooling" };
    for (const query of ["Acme Data Systems connection pooling", "connection pooling Acme Data Systems"])
      expect(rankRelevantSerpResults(query, [related, index, exact])[0]).toBe(exact);
    expect(rankRelevantSerpResults("Acme Data Systems connection pooling news", [related, index, exact])[0]).toBe(related);
  });
  it("does not infer a publisher from one URL or ambiguous publishers", () => {
    const query = "Internet Assigned Numbers Authority example domains";
    expect(inferSerpNavigation(query, [source, source])).toBeUndefined();
    expect(inferSerpNavigation(query, [source, reserved, { ...source, url: "https://mirror.test/index" },
      { ...reserved, url: "https://mirror.test/reserved" }])).toBeUndefined();
  });
  it.each(['site:iana.org Internet Assigned Numbers Authority example domains',
    'Internet Assigned Numbers Authority "example domains"', 'Internet Assigned Numbers Authority -example domains'])
    ("preserves explicit operators in %s", query => {
      expect(inferSerpNavigation(query, [source, reserved])).toBeUndefined();
    });
  it("does not promote a matching title on another host or admit a missing hardware constraint", () => {
    const spoof = { ...topic, url: "https://iana.org.evil.test/help/example-domains" };
    const mention = { title: "Internet Assigned Numbers Authority example domains overview", url: "https://article.test/overview" };
    expect(rankRelevantSerpResults("Internet Assigned Numbers Authority example domains", [mention, source, reserved, spoof])[0]).toBe(mention);
    expect(rankRelevantSerpResults("Acme M5 Systems connection pooling", [
      { title: "Reference | Acme M5 Systems", url: "https://acme.test/index" },
      { title: "Connection Pooling", url: "https://acme.test/pooling" },
    ])).not.toContainEqual({ title: "Connection Pooling", url: "https://acme.test/pooling" });
  });
});

describe("contextual relevance fallback", () => {
  const query = "loveholidays M5 Max flight";
  const generic = [
    { title: "loveholidays", url: "https://loveholidays.com/holidays" },
    { title: "Holidays", snippet: "Easy flight and hotel packages", url: "https://loveholidays.ie/" },
  ];

  it("ranks a result whose topic context spans title and snippet", () => {
    const contextual = {
      title: "Running local models on a flight",
      snippet: "A loveholidays engineer used a laptop for the trip",
      url: "https://deploy.live/article",
    };
    expect(rankContextualSerpResults(query, [...generic, contextual], "local models offline loveholidays engineer laptop")).toEqual([contextual]);
  });

  it("does not relax an explicit model mismatch", () => {
    expect(rankContextualSerpResults(query, [
      {
        title: "M4 Max flight report",
        snippet: "A loveholidays engineer used the laptop on a flight",
        url: "https://example.org/report",
      },
    ], "local models offline loveholidays engineer laptop")).toEqual([]);
  });

  it("keeps provider order for equal contextual evidence", () => {
    const first = {
      title: "M5 Max flight report",
      snippet: "A loveholidays engineer wrote about the trip",
      url: "https://one.example/report",
    };
    const second = { ...first, url: "https://two.example/report" };
    expect(rankContextualSerpResults(query, [first, second], "local models offline loveholidays engineer")).toEqual([first, second]);
  });

  it("does not turn lexical overlap into a fallback without context", () => {
    const generic = { title: "loveholidays flight and hotel packages", snippet: "Book your next flight with loveholidays today", url: "https://loveholidays.com/" };
    expect(rankContextualSerpResults(query, [generic])).toEqual([]);
    expect(rankContextualSerpResults(query, [generic], "local models offline laptop engineer")).toEqual([]);
  });

  it("requires each quoted phrase, so a shared first name cannot match", () => {
    // 2026-10-13: a person search returned Jeff Bezos pages because "jeff" and
    // "ceo" met the two-term minimum while the quoted names were ignored.
    const query = '"Jeff Cole" "Hidden Level" CEO';
    const bezos = { title: "Jeff Bezos - Wikipedia", snippet: "founder and former CEO of Amazon", url: "https://en.wikipedia.org/wiki/Jeff_Bezos" };
    const cole = { title: "Jeffrey Cole - Founder & CEO, Hidden Level | LinkedIn", snippet: "Jeff Cole, CEO of Hidden Level", url: "https://www.linkedin.com/in/jeffrey-cole-b2907836" };
    const split = { title: "Jeff Smith and Nat Cole at a hidden level", url: "https://example.org/a" };
    expect(rankRelevantSerpResults(query, [bezos, split, cole])).toEqual([cole]);
    expect(serpResultsOffTopic(query, [bezos, split])).toBe(true);
  });

  it("matches a quoted phrase in the URL path as well as in text", () => {
    const row = { title: "Profile", url: "https://www.linkedin.com/in/jeff-cole-123" };
    expect(rankRelevantSerpResults('"Jeff Cole" linkedin', [row])).toEqual([row]);
  });

  it("does not let the contextual fallback admit a row missing a quoted phrase", () => {
    const row = { title: "Hidden Level drone radar", snippet: "Hidden Level radar for airports", url: "https://example.org/hidden-level" };
    expect(rankContextualSerpResults('"Jeff Cole" Hidden Level radar', [row], "airports drone")).toEqual([]);
  });
});

// Captured 2026-10-13 from a production host: Bing answers a throttled exit with
// results for the query's first word only. Person lookups are 3-4 terms, under
// the long-query anchor rule above, so these rows used to pass on "chris" alone.
const bingFirstWordOnly = [
  { title: "Chris - Wikipedia", url: "https://en.wikipedia.org/wiki/Chris" },
  { title: "Chris kids show - YouTube", url: "https://www.youtube.com/@Chriskidsshow" },
  { title: "Chris Hemsworth - Wikipedia", url: "https://en.wikipedia.org/wiki/Chris_Hemsworth" },
];
const skylightRows = [
  { title: "Chris Cairns - CEO at Skylight | The Org", url: "https://theorg.com/org/skylight-digital/org-chart/chris-cairns" },
  { title: "Skylight - Digital government consulting | Team", url: "https://skylight.digital/company/about/" },
];

describe("first-word-only results from a throttled engine", () => {
  it("rejects rows that match only the first word of a person lookup", () => {
    expect(serpResultsOffTopic("Chris Cairns Skylight linkedin", bingFirstWordOnly)).toBe(true);
    expect(serpResultsOffTopic("Jen Leech Truss", [
      { title: "Jen - Wikipedia", url: "https://en.wikipedia.org/wiki/Jen" },
      { title: "Jen & Co. | Vegan Leather Handbags", url: "https://jencohandbag.com/" },
    ])).toBe(true);
  });
  it("keeps real rows and drops the junk when a metasearch node mixes them", () => {
    const ranked = rankRelevantSerpResults("Chris Cairns Skylight linkedin", [...bingFirstWordOnly, ...skylightRows]);
    expect(ranked.map(r => r.url)).toEqual(skylightRows.map(r => r.url));
  });
  it("names the throttled response as degraded, not as a genuine miss", () => {
    expect(serpResultsDegraded("Chris Cairns Skylight linkedin", bingFirstWordOnly)).toBe(true);
    expect(serpResultsDegraded("Chris Cairns Skylight linkedin", [...bingFirstWordOnly, ...skylightRows])).toBe(false);
    expect(serpResultsDegraded("Chris Cairns Skylight linkedin", bingFirstWordOnly.slice(0, 1))).toBe(false);
    expect(serpResultsDegraded("Chris", bingFirstWordOnly)).toBe(false);
  });
  it("still accepts a row that matches a later query word", () => {
    expect(serpResultsOffTopic("Chris Cairns Skylight", [skylightRows[1]!])).toBe(false);
  });
});
