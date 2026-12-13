import { describe, expect, it } from "vitest";
import { createHermesClient } from "./hermes.js";

function fakeFetch(
  handler: (url: string, init: RequestInit) => { status: number; body: unknown },
): { fetchImpl: typeof fetch; calls: Array<{ url: string; init: RequestInit }> } {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    const resolvedInit = init ?? {};
    calls.push({ url, init: resolvedInit });
    const { status, body } = handler(url, resolvedInit);
    return {
      ok: status >= 200 && status < 300,
      status,
      async json() {
        return body;
      },
      async text() {
        return typeof body === "string" ? body : JSON.stringify(body);
      },
    } as Response;
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

describe("createHermesClient", () => {
  it("posts to /llm/generate with correct headers and body", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ status: 200, body: { text: "hello" } }));
    const client = createHermesClient({
      baseUrl: "https://hermes.example.com/",
      token: "secret-token",
      model: "gpt-5.4",
      fetchImpl,
    });

    const result = await client.complete("do the thing");

    expect(result).toBe("hello");
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe("https://hermes.example.com/llm/generate");
    expect(call.init.method).toBe("POST");

    const headers = call.init.headers as Record<string, string>;
    expect(headers["content-type"]).toBe("application/json");
    expect(headers.Authorization).toBe("Bearer secret-token");

    const body = JSON.parse(call.init.body as string);
    expect(body).toEqual({ system: "", prompt: "do the thing", model: "gpt-5.4" });
  });

  it("omits Authorization header and model when not provided", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ status: 200, body: { text: "ok" } }));
    const client = createHermesClient({ baseUrl: "https://hermes.example.com", fetchImpl });

    await client.complete("prompt-only");

    const call = calls[0]!;
    expect(call.url).toBe("https://hermes.example.com/llm/generate");
    const headers = call.init.headers as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();
    const body = JSON.parse(call.init.body as string);
    expect(body).toEqual({ system: "", prompt: "prompt-only" });
  });

  it("cancels the Hermes request when the caller aborts", async () => {
    const controller = new AbortController();
    const fetchImpl = ((_input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      })) as typeof fetch;
    const client = createHermesClient({ baseUrl: "https://hermes.example.com", fetchImpl });

    const pending = client.complete("slow prompt", controller.signal);
    const reason = new Error("request cancelled");
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
  });

  it("throws with status and truncated body on non-2xx", async () => {
    const longBody = "x".repeat(500);
    const { fetchImpl } = fakeFetch(() => ({ status: 500, body: longBody }));
    const client = createHermesClient({ baseUrl: "https://hermes.example.com", fetchImpl });

    await expect(client.complete("boom")).rejects.toThrow(/500/);
    await expect(
      createHermesClient({ baseUrl: "https://hermes.example.com", fetchImpl }).complete("boom"),
    ).rejects.toThrow(/x{200}$/);
  });

  it("throws when text is missing", async () => {
    const { fetchImpl } = fakeFetch(() => ({ status: 200, body: {} }));
    const client = createHermesClient({ baseUrl: "https://hermes.example.com", fetchImpl });
    await expect(client.complete("prompt")).rejects.toThrow(/missing text/);
  });

  it("throws when text is empty", async () => {
    const { fetchImpl } = fakeFetch(() => ({ status: 200, body: { text: "" } }));
    const client = createHermesClient({ baseUrl: "https://hermes.example.com", fetchImpl });
    await expect(client.complete("prompt")).rejects.toThrow(/missing text/);
  });
});

describe("createHermesClient — API shapes", () => {
  const reply = (body: unknown, ok = true, status = 200) =>
    (async () =>
      ({
        ok,
        status,
        json: async () => body,
        text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
      }) as unknown as Response) as unknown as typeof fetch;

  it("posts /llm/generate and reads .text on the native shape", async () => {
    let seen = "";
    const c = createHermesClient({
      baseUrl: "http://h.local",
      fetchImpl: (async (u: string) => {
        seen = String(u);
        return { ok: true, status: 200, json: async () => ({ text: "out" }), text: async () => "" } as unknown as Response;
      }) as unknown as typeof fetch,
    });
    expect(await c.complete("p")).toBe("out");
    expect(seen).toBe("http://h.local/llm/generate");
  });

  it("strips a run of trailing slashes from the base URL and keeps inner ones", async () => {
    let seen = "";
    const c = createHermesClient({
      baseUrl: "http://h.local/hermes///",
      fetchImpl: (async (u: string) => {
        seen = String(u);
        return { ok: true, status: 200, json: async () => ({ text: "out" }), text: async () => "" } as unknown as Response;
      }) as unknown as typeof fetch,
    });
    expect(await c.complete("p")).toBe("out");
    expect(seen).toBe("http://h.local/hermes/llm/generate");
  });

  it("posts /v1/chat/completions and reads the choice on the openai shape", async () => {
    let seen = "";
    let body = "";
    const c = createHermesClient({
      baseUrl: "http://h.local/",
      model: "hermes-model",
      apiShape: "openai",
      fetchImpl: (async (u: string, init: RequestInit) => {
        seen = String(u);
        body = String(init.body);
        return {
          ok: true,
          status: 200,
          json: async () => ({ choices: [{ message: { content: "out" } }] }),
          text: async () => "",
        } as unknown as Response;
      }) as unknown as typeof fetch,
    });
    expect(await c.complete("p")).toBe("out");
    expect(seen).toBe("http://h.local/v1/chat/completions");
    expect(JSON.parse(body).messages[0]).toEqual({ role: "user", content: "p" });
    expect(JSON.parse(body).model).toBe("hermes-model");
  });

  it("suggests the openai shape when a native call 404s", async () => {
    const c = createHermesClient({ baseUrl: "http://h.local", fetchImpl: reply("nope", false, 404) });
    await expect(c.complete("p")).rejects.toThrow(/HERMES_LLM_API=openai/);
  });

  it("does not suggest it when already on the openai shape", async () => {
    const c = createHermesClient({
      baseUrl: "http://h.local",
      apiShape: "openai",
      fetchImpl: reply("nope", false, 404),
    });
    await expect(c.complete("p")).rejects.not.toThrow(/HERMES_LLM_API=openai/);
  });
});
