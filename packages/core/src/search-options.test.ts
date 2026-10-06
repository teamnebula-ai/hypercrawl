import { describe, it, expect } from "vitest";
import { searchResultLimit, validSearchResultLimit } from "./search-options.js";

describe("search result limit validation", () => {
  it.each([1, 5, 50])("accepts bounded integers: %s", value => expect(validSearchResultLimit(value)).toBe(true));
  it.each([undefined, null, true, "5", 0, -1, 1.5, 51, NaN, Infinity])("rejects non-integers and out-of-range values: %s", value => expect(validSearchResultLimit(value)).toBe(false));
  it("accepts a default or agreeing alias", () => {
    expect(searchResultLimit({})).toBe(5);
    expect(searchResultLimit({limit: 2})).toBe(2);
    expect(searchResultLimit({limit: 3, maxResults: 3})).toBe(3);
    expect(() => searchResultLimit({limit: 3, maxResults: 2})).toThrow("must agree");
    expect(() => searchResultLimit({limit: 0})).toThrow("integers from 1 to 50");
  });
});
