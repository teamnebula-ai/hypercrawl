import type { LlmClient } from "./generate.js";

/**
 * Which HTTP shape this Hermes speaks: its native `POST /llm/generate`, or the
 * OpenAI-compatible `POST /v1/chat/completions`. Some deployments serve only the
 * latter, where the native path is a 404. Mirrors the agent's HermesApiShape.
 */
export type HermesApiShape = "native" | "openai";

/**
 * Drops trailing "/" from a base URL with a loop rather than
 * `replace(/\/+$/, "")`, which backtracks quadratically on a long run of
 * slashes that is not at the end (CodeQL js/polynomial-redos).
 */
function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47) end--;
  return url.slice(0, end);
}

export function createHermesClient(opts: {
  baseUrl: string;
  token?: string;
  model?: string;
  apiShape?: HermesApiShape;
  fetchImpl?: typeof fetch;
}): LlmClient {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const shape = opts.apiShape ?? "native";
  const root = stripTrailingSlashes(opts.baseUrl);
  const url = shape === "openai" ? `${root}/v1/chat/completions` : `${root}/llm/generate`;
  return {
    async complete(prompt: string, signal?: AbortSignal): Promise<string> {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
      const payload =
        shape === "openai"
          ? {
              messages: [{ role: "user", content: prompt }],
              ...(opts.model ? { model: opts.model } : {}),
            }
          : { system: "", prompt, ...(opts.model ? { model: opts.model } : {}) };
      const res = await fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) {
        const body = (await res.text().catch(() => "")).slice(0, 200);
        throw new Error(
          `hermes: request failed with status ${res.status}: ${body}` +
            (res.status === 404 && shape === "native"
              ? " — this Hermes may speak the OpenAI shape; set HERMES_LLM_API=openai"
              : ""),
        );
      }
      const json = (await res.json()) as {
        text?: unknown;
        choices?: Array<{ message?: { content?: unknown } }>;
      };
      const out =
        shape === "openai" ? json.choices?.[0]?.message?.content : json.text;
      if (typeof out !== "string" || out.length === 0) {
        throw new Error("hermes: response missing text");
      }
      return out;
    },
  };
}
