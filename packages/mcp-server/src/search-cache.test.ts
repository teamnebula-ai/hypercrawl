import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildRestFacadeDeps } from "./rest-wiring.js";
import { handleRest } from "./rest-facade.js";
import type { ServerDeps } from "./index.js";

type CachedAnswer = {results: {title: string}[]; cache: {status: string; ageMs?: number}};
const answer = () => new Response(JSON.stringify({results: Array.from({length:8}, (_,i) => ({url:`https://coffee.test/${i}`, title:`Coffee ${i}`}))}));
function deps(fetchHtml = vi.fn(async () => "")): ServerDeps {
  return {fetchHtml, registry:{recordRequest:async()=>undefined}, tenantId:"local", version:"test"} as unknown as ServerDeps;
}
const request = (key: string, fields = {}) => ({method:"POST", path:"/v1/search", headers:{authorization:`Bearer ${key}`}, body:{query:"coffee", ...fields}});

describe("public search caching", () => {
  beforeEach(() => vi.stubEnv("HYPERCRAWL_SEARXNG_URL", "https://private.test"));
  afterEach(() => {vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks();});
  it("clones cached answers and avoids another provider request", async () => {
    const fetch = vi.fn(async () => answer()); vi.stubGlobal("fetch",fetch);
    const rest = buildRestFacadeDeps(deps(),{});
    const first = await rest.search("coffee",{}) as CachedAnswer;
    expect(first.cache.status).toBe("miss"); first.results[0]!.title = "Mutated";
    const second = await rest.search("coffee",{}) as CachedAnswer;
    expect(second.cache.status).toBe("hit"); expect(second.results[0]!.title).toBe("Coffee 0");
    second.results.length=0;
    expect((await rest.search("coffee",{}) as CachedAnswer).results).toHaveLength(5);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("separates tenants, exact queries, caps, provider preferences and configurations", async () => {
    const fetch=vi.fn(async()=>answer()); vi.stubGlobal("fetch",fetch);
    const rest=buildRestFacadeDeps(deps(),{resolveTenant:async key=>({tenantId:key})});
    await handleRest(request("hc_a"),rest); await handleRest(request("hc_b"),rest);
    await handleRest(request("hc_a",{query:"Coffee"}),rest);
    await handleRest(request("hc_a",{maxResults:1}),rest);
    await handleRest(request("hc_a",{provider:"bing"}),rest);
    vi.stubEnv("HYPERCRAWL_SEARXNG_URL","https://another.test");
    await handleRest(request("hc_a"),rest);
    expect(fetch).toHaveBeenCalledTimes(6);
  });
  it("rechecks authentication and scopes before returning a cached answer", async () => {
    const fetch=vi.fn(async()=>answer()); vi.stubGlobal("fetch",fetch);
    let permissions=["search"];
    const rest=buildRestFacadeDeps(deps(),{resolveTenant:async key=>key==="hc_a"?{tenantId:"a",permissions}:null});
    expect((await handleRest(request("hc_a"),rest)).status).toBe(200);
    permissions=["crawl"];
    expect((await handleRest(request("hc_a"),rest)).status).toBe(403);
    expect((await handleRest(request("hc_bad"),rest)).status).toBe(401);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("bypasses and invalidates the matching cache entry for fresh searches", async () => {
    const fetch=vi.fn(async()=>answer()); vi.stubGlobal("fetch",fetch);
    const rest=buildRestFacadeDeps(deps(),{});
    await rest.search("coffee",{});
    expect((await rest.search("coffee",{cache:false}) as CachedAnswer).cache.status).toBe("bypass");
    expect((await rest.search("coffee",{}) as CachedAnswer).cache.status).toBe("miss");
    expect(fetch).toHaveBeenCalledTimes(3);
  });
  it("expires after 30 seconds without extending the lifetime on a hit", async () => {
    let now=0; vi.spyOn(performance,"now").mockImplementation(()=>now);
    const fetch=vi.fn(async()=>answer()); vi.stubGlobal("fetch",fetch);
    const rest=buildRestFacadeDeps(deps(),{});
    await rest.search("coffee",{}); now=29_000;
    expect((await rest.search("coffee",{}) as CachedAnswer).cache).toMatchObject({status:"hit",ageMs:29_000});
    now=30_000; expect((await rest.search("coffee",{}) as CachedAnswer).cache.status).toBe("miss");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("does not cache browser answers, failed requests or empty results", async () => {
    vi.stubEnv("HYPERCRAWL_SEARXNG_URL","");
    const fetchHtml=vi.fn(async()=>'<a class="result__a" href="https://coffee.test">Coffee</a>');
    const browser=buildRestFacadeDeps(deps(fetchHtml),{});
    expect((await browser.search("coffee",{}) as CachedAnswer).cache.status).toBe("uncached");
    await browser.search("coffee",{}); expect(fetchHtml).toHaveBeenCalledTimes(2);
    vi.stubEnv("HYPERCRAWL_SEARXNG_URL","https://private.test");
    const fetch=vi.fn().mockRejectedValueOnce(new Error("offline")).mockImplementation(async()=>answer()); vi.stubGlobal("fetch",fetch);
    const failing=buildRestFacadeDeps(deps(vi.fn(async()=>{throw new Error("offline");})),{});
    await expect(failing.search("coffee",{})).rejects.toThrow();
    expect((await failing.search("coffee",{}) as CachedAnswer).cache.status).toBe("miss");
    const emptyFetch=vi.fn().mockResolvedValueOnce(new Response('{"results":[]}')).mockImplementation(async()=>answer()); vi.stubGlobal("fetch",emptyFetch);
    const empty=buildRestFacadeDeps(deps(vi.fn(async()=>"<html>"+"x".repeat(6000)+"</html>")),{});
    expect((await empty.search("coffee",{}) as CachedAnswer).cache.status).toBe("uncached");
    expect((await empty.search("coffee",{}) as CachedAnswer).cache.status).toBe("miss");
    expect(emptyFetch).toHaveBeenCalledTimes(2);
  });
  it("never caches an unsuccessful HTTP response even when its body contains rows", async () => {
    const fetch=vi.fn(async()=>new Response(await answer().text(),{status:503})); vi.stubGlobal("fetch",fetch);
    const rest=buildRestFacadeDeps(deps(vi.fn(async()=>'<a class="result__a" href="https://coffee.test">Coffee</a>')),{});
    expect((await rest.search("coffee",{}) as CachedAnswer).cache.status).toBe("uncached");
    await rest.search("coffee",{}); expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("rejects an invalid cache option before dispatch", async () => {
    const fetch=vi.fn(async()=>answer()); vi.stubGlobal("fetch",fetch);
    const rest=buildRestFacadeDeps(deps(),{resolveTenant:async()=>({tenantId:"a"})});
    expect((await handleRest(request("hc_a",{cache:"yes"}),rest)).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });
});

it("fails authentication for an empty resolved tenant before any cached lookup", async () => {
  const rest=buildRestFacadeDeps(deps(),{resolveTenant:async()=>({tenantId:""})});
  expect((await handleRest(request("hc_a"),rest)).status).toBe(401);
});
