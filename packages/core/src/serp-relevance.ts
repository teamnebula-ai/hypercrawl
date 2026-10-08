import type { SerpResult } from "./serp.js";

const STOPWORDS = new Set([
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

function matchedTerms(terms: readonly string[], words: ReadonlySet<string>): string[] {
  return terms.filter(t => words.has(t) || words.has(`${t}s`) ||
    (t.endsWith("s") && words.has(t.slice(0, -1))));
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

  return results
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
 * Short queries remain unfiltered because lexical evidence cannot reject
 * synonyms safely. Model/device identifiers paired with topic terms require
 * an exact identifier and a topic match, beyond hardware qualifiers such as
 * "Max"; identifier-only comparisons remain valid.
 */
export function rankRelevantSerpResults<T extends SerpResult>(query: string, results: readonly T[]): T[] {
  const terms = [...new Set(tokens(query).filter(t => (t.length >= 3 || /^[a-z]\d$/i.test(t)) && !STOPWORDS.has(t)))];
  if (terms.length < 3) return [...results];
  const minimum = terms.length >= 5 ? 2 : 1;
  const identifiers = new Set(terms.filter(t => /[a-z]/i.test(t) && /\d/.test(t)));
  const qualifiers = new Set(["max", "pro", "ultra", "mini", "plus"]);
  const topicTerms = terms.filter(t => !identifiers.has(t) && !qualifiers.has(t));
  return results.map((result, index) => {
    const words = new Set(tokens(`${result.title} ${result.snippet ?? ""} ${result.url}`));
    const matches = matchedTerms(terms, words);
    const accepted = matches.length >= minimum && hasAnchorEvidence(terms, matches) &&
      hasIdentifierTopicEvidence(identifiers, topicTerms, matches, words);
    return { result, index, accepted, score: matches.reduce((n, t) => n + (identifiers.has(t) ? 3 : 1), 0) };
  }).filter(r => r.accepted).sort((a, b) => b.score - a.score || a.index - b.index).map(r => r.result);
}

/** Reject only clear topic mismatches: three distinct useful query words,
 * with no overlap in result titles, snippets or destination URLs. Queries with
 * five useful words require two matches in at least one result.
 * Short queries and synonyms remain for the optional semantic judge to assess.
 */
export function serpResultsOffTopic(query: string, results: readonly SerpResult[]): boolean {
  if (results.length === 0) return false;
  const terms = [...new Set(tokens(query).filter(t => (t.length >= 3 || /^[a-z]\d$/i.test(t)) && !STOPWORDS.has(t)))];
  if (terms.length < 3) return false;
  const minimum = terms.length >= 5 ? 2 : 1;
  // Multiple device/model identifiers are strong constraints. Generic pages
  // matching only a brand plus "flight" do not answer an M5/35B query.
  const identifiers = terms.filter(t => /[a-z]/i.test(t) && /\d/.test(t));
  const qualifiers = new Set(["max", "pro", "ultra", "mini", "plus"]);
  const topicTerms = terms.filter(t => !identifiers.includes(t) && !qualifiers.has(t));
  return !results.some(r => {
    const words = new Set(tokens(`${r.title} ${r.snippet ?? ""} ${r.url}`));
    // Keep singular/plural variations without matching unrelated substrings.
    const matches = matchedTerms(terms, words);
    return matches.length >= minimum && hasAnchorEvidence(terms, matches) &&
      hasIdentifierTopicEvidence(new Set(identifiers), topicTerms, matches, words);
  });
}
