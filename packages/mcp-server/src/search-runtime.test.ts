import {afterEach, describe, expect, it, vi} from "vitest";
import {SearchProviderRecovery, searchAttempt} from "./search-runtime.js";
afterEach(()=>vi.useRealTimers());
describe("provider recovery",()=>{
 it("cools after two failed requests and admits one recovery probe",()=>{
  let now=0;const r=new SearchProviderRecovery(()=>now);const begin=()=>r.begin("a","bing","cfg");
  begin()!.finish(false);expect(begin()).toBeDefined();begin()!.finish(false);expect(begin()).toBeUndefined();
  now=29_999;expect(begin()).toBeUndefined();now=30_000;const probe=begin()!;expect(begin()).toBeUndefined();
  probe.finish(true);expect(begin()).toBeDefined();
 });
 it("reopens for 30 seconds after a failed probe",()=>{
  let now=0;const r=new SearchProviderRecovery(()=>now);const begin=()=>r.begin("a","bing","cfg");
  begin()!.finish(false);begin()!.finish(false);now=30_000;begin()!.finish(false);
  now=59_999;expect(begin()).toBeUndefined();now=60_000;expect(begin()).toBeDefined();
 });
 it("isolates tenant, provider and configuration",()=>{
  const r=new SearchProviderRecovery();r.begin("a","bing","cfg")!.finish(false);r.begin("a","bing","cfg")!.finish(false);
  expect(r.begin("a","bing","cfg")).toBeUndefined();
  for(const args of [["b","bing","cfg"],["a","brave","cfg"],["a","bing","new"]] as const)expect(r.begin(args[0],args[1],args[2])).toBeDefined();
 });
 it("ignores duplicate and stale completion after a newer success",()=>{
  const r=new SearchProviderRecovery();const old=r.begin("a","bing","cfg")!,good=r.begin("a","bing","cfg")!;
  good.finish(true);old.finish(false);old.finish(false);r.begin("a","bing","cfg")!.finish(false);
  expect(r.begin("a","bing","cfg")).toBeDefined();
 });
 it("fences an evicted state and bounds memory",()=>{
  const r=new SearchProviderRecovery(()=>0,2),old=r.begin("a","bing","cfg")!;
  r.begin("b","bing","cfg")!.finish(false);r.begin("c","bing","cfg")!.finish(false);old.finish(false);
  r.begin("a","bing","cfg")!.finish(false);expect(r.begin("a","bing","cfg")).toBeDefined();
 });
});
it("aborts a hanging transport and returns inside its slice",async()=>{
 vi.useFakeTimers();let signal:AbortSignal|undefined;
 const result=searchAttempt(50,"bing",async s=>{signal=s;return await new Promise<string>(()=>{});});
 const verdict=expect(result).rejects.toThrow("timed out");await vi.advanceTimersByTimeAsync(50);await verdict;expect(signal!.aborted).toBe(true);
});
it("honors parent cancellation without waiting for the timer",async()=>{
 const c=new AbortController();let signal:AbortSignal|undefined;
 const result=searchAttempt(5000,"bing",async s=>{signal=s;return await new Promise<string>(()=>{});},c.signal);
 const verdict=expect(result).rejects.toThrow("cancelled");c.abort();await verdict;expect(signal!.aborted).toBe(true);
});
it("does not invoke transport after an already cancelled parent",async()=>{
 const c=new AbortController();c.abort();const run=vi.fn();await expect(searchAttempt(50,"bing",run,c.signal)).rejects.toThrow();expect(run).not.toHaveBeenCalled();
});
it("releases cancelled probes without poisoning provider health",()=>{
 let now=0;const r=new SearchProviderRecovery(()=>now),begin=()=>r.begin("a","bing","cfg");
 begin()!.finish();begin()!.finish(false);expect(begin()).toBeDefined();begin()!.finish(false);
 now=30_000;begin()!.finish();const next=begin()!;expect(next).toBeDefined();next.finish(true);expect(begin()).toBeDefined();
});
