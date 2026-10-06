/** Search responses use a small default, with an explicit upper bound. */
export const DEFAULT_SEARCH_RESULTS = 5;
export const MAX_SEARCH_RESULTS = 50;

export function validSearchResultLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_SEARCH_RESULTS;
}

/** REST accepts limit as an alias; conflicting values are a caller error. */
export function searchResultLimit(input: { maxResults?: unknown; limit?: unknown }): number {
  for (const value of [input.maxResults, input.limit]) {
    if (value !== undefined && !validSearchResultLimit(value)) {
      throw new Error("maxResults and limit must be integers from 1 to 50");
    }
  }
  if (input.maxResults !== undefined && input.limit !== undefined && input.maxResults !== input.limit) {
    throw new Error("maxResults and limit must agree when both are supplied");
  }
  return (input.maxResults ?? input.limit ?? DEFAULT_SEARCH_RESULTS) as number;
}
