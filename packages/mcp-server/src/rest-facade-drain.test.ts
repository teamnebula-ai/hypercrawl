import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { createRestFacade } from "./rest-facade.js";

function fixture(crawl: () => Promise<unknown> = async () => ({})) {
  const req = Object.assign(new EventEmitter(), { method: "POST", url: "/v1/crawl",
    headers: { authorization: "Bearer fixture", "content-type": "application/json" }, socket: {}, destroy: vi.fn() });
  const res = { headersSent: false, statusCode: 0, setHeader: vi.fn(),
    end: vi.fn(function () { res.headersSent = true; }) };
  const handler = createRestFacade({ resolveTenant: async () => ({ tenantId: "tenant-a" }), crawl } as never);
  return { req, res, handler };
}

describe("REST facade process ownership", () => {
  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])("rejects invalid body limit %s", (maxBodyBytes) => {
    expect(() => createRestFacade({} as never, { maxBodyBytes })).toThrow("positive safe integer");
  });
  it("returns a promise through handler completion", async () => {
    let release!: () => void; const wait = new Promise<void>((resolve) => { release = resolve; });
    const f = fixture(async () => { await wait; return {}; });
    let done = false; const result = f.handler(f.req as never, f.res as never).then(() => { done = true; });
    f.req.emit("data", Buffer.from('{"url":"https://example.com"}')); f.req.emit("end");
    await Promise.resolve(); expect(done).toBe(false); expect(f.res.end).not.toHaveBeenCalled();
    release(); await result; expect(f.res.statusCode).toBe(200);
  });
  it.each(["error", "aborted"])("settles %s during body collection", async (event) => {
    const f = fixture(); const result = f.handler(f.req as never, f.res as never);
    f.req.emit(event); await result; expect(f.res.end).not.toHaveBeenCalled();
  });
  it("settles oversized and invalid JSON bodies", async () => {
    const f = fixture(); const oversized = f.handler(f.req as never, f.res as never);
    f.req.emit("data", Buffer.alloc(1_048_577)); await oversized; expect(f.res.statusCode).toBe(413);
    const g = fixture(); const invalid = g.handler(g.req as never, g.res as never);
    g.req.emit("data", Buffer.from("{")); g.req.emit("end"); await invalid; expect(g.res.statusCode).toBe(400);
  });
});
