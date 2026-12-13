import type { SerpResult } from "./serp.js";

const STOPWORDS = new Set([
  "a", "an", "as", "at", "be", "by", "do", "if", "in", "is", "it", "of", "on", "or", "so", "to", "us", "vs", "we",
  "the", "and", "for", "are", "but", "not", "you", "all", "any", "can", "had", "her", "was",
  "one", "our", "out", "get", "has", "him", "his", "how", "its", "new", "now", "old",
  "see", "two", "who", "did", "way", "with", "from", "that", "this", "have", "what",
  "when", "where", "which", "your", "about", "into", "than", "then", "them", "these", "some",
]);

// Long natural-language queries contain broad words that are useful for
// ranking but are weak evidence on their own. Keep them in the minimum-match
// score, but require one non-generic query term before accepting a result.
const GENERIC_RELEVANCE_TERMS = new Set([
  "best", "find", "guide", "hour", "hours", "local", "model", "models", "near", "one",
  "running", "search", "time", "times", "use", "used", "using", "way", "work", "working",
]);

function tokens(text: string): string[] {
  return text.normalize("NFKC").toLowerCase()
    .replace(/(?:^|\s)site:[^\s]+/g, " ")
    .match(/[\p{L}\p{N}]+/gu) ?? [];
}

function queryTerms(query: string): string[] {
  return [...new Set(tokens(query).filter(t => t.length >= 2 && !STOPWORDS.has(t)))];
}

/**
 * Quoted phrases in a query, as token runs. A quoted name is a hard constraint:
 * the row must contain its words consecutively in one field.
 */
function quotedPhrases(query: string): string[][] {
  return [...query.normalize("NFKC").matchAll(/["“”]([^"“”]+)["“”]/g)]
    .map(m => tokens(m[1]!))
    .filter(phrase => phrase.length > 0);
}

function containsRun(haystack: readonly string[], phrase: readonly string[]): boolean {
  outer: for (let i = 0; i + phrase.length <= haystack.length; i++) {
    for (let j = 0; j < phrase.length; j++) if (haystack[i + j] !== phrase[j]) continue outer;
    return true;
  }
  return false;
}

/** Every quoted phrase appears, unbroken, in the title, the snippet or the URL. */
function hasQuotedPhrases(phrases: readonly string[][], result: SerpResult): boolean {
  if (phrases.length === 0) return true;
  const fields = [result.title, result.snippet ?? "", destinationEvidence(result.url)].map(tokens);
  return phrases.every(phrase => fields.some(field => containsRun(field, phrase)));
}

function destinationEvidence(url: string): string {
  try { const parsed = new URL(url); return `${parsed.hostname} ${decodeURI(parsed.pathname)}`; }
  catch { return ""; }
}

// An entity's primary source need not repeat its acronym in the title. For
// IANA itself, prefer its published source over lexical mentions/homonyms.
// This is a bounded identity rule, not a general .org/hostname heuristic;
// topical queries still use their existing evidence scores.
function primarySourceHost(query: string): string | undefined {
  const entity = tokens(query).join(" ");
  return entity === "iana" || entity === "internet assigned numbers authority" ? "iana.org" : undefined;
}

function isSourceHost(url: string, host: string | undefined): boolean {
  if (!host) return false;
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return hostname === host || hostname.endsWith(`.${host}`);
  } catch { return false; }
}

function matchedTerms(terms: readonly string[], words: ReadonlySet<string>): string[] {
  return terms.filter(t => words.has(t) || words.has(`${t}s`) ||
    (t.endsWith("s") && words.has(t.slice(0, -1))));
}

/**
 * A throttled engine (Bing, seen on a production host on 2026-10-13) answers a
 * multi-word query with results for its first word only: "Chris Cairns Skylight"
 * returns "Chris - Wikipedia". A row whose only evidence is that first word is
 * the degraded answer, not a weak match.
 */
function firstWordOnly(terms: readonly string[], matches: readonly string[]): boolean {
  return terms.length >= 2 && matches.length === 1 && matches[0] === terms[0];
}

function hasAnchorEvidence(terms: readonly string[], matches: readonly string[]): boolean {
  if (terms.length < 5) return true;
  const anchors = terms.filter(t => /\d/.test(t) || !GENERIC_RELEVANCE_TERMS.has(t));
  return anchors.length === 0 || matches.some(t => anchors.includes(t));
}

/**
 * A model/device identifier is a strong constraint when a query also names a
 * topic. Require both pieces in one row so a brand page that happens to match
 * the first word cannot satisfy a hardware-and-topic search. Identifier-only
 * comparisons such as "M5 Pro vs M4 Pro" stay valid.
 */
function hasIdentifierTopicEvidence(
  identifiers: ReadonlySet<string>,
  topicTerms: readonly string[],
  matches: readonly string[],
  words: ReadonlySet<string>,
): boolean {
  const constrained = identifiers.size >= 2 || (identifiers.size === 1 && topicTerms.length > 0);
  if (!constrained) return true;
  const identifierMatch = matches.some(t => identifiers.has(t) && words.has(t));
  const topicMatch = topicTerms.length === 0 || matches.some(t => topicTerms.includes(t));
  return identifierMatch && topicMatch;
}

function fieldMatches(terms: readonly string[], text: string | undefined): string[] {
  if (!text) return [];
  return matchedTerms(terms, new Set(tokens(text)));
}

export interface SerpNavigation {
  host: string;
  topic: string;
  query: string;
}

function navigationHost(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password || parsed.port) return undefined;
    return parsed.hostname.toLowerCase().replace(/^www\./, "");
  } catch { return undefined; }
}

