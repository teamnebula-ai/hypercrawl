import { createServer } from "node:http";
import { afterAll, beforeAll, afterEach, describe, expect, it, vi } from "vitest";
import { createNebosCredentialHandler, assertBrokerAuthConfiguration } from "./nebos-credentials.js";
import type { NebosCredentialStore } from "@hypercrawl/registry";
const list=vi.fn(async()=>[]);
const create=vi.fn(async()=>({ duplicate:false, id:"11111111-1111-4111-a111-111111111111", key:"hc_" + "a".repeat(48), name:"Agent", createdAt:new Date(), expiresAt:null }));
const makePermanent=vi.fn(async()=>true);
const store={list, create, revoke:vi.fn(async()=>false), makePermanent} as unknown as NebosCredentialStore;
const server=createServer(createNebosCredentialHandler(store));
let base:string;
beforeAll(async()=>{ await new Promise<void>(r=>server.listen(0,"127.0.0.1",r)); const address=server.address(); if (!address || typeof address === "string") throw new Error(); base=`http://127.0.0.1:${address.port}`; });
afterAll(async()=>{await new Promise<void>(r=>server.close(()=>r()));});
afterEach(()=>{vi.unstubAllEnvs();vi.clearAllMocks();});
function request(path="/list",auth="Bearer broker-test",body:unknown={tenantId:"tenant",actorId:"actor"}) {
 return fetch(`${base}/internal/mcp-credentials${path}`,{method:"POST",headers:{Authorization:auth},body:JSON.stringify(body)});
}
describe("NEBOS broker HTTP gate",()=>{
 it("does not allow absent config, the MCP service token, or a personal key",async()=>{
   vi.stubEnv("HYPERCRAWL_PROVISIONING_TOKEN","");
   expect((await request()).status).toBe(401);
   vi.stubEnv("HYPERCRAWL_PROVISIONING_TOKEN","broker-test");
   for(const token of ["Bearer hc_abc","Bearer shared-mcp-token",""]) expect((await request("/list",token)).status).toBe(401);
   expect(list).not.toHaveBeenCalled();
 });
 it("scopes broker calls to validated owners and never caches responses",async()=>{
   vi.stubEnv("HYPERCRAWL_PROVISIONING_TOKEN","broker-test");
   const response=await request();expect(response.status).toBe(200);expect(response.headers.get("Cache-Control")).toBe("no-store");
   expect(list).toHaveBeenCalledWith({tenantId:"tenant",actorId:"actor"});
   expect((await request("/list","Bearer broker-test",{tenantId:"tenant",actorId:"nebos:spoof"})).status).toBe(400);
   expect((await request("/revoke","Bearer broker-test",{tenantId:"tenant",actorId:"actor",id:"bad"})).status).toBe(400);
 });
 it("forwards the permanent choice and validates it before issuing a key",async()=>{
   vi.stubEnv("HYPERCRAWL_PROVISIONING_TOKEN","broker-test");
   const body={tenantId:"tenant",actorId:"actor",name:"Agent",requestId:"11111111-1111-4111-a111-111111111111",neverExpires:true};
   expect((await request("","Bearer broker-test",body)).status).toBe(201);
   expect(create).toHaveBeenCalledWith({tenantId:"tenant",actorId:"actor"},"Agent",body.requestId,true);
   expect((await request("","Bearer broker-test",{...body,neverExpires:"true"})).status).toBe(400);
   expect(create).toHaveBeenCalledTimes(1);
 });
 it("makes only an owner-selected credential permanent",async()=>{
   vi.stubEnv("HYPERCRAWL_PROVISIONING_TOKEN","broker-test");
   const id="11111111-1111-4111-a111-111111111111";
   expect((await request("/make-permanent","Bearer broker-test",{tenantId:"tenant",actorId:"actor",id})).status).toBe(200);
   expect(makePermanent).toHaveBeenCalledWith({tenantId:"tenant",actorId:"actor"},id);
   expect((await request("/make-permanent","Bearer broker-test",{tenantId:"tenant",actorId:"actor",id:"bad"})).status).toBe(400);
 });
});

it("refuses personal provisioning while the development auth bypass is enabled",()=>{
 vi.stubEnv("HYPERCRAWL_PROVISIONING_TOKEN","broker-test");
 vi.stubEnv("HYPERCRAWL_AUTH_DISABLED","1");
 expect(()=>assertBrokerAuthConfiguration()).toThrow("HYPERCRAWL_AUTH_DISABLED=0");
 vi.stubEnv("HYPERCRAWL_AUTH_DISABLED","0");
 expect(()=>assertBrokerAuthConfiguration()).not.toThrow();
});
