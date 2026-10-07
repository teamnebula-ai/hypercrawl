import {afterEach,expect,it,vi} from "vitest";
import {buildRestFacadeDeps} from "./rest-wiring.js";
import {SearchFailure} from "./search-measurement.js";
import type {ServerDeps} from "./index.js";
const deps=(html:ServerDeps["fetchHtml"] = async()=>"<h1>Coffee</h1>")=>({fetchHtml:html,registry:{recordRequest:async()=>undefined},tenantId:"a",version:"t"} as unknown as ServerDeps);
type Answer={results:unknown[];timings:{totalMs:number;cacheMs:number;providerMs:number;filterMs:number;fetchMs?:number;convertMs?:number};providerAttempts:{provider:string;outcome:string;rawCount:number;acceptedCount:number}[]};
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();vi.restoreAllMocks();});
it("counts fresh provider/filter work and never reuses historical cache-hit timings",async()=>{
 let now=0;vi.spyOn(performance,"now").mockImplementation(()=>now);vi.stubEnv("HYPERCRAWL_SEARXNG_URL","https://private.test");
 vi.stubGlobal("fetch",vi.fn(async()=>{now+=10;return new Response(JSON.stringify({results:Array.from({length:8},(_,i)=>({url:`https://coffee.test/${i}`,title:"Coffee"}))}));}));
 const rest=buildRestFacadeDeps(deps(),{});const fresh=await rest.search("coffee",{}) as Answer;
 expect(fresh.timings).toMatchObject({totalMs:10,providerMs:10});expect(fresh.results).toHaveLength(5);
 expect(fresh.providerAttempts).toEqual([{provider:"searxng",outcome:"results",durationMs:10,rawCount:8,acceptedCount:8}]);
 now+=20;const hit=await rest.search("coffee",{}) as Answer;expect(hit.timings).toMatchObject({totalMs:0,providerMs:0,filterMs:0});expect(hit.providerAttempts).toEqual([]);
});
it("includes transport and cooldown diagnostics in a failed search without source data",async()=>{
 vi.stubEnv("HYPERCRAWL_SEARXNG_URL","");const rest=buildRestFacadeDeps(deps(async()=>{throw Error("offline");}),{});
 for(let i=0;i<2;i++)await expect(rest.search("private-query-string",{cache:false})).rejects.toBeInstanceOf(SearchFailure);
 try {await rest.search("private-query-string",{cache:false});throw Error("expected failure");}
 catch(e){expect(e).toBeInstanceOf(SearchFailure);const failure=e as SearchFailure;expect(failure.diagnostics.providerAttempts.every(a=>a.outcome==="cooldown")).toBe(true);expect(JSON.stringify(failure.diagnostics)).not.toContain("private-query-string");}
});
it("measures crawl fetch and conversion on success and transport failure",async()=>{
 let now=0;vi.spyOn(performance,"now").mockImplementation(()=>now);const rest=buildRestFacadeDeps(deps(async()=>{now+=12;return "<h1>Coffee</h1>";}),{});
 expect(await rest.crawl("https://coffee.test",{})).toMatchObject({markdown:"# Coffee",timings:{totalMs:12,fetchMs:12,convertMs:0}});
 const bad=buildRestFacadeDeps(deps(async()=>{now+=8;throw Error("offline");}),{});
 expect(await bad.crawl("https://coffee.test",{})).toMatchObject({blocked:true,timings:{totalMs:8,fetchMs:8,convertMs:0}});
});
