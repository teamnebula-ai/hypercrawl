import { PassThrough } from "node:stream";
import { createServer, request, type IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { HttpBodyOwner } from "./http-body-owner.js";

function input() { return new PassThrough() as unknown as IncomingMessage; }

describe("HTTP body process ownership", () => {
  it("decodes UTF-8 after collecting bytes split across chunks", async () => {
    const owner = new HttpBodyOwner(4), req = input(), bytes = Buffer.from("€");
    const read = owner.read(req); req.push(bytes.subarray(0, 1)); req.push(bytes.subarray(1)); req.push(null);
    expect(await read).toBe("€"); expect(req.listenerCount("data")).toBe(0);
  });
  it("counts bytes and rejects an oversized body without retaining chunks", async () => {
    const owner = new HttpBodyOwner(2), req = input(), read = owner.read(req);
    req.push(Buffer.from("€"));
    await expect(read).rejects.toMatchObject({ status: 413 });
    expect(req.listenerCount("data")).toBe(0); req.destroy();
  });
  it.each(["aborted", "error", "close"])("settles on body %s", async (event) => {
    const owner = new HttpBodyOwner(), req = input(), read = owner.read(req);
    req.emit(event, new Error("secret"));
    await expect(read).rejects.toMatchObject({ status: 400 });
    expect(req.listenerCount("end")).toBe(0); req.destroy();
  });
  it("stops incomplete uploads once and rejects admission", async () => {
    const owner = new HttpBodyOwner(), req = input(), read = owner.read(req);
    owner.stop(); owner.stop();
    await expect(read).rejects.toMatchObject({ status: 503 });
    expect(req.destroyed).toBe(true);
    await expect(owner.read(input())).rejects.toMatchObject({ status: 503 });
  });
  it("rejects destroyed input and duplicate body readers", async () => {
    const owner = new HttpBodyOwner(), req = input(), first = owner.read(req);
    await expect(owner.read(req)).rejects.toThrow("already being read");
    owner.stop(); await expect(first).rejects.toMatchObject({ status: 503 });
    await expect(new HttpBodyOwner().read(req)).rejects.toMatchObject({ status: 400 });
  });
  it.each([0, -1, NaN, Infinity, 1.5])("rejects invalid cap %s before body admission", (cap) => {
    expect(() => new HttpBodyOwner(cap)).toThrow("positive safe integer");
  });
  it.each([false, true])("releases a real stalled upload (oversized: %s) so server close completes", async (oversized) => {
    const owner = new HttpBodyOwner(oversized ? 2 : 100); let admitted!: () => void;
    const admission = new Promise<void>((resolve) => { admitted = resolve; });
    let read!: Promise<string>;
    let incoming!: IncomingMessage;
    const server = createServer((req, res) => {
      incoming = req; read = owner.read(req);
      void read.catch(() => { if (oversized) { res.statusCode = 413; res.end(); } }); admitted();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const upload = request({ host: "127.0.0.1", port, method: "POST", headers: { "Content-Length": "100" } });
    upload.on("error", () => undefined); upload.write("partial");
    try {
      await admission;
      if (oversized) await expect(read).rejects.toMatchObject({ status: 413 });
      const closed = new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      owner.stop();
      await expect(read).rejects.toMatchObject({ status: oversized ? 413 : 503 });
      await closed; expect(incoming.destroyed).toBe(true);
    } finally { owner.stop(); upload.destroy(); server.closeAllConnections(); server.close(); }
  });
});
