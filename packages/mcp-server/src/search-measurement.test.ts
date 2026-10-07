import {expect,it} from "vitest";
import {elapsedMilliseconds,SearchMeasurement} from "./search-measurement.js";
it("measures stages on this operation, counts failed waits and copies diagnostic arrays",async()=>{
 let now=0;const m=new SearchMeasurement(()=>now);
 m.measureSync("cache",()=>{now+=1;});await m.measure("provider",async()=>{now+=10;});m.measureSync("filter",()=>{now+=2;});
 m.attempt("searxng","results",1,8,2);now+=1;
 const first=m.snapshot();expect(first.timings).toEqual({totalMs:14,cacheMs:1,providerMs:10,filterMs:2,captureMs:0,recordMs:0});
 expect(first.providerAttempts).toEqual([{provider:"searxng",outcome:"results",durationMs:12,rawCount:8,acceptedCount:2}]);
 first.providerAttempts[0]!.provider="mutated";expect(m.snapshot().providerAttempts[0]!.provider).toBe("searxng");
 await expect(m.measure("provider",async()=>{now+=5;throw Error("offline");})).rejects.toThrow();expect(m.snapshot().timings.providerMs).toBe(15);
});
it("reports zero provider and filter work for a new cache-only operation",()=>{
 let now=100;const m=new SearchMeasurement(()=>now);m.measureSync("cache",()=>{now+=2;});
 expect(m.snapshot()).toMatchObject({timings:{totalMs:2,cacheMs:2,providerMs:0,filterMs:0},providerAttempts:[]});
});
it.each([[0,0,0],[2,1,0],[0,1.1234,1.123],[0,1.1236,1.124],[100,101,1],[-10,-9,1],[10,10.5,.5],[0,.0004,0],[0,.0006,.001],[0,1.2345,1.235]])("rounds elapsed milliseconds %s -> %s",(start,end,expected)=>expect(elapsedMilliseconds(start,end)).toBe(expected));
