import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {buildRestFacadeDeps} from "./rest-wiring.js";
import {handleRest} from "./rest-facade.js";
import type {ServerDeps} from "./index.js";
const bing=(title:string)=>`<li class="b_algo"><h2><a href="https://coffee.test">${title}</a></h2></li>`;
const deps=(fetchHtml:ServerDeps["fetchHtml"])=>({fetchHtml,registry:{recordRequest:async()=>undefined},tenantId:"a",version:"t"} as unknown as ServerDeps);
beforeEach(()=>{vi.stubEnv("HYPERCRAWL_SEARXNG_URL","https://private.test");vi.stubGlobal("fetch",vi.fn(async()=>new Response('{"results":[{"url":"https://coffee.test","title":"Coffee"}]}')));});
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();vi.useRealTimers();});
it("skips a repeatedly unreachable provider while leaving healthy fallback usable",async()=>{
 const html=vi.fn(async():Promise<string>=>{throw Error("offline");});const rest=buildRestFacadeDeps(deps(html),{});
 for(let i=0;i<3;i++)expect(await rest.search("coffee",{provider:"bing",cache:false})).toMatchObject({provider:"searxng"});
 expect(html).toHaveBeenCalledTimes(2);
});
it("does not penalize query-specific off-topic answers",async()=>{
 vi.stubGlobal("fetch",vi.fn(async()=>new Response(JSON.stringify({results:[{url:"https://deploy.live/flight",title:"loveholidays 35B M5 Max flight"}]}))));
 const html=vi.fn(async()=>bing("loveholidays executive profile"));const rest=buildRestFacadeDeps(deps(html),{});
 for(let i=0;i<2;i++)await rest.search("loveholidays 35B M5 Max flight",{provider:"bing",cache:false});
 html.mockImplementation(async()=>bing("Internet Assigned Numbers Authority"));
 expect(await rest.search("Internet Assigned Numbers Authority",{provider:"bing",cache:false})).toMatchObject({provider:"bing"});
});
it("isolates cooldown by verified request tenant",async()=>{
 const html=vi.fn(async():Promise<string>=>{throw Error("offline");});const rest=buildRestFacadeDeps(deps(html),{resolveTenant:async key=>({tenantId:key})});
 const request=(key:string)=>({method:"POST",path:"/v1/search",headers:{authorization:`Bearer ${key}`},body:{query:"coffee",provider:"bing",cache:false}});
 await handleRest(request("hc_a"),rest);await handleRest(request("hc_a"),rest);await handleRest(request("hc_a"),rest);
 await handleRest(request("hc_b"),rest);expect(html).toHaveBeenCalledTimes(3);
});
it("never returns genuine empty when another provider is cooling",async()=>{
 const html=vi.fn(async():Promise<string>=>{throw Error("offline");});const rest=buildRestFacadeDeps(deps(html),{});
 await rest.search("coffee",{provider:"bing",cache:false});await rest.search("coffee",{provider:"bing",cache:false});
 vi.stubGlobal("fetch",vi.fn(async()=>new Response('{"results":[]}')));
 html.mockImplementation(async()=>'<html>'+"x".repeat(6000)+'</html>');
 await expect(rest.search("coffee",{cache:false})).rejects.toThrow(/cooling/);
});
it("bounds a JSON transport even if an injected fetch ignores its signal",async()=>{
 vi.stubEnv("HYPERCRAWL_SEARCH_BUDGET_MS","30");vi.stubEnv("HYPERCRAWL_SEARCH_ENGINE_TIMEOUT_MS","10");
 vi.stubGlobal("fetch",vi.fn(async()=>await new Promise<Response>(()=>{})));
 const rest=buildRestFacadeDeps(deps(async()=>bing("Coffee")),{});
 expect(await rest.search("coffee",{cache:false})).toMatchObject({provider:"bing"});
});
