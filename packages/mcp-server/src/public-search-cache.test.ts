import { describe, it, expect } from "vitest";
import { PublicSearchCache, searchStateKey } from "./public-search-cache.js";

const answer = (title = "Coffee") => ({query:"coffee", provider:"searxng", results:[{url:"https://coffee.test",title}]});
describe("bounded public search cache", () => {
  it("evicts least-recently-used entries without refreshing their expiry", () => {
    let now=0;
    const cache=new PublicSearchCache({maxEntries:2,maxAgeMs:10,now:()=>now});
    cache.put("a",answer()); cache.put("b",answer()); now=9; cache.get("a"); cache.put("c",answer());
    expect(cache.get("b")).toBeUndefined(); expect(cache.get("a")).toBeDefined();
    now=10; expect(cache.get("a")).toBeUndefined(); expect(cache.get("c")).toBeDefined();
  });
  it("enforces total and individual UTF-8 byte limits", () => {
    const bytes=Buffer.byteLength(JSON.stringify(answer()))+1;
    const cache=new PublicSearchCache({maxBytes:bytes*2,maxEntryBytes:bytes*2});
    cache.put("a",answer()); cache.put("b",answer()); cache.put("c",answer());
    expect(cache.get("a")).toBeUndefined(); expect(cache.get("b")).toBeDefined();
    expect(cache.put("d",answer("猫".repeat(bytes)))).toBe(false);
    expect(cache.get("d")).toBeUndefined();
    cache.delete("b"); expect(cache.put("e",answer())).toBe(true); expect(cache.get("c")).toBeDefined();
  });
  it("copies the input and each returned value", () => {
    const cache=new PublicSearchCache(); const original=answer(); cache.put("a",original);
    original.results[0]!.title="Changed";
    const hit=cache.get("a")!; expect(hit.answer.results[0]!.title).toBe("Coffee"); hit.answer.results.length=0;
    expect(cache.get("a")!.answer.results).toHaveLength(1);
  });
  it("hashes every scope dimension and preserves the exact query", () => {
    const base=searchStateKey("a","Coffee",undefined,5,"v1");
    expect(base).toMatch(/^[a-f0-9]{64}$/);
    for (const changed of [searchStateKey("b","Coffee",undefined,5,"v1"),searchStateKey("a","coffee",undefined,5,"v1"),searchStateKey("a","Coffee","bing",5,"v1"),searchStateKey("a","Coffee",undefined,1,"v1"),searchStateKey("a","Coffee",undefined,5,"v2")]) expect(changed).not.toBe(base);
  });
});
