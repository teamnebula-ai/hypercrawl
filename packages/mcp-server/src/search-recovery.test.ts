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

import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js";
import {registerSiteTools, type SiteToolDeps} from "./site-tools.js";
async function native(overrides:Partial<SiteToolDeps>) {
 const server=new McpServer({name:"native-test",version:"0"});
 registerSiteTools(server,{fetchHtml:async()=>"",registry:{recordRequest:async()=>undefined},tenantId:"a",...overrides});
 const [a,b]=InMemoryTransport.createLinkedPair();const client=new Client({name:"test",version:"0"});
 await Promise.all([server.connect(a),client.connect(b)]);return client;
}
const nativeBody=(r:Awaited<ReturnType<Client["callTool"]>>)=>JSON.parse((r.content as {text:string}[])[0]!.text);
it("bounds native JSON hangs, cancels transport and preserves blocked envelopes",async()=>{
 vi.stubEnv("HYPERCRAWL_SEARCH_BUDGET_MS","40");vi.stubEnv("HYPERCRAWL_SEARCH_ENGINE_TIMEOUT_MS","10");let signal:AbortSignal|undefined;
 const c=await native({httpFetch:async(_url,opts)=>{signal=opts?.signal;return await new Promise<string>(()=>{});}});
 try {const body=nativeBody(await c.callTool({name:"hypercrawl_search",arguments:{query:"coffee",provider:"searxng"}}));
 expect(body).toMatchObject({blocked:true,count:0,attempts:1});expect(signal!.aborted).toBe(true);
 } finally {await c.close();}
});
it("rejects native HTTP errors before parsing and cools after two requests",async()=>{
 const fetch=vi.fn(async()=>new Response('{"results":[{"url":"https://coffee.test","title":"Coffee"}]}',{status:503}));vi.stubGlobal("fetch",fetch);
 const c=await native({});try {
 for(let i=0;i<2;i++)expect(nativeBody(await c.callTool({name:"hypercrawl_search",arguments:{query:"coffee",provider:"searxng"}}))).toMatchObject({blocked:true,count:0,attempts:1});
 expect(nativeBody(await c.callTool({name:"hypercrawl_search",arguments:{query:"coffee",provider:"searxng"}}))).toMatchObject({blocked:true,count:0,attempts:0});expect(fetch).toHaveBeenCalledTimes(2);
 } finally {await c.close();}
});
it("keeps native scrape captures inside the same deadline",async()=>{
 vi.stubEnv("HYPERCRAWL_SEARCH_BUDGET_MS","30");vi.stubEnv("HYPERCRAWL_SEARCH_ENGINE_TIMEOUT_MS","10");const signals:AbortSignal[]=[];
 const c=await native({httpFetch:async()=>'{"results":[{"url":"https://coffee.test/1","title":"Coffee"},{"url":"https://coffee.test/2","title":"Coffee"}]}',fetchHtml:async(_url,opts)=>{signals.push(opts!.signal!);return await new Promise<string>(()=>{});}});
 try {const body=nativeBody(await c.callTool({name:"hypercrawl_search",arguments:{query:"coffee",provider:"searxng",scrape:true}}));
 expect(body.count).toBe(2);expect(body.results.every((r:{error?:string})=>Boolean(r.error))).toBe(true);expect(signals.every(s=>s.aborted)).toBe(true);
 } finally {await c.close();}
});
