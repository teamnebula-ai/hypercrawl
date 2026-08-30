import type { LlmClient } from "./generate.js";

export function createHermesClient(opts: {
  baseUrl: string;
  token?: string;
  model?: string;
  fetchImpl?: typeof fetch;
}): LlmClient {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const url = `${opts.baseUrl.replace(/\/$/, "")}/llm/generate`;
  return {
    async complete(prompt: string, signal?: AbortSignal): Promise<string> {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
      const res = await fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ system: "", prompt, ...(opts.model ? { model: opts.model } : {}) }),
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) {
        const body = (await res.text().catch(() => "")).slice(0, 200);
        throw new Error(`hermes: request failed with status ${res.status}: ${body}`);
      }
      const json = (await res.json()) as { text?: unknown };
      if (typeof json.text !== "string" || json.text.length === 0) {
        throw new Error("hermes: response missing text");
      }
      return json.text;
    },
  };
}