/** Infer a publisher only from an explicit title suffix, corroborated by another URL. */
export function inferSerpNavigation(query: string, results: readonly SerpResult[]): SerpNavigation | undefined {
  // Operators, quoted phrases and punctuation already express intent; never rewrite them.
  const normalized = query.normalize("NFKC").trim();
  if (!/^[\p{L}\p{N}\s]+$/u.test(normalized)) return undefined;
  const words = tokens(normalized);
  if (words.length < 4 || words.length > 16) return undefined;
  const hints = new Map<string, SerpNavigation>();
  for (const result of results) {
    const host = navigationHost(result.url);
    if (!host || new Set(results.filter(r => navigationHost(r.url) === host).map(r => r.url)).size < 2) continue;
    for (const publisher of result.title.split(/\s+[|–—-]\s+/u).slice(1)) {
      const name = tokens(publisher);
      if (name.length < 2 || name.length > words.length - 2) continue;
      const atStart = words.slice(0, name.length).join(" ") === name.join(" ");
      const atEnd = words.slice(-name.length).join(" ") === name.join(" ");
      if (!atStart && !atEnd) continue;
      const topic = (atStart ? words.slice(name.length) : words.slice(0, -name.length)).join(" ");
      if (queryTerms(topic).length < 2) continue;
      hints.set(`${host}\n${topic}`, { host, topic, query: `site:${host} ${topic}` });
    }
  }
  // Conflicting publisher evidence is not a reason to choose a site for the user.
  return hints.size === 1 ? [...hints.values()][0] : undefined;
}

export function isSerpNavigationTopic(hint: SerpNavigation, result: SerpResult): boolean {
  const title = result.title.split(/\s+[|–—-]\s+/u)[0] ?? "";
  return navigationHost(result.url) === hint.host &&
    queryTerms(title).join(" ") === queryTerms(hint.topic).join(" ");
}

