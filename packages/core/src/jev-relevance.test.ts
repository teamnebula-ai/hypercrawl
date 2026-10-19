import { describe, expect, it, vi } from "vitest";
import {
  createSerpRelevanceJudge,
  createSerpRelevanceJudgeFromEnv,
  shouldRetryForJev,
  type SerpRelevanceAssessment,
} from "./jev-relevance.js";

const results = [
  { url: "https://example.test/one", title: "Example result", snippet: "A useful result" },
];

const answer = {
  id: "decision-1",
  model: "typesafe/jev-1.13-20260917",
  provider: "TypeSafe",
  answers: {
    relevance: {
      type: "choice",
      choice: "relevant",
      confidence: 0.91,
      probabilities: { relevant: 0.91, off_topic: 0.04, needs_review: 0.05 },
    },
  },
  usage: { input_tokens: 80, output_tokens: 12, cost: 0.00001 },
};

describe("JEV SERP relevance", () => {
  it("uses only the dedicated Decisions API and preserves the receipt fields", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      expect(url).toBe("https://openrouter.ai/api/alpha/decisions");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer jev-test-key");
      const request = JSON.parse(String(init?.body));
      expect(request.model).toBe("typesafe/jev-1.13");
      expect(request.state.text).toContain("Example result");
      expect(request.questions.relevance.criteria.off_topic).toContain("different question");
      return Response.json(answer);
    });

    const assessment = await createSerpRelevanceJudge({ apiKey: "jev-test-key", fetchImpl }).assess("example result", results);
    expect(assessment).toMatchObject({
      verdict: "relevant",
      confidence: 0.91,
      decisionId: "decision-1",
      model: "typesafe/jev-1.13-20260917",
      costUsd: 0.00001,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("returns unavailable without replaying a failed or invalid request", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response("provider details", { status: 429 }));
    const judge = createSerpRelevanceJudge({ apiKey: "jev-test-key", fetchImpl });
    await expect(judge.assess("example result", results)).resolves.toEqual({ verdict: "unavailable" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const invalidFetch = vi.fn<typeof fetch>(async () => Response.json({ ...answer, answers: {} }));
    await expect(createSerpRelevanceJudge({ apiKey: "jev-test-key", fetchImpl: invalidFetch }).assess("example result", results))
      .resolves.toEqual({ verdict: "unavailable" });
    expect(invalidFetch).toHaveBeenCalledTimes(1);
  });

  it("requires an explicit feature flag and the JEV-specific credential", () => {
    expect(createSerpRelevanceJudgeFromEnv({ JEV_OPENROUTER_API_KEY: "key" })).toBeUndefined();
    expect(createSerpRelevanceJudgeFromEnv({ HYPERCRAWL_JEV_RELEVANCE: "1" })).toBeUndefined();
    expect(createSerpRelevanceJudgeFromEnv({ HYPERCRAWL_JEV_RELEVANCE: "1", JEV_OPENROUTER_API_KEY: "key" })).toBeDefined();
  });

  it.each([
    [{ verdict: "off_topic", confidence: 0.9, probabilities: { relevant: 0.05, off_topic: 0.9, needs_review: 0.05 } }, true],
    [{ verdict: "off_topic", confidence: 0.75, probabilities: { relevant: 0.05, off_topic: 0.9, needs_review: 0.05 } }, false],
    [{ verdict: "off_topic", confidence: 0.9, probabilities: { relevant: 0.3, off_topic: 0.4, needs_review: 0.3 } }, false],
    [{ verdict: "needs_review", confidence: 0.95, probabilities: { relevant: 0.02, off_topic: 0.03, needs_review: 0.95 } }, false],
  ])("retries only for a high-confidence, separated off-topic choice", (assessment, expected) => {
    expect(shouldRetryForJev(assessment as SerpRelevanceAssessment)).toBe(expected);
  });
});
