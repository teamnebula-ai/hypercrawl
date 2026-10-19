export const JEV_DECISIONS_ENDPOINT = "https://openrouter.ai/api/alpha/decisions";
export const JEV_MODEL = "typesafe/jev-1.13";

const DEFAULT_TIMEOUT_MS = 3_000;
const MAX_REQUEST_BYTES = 60_000;

export interface JevState {
  text: string;
  context: string;
}

export interface JevChoiceAssessment<Choice extends string> {
  choice: Choice;
  confidence: number;
  probabilities: Record<Choice, number>;
  decisionId: string;
  model: string;
  costUsd: number;
}

export interface JevUnavailableAssessment {
  choice: "unavailable";
}

export type JevChoiceResult<Choice extends string> =
  | JevChoiceAssessment<Choice>
  | JevUnavailableAssessment;

export interface JevChoiceJudge<Input, Choice extends string> {
  assess(input: Input, timeoutMs?: number): Promise<JevChoiceResult<Choice>>;
}

interface JevChoiceAnswer {
  type: "choice";
  choice: string;
  confidence: number;
  probabilities: Record<string, number>;
}

interface JevResponse {
  id: string;
  model: string;
  answer: JevChoiceAnswer;
  cost: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isProbability(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function parseResponse(
  value: unknown,
  questionKey: string,
  labels: readonly string[],
): JevResponse | null {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.model !== "string") return null;
  if (!isRecord(value.answers) || !isRecord(value.answers[questionKey])) return null;
  const answer = value.answers[questionKey];
  const probabilities = answer.probabilities;
  const usage = value.usage;
  if (
    answer.type !== "choice" ||
    typeof answer.choice !== "string" ||
    !isProbability(answer.confidence) ||
    !isRecord(probabilities) ||
    !isRecord(usage) ||
    typeof usage.cost !== "number" ||
    !Number.isFinite(usage.cost) ||
    usage.cost < 0 ||
    !labels.includes(answer.choice)
  ) {
    return null;
  }
  if (
    Object.keys(probabilities).length !== labels.length ||
    labels.some((label) => !isProbability(probabilities[label]))
  ) {
    return null;
  }
  return {
    id: value.id,
    model: value.model,
    answer: {
      type: "choice",
      choice: answer.choice,
      confidence: answer.confidence,
      probabilities: probabilities as Record<string, number>,
    },
    cost: usage.cost,
  };
}

export function createJevChoiceJudge<Input, Choice extends string>(options: {
  apiKey: string;
  questionKey: string;
  instructions: string;
  criteria: Record<Choice, string>;
  state: (input: Input) => JevState;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): JevChoiceJudge<Input, Choice> {
  if (!options.apiKey.trim()) throw new Error("JEV_OPENROUTER_API_KEY is required.");
  if (!options.questionKey.trim()) throw new Error("JEV questionKey is required.");
  const fetchImpl = options.fetchImpl ?? fetch;
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const labels = Object.keys(options.criteria) as Choice[];

  return {
    async assess(input, timeoutMs = defaultTimeoutMs): Promise<JevChoiceResult<Choice>> {
      const state = options.state(input);
      const request = {
        state,
        questions: {
          [options.questionKey]: {
            type: "choice" as const,
            instructions: options.instructions,
            criteria: options.criteria,
          },
        },
        model: JEV_MODEL,
      };
      const body = JSON.stringify(request);
      if (Buffer.byteLength(body, "utf8") > MAX_REQUEST_BYTES) return { choice: "unavailable" };

      let response: Response;
      try {
        response = await fetchImpl(JEV_DECISIONS_ENDPOINT, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${options.apiKey}`,
            "Content-Type": "application/json",
          },
          body,
          signal: AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs))),
          redirect: "error",
        });
      } catch {
        return { choice: "unavailable" };
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return { choice: "unavailable" };
      }

      let result: JevResponse | null;
      try {
        result = parseResponse(await response.json(), options.questionKey, labels);
      } catch {
        result = null;
      }
      if (!result) return { choice: "unavailable" };
      return {
        choice: result.answer.choice as Choice,
        confidence: result.answer.confidence,
        probabilities: result.answer.probabilities as Record<Choice, number>,
        decisionId: result.id,
        model: result.model,
        costUsd: result.cost,
      };
    },
  };
}
