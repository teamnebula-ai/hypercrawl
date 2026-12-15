/**
 * The HYPERCRAWL_LLM switch for the MCP server. Kept tiny and free of any
 * @hypercrawl/agent or @hypercrawl/toolgen import so the default build never
 * loads model code: `loadLlmRungs` imports ./llm-rungs.js only when the setting
 * is on, and callers fall back to stubs that mirror today's no-key outcomes.
 */
import { llmEnabled } from "@hypercrawl/shared";

type Env = Record<string, string | undefined>;

/** Error text every LLM entrypoint returns while HYPERCRAWL_LLM is off. */
export const LLM_DISABLED =
  "LLM rungs are off: set HYPERCRAWL_LLM=1 and a model credential (ANTHROPIC_API_KEY, " +
  "or HYPERCRAWL_LLM_PROVIDER=hermes with HERMES_LLM_URL, or cursor)";

export type LlmRungs = typeof import("./llm-rungs.js");

let loading: Promise<LlmRungs> | undefined;

function isModuleNotFound(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND";
}

const importLlmRungs = (): Promise<LlmRungs> => import("./llm-rungs.js");

/**
 * The LLM rung module, or undefined when HYPERCRAWL_LLM is off. Loaded once per
 * process. The LLM code ships with every build; what can be missing is the optional
 * model SDK (@anthropic-ai/sdk, a peer of the hypercrawl-mcp bin), so a module-not-found
 * names the module and, for the SDK, how to install it. `importer` is a test seam.
 */
export function loadLlmRungs(env: Env = process.env, importer?: () => Promise<LlmRungs>): Promise<LlmRungs> | undefined {
  if (!llmEnabled(env)) return undefined;
  const load = () => (importer ?? importLlmRungs)().catch((err: unknown) => {
    if (!importer) loading = undefined;
    if (isModuleNotFound(err)) {
      const message = err instanceof Error ? err.message : String(err);
      const sdk = /@anthropic-ai\/sdk/.test(message);
      throw new Error(
        sdk
          ? "HYPERCRAWL_LLM=1 needs the model SDK: npm install @anthropic-ai/sdk"
          : `HYPERCRAWL_LLM=1 but the LLM rungs could not be loaded: ${message}`,
      );
    }
    throw err;
  });
  if (importer) return load();
  loading ??= load();
  return loading;
}
