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
  return !results.some(r => {
    const words = new Set(tokens(`${r.title} ${r.snippet ?? ""} ${r.url}`));
    // Keep singular/plural variations without matching unrelated substrings.
    const matches = terms.filter(t => words.has(t) || words.has(`${t}s`) ||
      (t.endsWith("s") && words.has(t.slice(0, -1))));
    return matches.length >= minimum &&
      (identifiers.length < 2 || identifiers.some(t => words.has(t)));
  });
}
