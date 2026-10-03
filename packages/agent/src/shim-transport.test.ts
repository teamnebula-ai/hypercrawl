import { describe, expect, it, vi } from "vitest";
import { createShimComputerUseTransport, createFailoverComputerUseTransport } from "./vision-transport-claude-cli.js";
import { createShimSomTransport, createFailoverSomTransport } from "./som-transport.js";
import { parseSomReply } from "./som-rung-real.js";

const imageB64 = Buffer.from("marked screenshot").toString("base64");
const request = { messages: [{ role: "user", content: [{ type: "text", text: "extract names" }, { type: "image", source: { data: imageB64 } }] }] };

for (const [name, create] of [["vision", createFailoverComputerUseTransport], ["SoM", createFailoverSomTransport]] as const) {
  describe(`${name} latched failover`, () => {
    it("keeps the primary on successful calls", async () => {
      const primary = vi.fn(async () => ({ content: [] }));
      const fallback = vi.fn(); const notice = vi.fn();
      const transport = create({ primary, fallback, onFailover: notice });
      await transport(request); await transport(request);
      expect(primary).toHaveBeenCalledTimes(2); expect(fallback).not.toHaveBeenCalled(); expect(notice).not.toHaveBeenCalled();
    });
    it("passes the same request to fallback and skips primary after its first failure", async () => {
      const failure = new Error("primary down");
      const primary = vi.fn(async () => { throw failure; });
      const result = { content: [] }; const fallback = vi.fn(async (_params: unknown) => result); const notice = vi.fn();
      const transport = create({ primary, fallback, onFailover: notice });
      expect(await transport(request)).toBe(result); expect(await transport(request)).toBe(result);
      expect(primary).toHaveBeenCalledTimes(1); expect(fallback).toHaveBeenCalledTimes(2);
      expect(fallback.mock.calls[0]?.[0]).toBe(request); expect(notice).toHaveBeenCalledExactlyOnceWith(failure);
    });
    it("retains the first primary failure if both fail, then reports later fallback failures", async () => {
      const first = new Error("primary down"), next = new Error("fallback down");
      const primary = vi.fn(async () => { throw first; }); const fallback = vi.fn(async () => { throw next; });
      const transport = create({ primary, fallback });
      await expect(transport(request)).rejects.toBe(first); await expect(transport(request)).rejects.toBe(next);
      expect(primary).toHaveBeenCalledTimes(1); expect(fallback).toHaveBeenCalledTimes(2);
    });
    it("still attempts fallback if the diagnostic callback throws", async () => {
      const primary = vi.fn(async () => { throw new Error("primary down"); });
      const fallback = vi.fn(async () => ({ content: [] }));
      const transport = create({ primary, fallback, onFailover: () => { throw new Error("logger down"); } });
      await transport(request); expect(fallback).toHaveBeenCalledTimes(1);
    });
  });
}

for (const [name, create, reply] of [
  ["vision", createShimComputerUseTransport, '{"action":"screenshot"}'],
  ["SoM", createShimSomTransport, '{"act":"2"}'],
] as const) {
  describe(`${name} original shim API`, () => {
    it("forwards the endpoint, bearer, model, image, system and timeout through the shared HTTP path", async () => {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ text: reply })));
      const transport = create({ url: "https://shim.example", token: "synthetic", model: "test-model", timeoutMs: 321, fetchImpl });
      const result = await transport(request);
      const [url, options] = fetchImpl.mock.calls[0]!;
      expect(url).toBe("https://shim.example/llm/generate");
      expect(options?.headers).toMatchObject({ authorization: "Bearer synthetic" });
      expect(options?.signal).toBeInstanceOf(AbortSignal);
      expect(JSON.parse(options?.body as string)).toMatchObject({ model: "test-model", maxTokens: 4096, imageB64 });
      expect(JSON.parse(options?.body as string).system).toBeTruthy();
      expect(result).toMatchObject({ usage: { input_tokens: 0, output_tokens: 0 } });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      if (name === "SoM") expect(parseSomReply(result)).toEqual({ kind: "act", mark: 2 });
    });
    it("retains upstream error detail without HTTP retry", async () => {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ error: "image refused" }), { status: 413 }));
      await expect(create({ url: "https://shim.example", fetchImpl })(request)).rejects.toThrow("413: image refused");
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });
    it("reprompts malformed model output once through the same request contract", async () => {
      const fetchImpl = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(JSON.stringify({ text: "narration" })))
        .mockResolvedValueOnce(new Response(JSON.stringify({ text: reply })));
      await create({ url: "https://shim.example", fetchImpl })(request);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(JSON.parse(fetchImpl.mock.calls[1]![1]?.body as string).prompt).toContain("rejected");
    });
    it("throws after the format retry is exhausted", async () => {
      const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify({ text: "narration" })));
      await expect(create({ url: "https://shim.example", fetchImpl })(request)).rejects.toThrow("unusable reply");
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    });
  });
}