function identifierFamily(identifier: string): string {
  return identifier.replace(/\d+/g, "#").replace(/[^a-z#]/g, "");
}

/** Keep provider retrieval from inheriting a second site restriction from context. */
export function normalizeSerpContext(context?: string): string | undefined {
  const normalized = context?.trim().replace(/(?:^|\s)site:[^\s]+/gi, " ").replace(/\s+/g, " ").trim();
  return normalized || undefined;
}

/**
 * Contextual fallback for an otherwise ambiguous SERP response.
 *
 * The strict ranker above is deliberately conservative: a result must carry a
 * model/device identifier and a topic term in the same row. That prevents a
 * generic brand page from answering a hardware question, but it can also drop
 * the best article when the search engine splits the evidence between its
 * title, snippet, and URL. This ranker keeps that guard as the first choice
 * and only admits a row when its evidence is distributed across the result's
 * context and matches the caller's bounded context hint. Rows with an explicit
 * competing identifier are never admitted.
 */
export function rankContextualSerpResults<T extends SerpResult>(
  query: string,
  results: readonly T[],
  context?: string,
): T[] {
  const terms = [...new Set(tokens(query).filter(t =>
    (t.length >= 3 || /^[a-z]\d$/i.test(t)) && !STOPWORDS.has(t),
  ))];
  if (terms.length < 3 || results.length === 0) return [];

  const identifiers = terms.filter(t => /[a-z]/i.test(t) && /\d/.test(t));
  const qualifiers = new Set(["max", "pro", "ultra", "mini", "plus"]);
  const topicTerms = terms.filter(t => !identifiers.includes(t) && !qualifiers.has(t));
  const contextTerms = [...new Set(tokens(normalizeSerpContext(context) ?? "").filter(t =>
    (t.length >= 3 || /^[a-z]\d$/i.test(t)) && !STOPWORDS.has(t),
  ))].filter(t => !terms.includes(t));
  // Context is an explicit caller signal. Without it, the strict ranker is
  // the only authority; lexical overlap alone is too weak to rescue a row.
  if (contextTerms.length === 0) return [];
  const phrases = quotedPhrases(query);

  return results
    .filter(result => hasQuotedPhrases(phrases, result))
    .map((result, index) => {
      const title = fieldMatches(terms, result.title);
      const snippet = fieldMatches(terms, result.snippet);
      const url = fieldMatches(terms, result.url);
      const contextMatches = [
        ...new Set([
          ...fieldMatches(contextTerms, result.title),
          ...fieldMatches(contextTerms, result.snippet),
          ...fieldMatches(contextTerms, result.url),
        ]),
      ];
      const allMatches = [...new Set([...title, ...snippet, ...url])];
      const resultIdentifiers = [...new Set([
        ...tokens(result.title),
        ...tokens(result.snippet ?? ""),
        ...tokens(result.url),
      ])].filter(t => /[a-z]/i.test(t) && /\d/.test(t));
      const exactIdentifier = resultIdentifiers.some(t => identifiers.includes(t));
      const competingIdentifier = identifiers.some(queryIdentifier => {
        const family = identifierFamily(queryIdentifier);
        const familyMatches = resultIdentifiers.filter(match => identifierFamily(match) === family);
        return familyMatches.some(match => match !== queryIdentifier) && !familyMatches.includes(queryIdentifier);
      });
      if (competingIdentifier && !exactIdentifier) {
        return { result, index, score: -1, accepted: false };
      }

      const topicMatches = allMatches.filter(t => topicTerms.includes(t));
      const fieldCount = [title, snippet, url].filter(matches => matches.length > 0).length;
      const titleScore = title.length * 4;
      const snippetScore = snippet.length * 2;
      const urlScore = url.length;
      const identifierScore = resultIdentifiers.filter(t => identifiers.includes(t)).length * 6;
      const topicScore = topicMatches.length * 2;
      const contextScore = contextMatches.length * 3;
      const phraseBonus = topicTerms.length > 1 &&
        topicTerms.every(t => allMatches.includes(t)) ? 3 : 0;
      const score = titleScore + snippetScore + urlScore + identifierScore + topicScore + contextScore + phraseBonus;

      // If the exact identifier is present, one contextual topic match is
      // enough. Without it, require topic evidence in both human-readable
      // fields; a title or URL that merely repeats a brand name must not win
      // the fallback.
      const accepted = topicTerms.length === 0
        ? exactIdentifier && contextMatches.length > 0 && fieldCount >= 2
        : exactIdentifier
          ? contextMatches.length > 0 && (topicMatches.length > 0 || contextMatches.length >= 2) && fieldCount >= 2
          // Without the named identifier, require the topic to be present in
          // both human-readable fields. A brand repeated in a title and URL
          // is not enough context to answer an ambiguous query.
          : contextMatches.length > 0 && topicMatches.length >= 2 && title.length > 0 && snippet.length > 0;
      return { result, index, score, accepted };
    })
    .filter(row => row.accepted)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(row => row.result);
}

/** Keep useful individual rows and rank stronger query evidence first.
 * Short queries need their one or two meaningful terms in the same row.
 * Model/device identifiers paired with topic terms require
 * an exact identifier and a topic match, beyond hardware qualifiers such as
 * "Max"; identifier-only comparisons remain valid.
 */
export function rankRelevantSerpResults<T extends SerpResult>(query: string, results: readonly T[]): T[] {
  const terms = queryTerms(query);
  if (terms.length === 0) return [...results];
  const short = terms.length < 3;
  const minimum = short ? terms.length : terms.length >= 5 ? 2 : 1;
  const identifiers = new Set(terms.filter(t => /[a-z]/i.test(t) && /\d/.test(t)));
  const qualifiers = new Set(["max", "pro", "ultra", "mini", "plus"]);
  const topicTerms = terms.filter(t => !identifiers.has(t) && !qualifiers.has(t));
  const sourceHost = primarySourceHost(query);
  const phrases = quotedPhrases(query);
  const degraded = serpResultsDegraded(query, results);
  const navigation = inferSerpNavigation(query, results);
  return results.map((result, index) => {
    const destination = destinationEvidence(result.url);
    const words = new Set(tokens(`${result.title} ${result.snippet ?? ""} ${destination}`));
    const matches = matchedTerms(terms, words);
    const accepted = matches.length >= minimum && hasQuotedPhrases(phrases, result) &&
      hasAnchorEvidence(terms, matches) &&
      hasIdentifierTopicEvidence(identifiers, topicTerms, matches, words);
    const score = short
      ? fieldMatches(terms, result.title).length * 4 + fieldMatches(terms, result.snippet).length * 2 + fieldMatches(terms, destination).length
      : matches.reduce((n, t) => n + (identifiers.has(t) ? 3 : 1), 0);
    // A primary topic page can tie related news on term coverage. Ignore the
    // publisher suffix when distinguishing the exact topic from a longer title.
    const titleTopic = result.title.split(/\s+[|–—-]\s+/u)[0] ?? "";
    const exactTitle = Number(terms.length >= 2 && queryTerms(titleTopic).join(" ") === terms.join(" "));
    const navigationTopic = Number(navigation !== undefined && isSerpNavigationTopic(navigation, result));
    return { result, index, accepted, score, exactTitle, navigationTopic, firstOnly: firstWordOnly(terms, matches), primarySource: Number(isSourceHost(result.url, sourceHost)) };
  }).filter((r, _i, rows) => r.accepted &&
    // A throttled engine's whole answer, or its rows mixed into a metasearch
    // response beside rows that match later query words.
    !(r.firstOnly && (degraded || rows.some(o => o.accepted && !o.firstOnly))))
    .sort((a, b) => b.primarySource - a.primarySource || b.navigationTopic - a.navigationTopic || b.score - a.score || b.exactTitle - a.exactTitle || a.index - b.index)
    .map(r => r.result);
}

/**
 * True when an engine returned several rows and every one matches only the
 * query's first word: the engine is throttling this exit, so another exit or
 * engine may answer properly. Callers report it apart from a genuine miss.
 */
export function serpResultsDegraded(query: string, results: readonly SerpResult[]): boolean {
  const terms = queryTerms(query);
  if (terms.length < 2 || results.length < 2) return false;
  return results.every(result => {
    const words = new Set(tokens(`${result.title} ${result.snippet ?? ""} ${destinationEvidence(result.url)}`));
    return firstWordOnly(terms, matchedTerms(terms, words));
  });
}

/** Use the same row-level rule for provider rejection and ranking. */
export function serpResultsOffTopic(query: string, results: readonly SerpResult[]): boolean {
  return results.length > 0 && rankRelevantSerpResults(query, results).length === 0;
}
