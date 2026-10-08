import type { SerpResult } from "./serp.js";

const STOPWORDS = new Set([
  "the", "and", "for", "are", "but", "not", "you", "all", "any", "can", "had", "her", "was",
  "one", "our", "out", "get", "has", "him", "his", "how", "its", "new", "now", "old",
  "see", "two", "who", "did", "way", "with", "from", "that", "this", "have", "what",
  "when", "where", "which", "your", "about", "into", "than", "then", "them", "these", "some",
]);

function tokens(text: string): string[] {
  return text.normalize("NFKC").toLowerCase()
    .replace(/(?:^|\s)site:[^\s]+/g, " ")
    .match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Keep useful individual rows and rank stronger query evidence first.
 * Short queries remain unfiltered because lexical evidence cannot reject
 * synonyms safely. Model/device identifiers require an exact identifier and,
 * when the query has topic words, a topic term beyond qualifiers such as
 * "Max".
 */
export function rankRelevantSerpResults<T extends SerpResult>(query: string, results: readonly T[]): T[] {
  const queryWords = tokens(query);
  const terms = [...new Set(queryWords.filter(t => (t.length >= 3 || /^[a-z]\d$/i.test(t)) && !STOPWORDS.has(t)))];
  if (terms.length < 3) return [...results];
  const minimum = terms.length >= 5 ? 2 : 1;
  const identifiers = new Set(terms.filter(t => /[a-z]/i.test(t) && /\d/.test(t)));
  const qualifiers = new Set(["max", "pro", "ultra", "mini", "plus"]);
  const topicTerms = terms.filter(t => !identifiers.has(t) && !qualifiers.has(t));
  const variants = queryWords.flatMap((word, i) => identifiers.has(word) && qualifiers.has(queryWords[i + 1] ?? "")
    ? [[word, queryWords[i + 1]!] as const] : []);
  return results.map((result, index) => {
    const rowWords = tokens(`${result.title} ${result.snippet ?? ""} ${result.url}`);
    const words = new Set(rowWords);
    // A stated alternative variant contradicts the requested device. Omitted
    // qualifiers remain uncertain; comparisons mentioning both remain eligible.
    const conflictingVariant = variants.some(([identifier, qualifier]) => {
      const stated = rowWords.flatMap((word, i) => word === identifier && qualifiers.has(rowWords[i + 1] ?? "")
        ? [rowWords[i + 1]!] : []);
      return stated.length > 0 && !stated.includes(qualifier);
    });
    const matches = terms.filter(t => words.has(t) || words.has(`${t}s`) ||
      (t.endsWith("s") && words.has(t.slice(0, -1))));
    const hasIdentifierEvidence = identifiers.size === 0 || matches.some(t => identifiers.has(t));
    const hasTopicEvidence = topicTerms.length === 0 || matches.some(t => topicTerms.includes(t));
    const accepted = !conflictingVariant && matches.length >= minimum &&
      hasIdentifierEvidence && hasTopicEvidence;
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
  // Device/model identifiers are strong constraints. Generic pages matching
  // only a brand plus "flight" do not answer an M5 query.
  const identifiers = terms.filter(t => /[a-z]/i.test(t) && /\d/.test(t));
  const qualifiers = new Set(["max", "pro", "ultra", "mini", "plus"]);
  const topicTerms = terms.filter(t => !identifiers.includes(t) && !qualifiers.has(t));
  return !results.some(r => {
    const words = new Set(tokens(`${r.title} ${r.snippet ?? ""} ${r.url}`));
    // Keep singular/plural variations without matching unrelated substrings.
    const matches = terms.filter(t => words.has(t) || words.has(`${t}s`) ||
      (t.endsWith("s") && words.has(t.slice(0, -1))));
    return matches.length >= minimum &&
      (identifiers.length === 0 || matches.some(t => identifiers.includes(t))) &&
      (topicTerms.length === 0 || matches.some(t => topicTerms.includes(t)));
  });
}
