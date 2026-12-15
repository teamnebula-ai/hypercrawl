/**
 * The real LLM defaults for the MCP server: DOM agent, set-of-marks, vision and
 * tool generation. Loaded lazily through llm-gate.ts only when HYPERCRAWL_LLM=1,
 * so the default build never imports @hypercrawl/agent, @hypercrawl/toolgen or a
 * model SDK. With the setting on and no credential, these run today's exact
 * no-key paths (DOM precheck throw, SoM `no_api_key` fallthrough, vision throw).
 */
import { isLinkedInUrl, LINKEDIN_PROFILE_REQUIRED, assertNoLinkedInStorageState, withDrivablePage, type BackendId } from "@hypercrawl/core";
import type { Template } from "@hypercrawl/shared";
import {
  createBrowserCheckpointJudgeFromEnv,
  createGuard,
  createPlaywrightDriver,
  createPuppeteerDriver,
  resolveAgentModel,
  agentModelUnavailable,
  runAgent as runAgentReal,
  runSomRungReal,
  createClaudeCliComputerUseTransport,
  createClaudeCliSomTransport,
  createShimComputerUseTransport,
  createShimSomTransport,
  createFailoverComputerUseTransport,
  createFailoverSomTransport,
  createHermesComputerUseTransport,
  createHermesSomTransport,
  runVisionLoop as runVisionLoopReal,
  runHermesVisionLoop as runHermesVisionLoopReal,
  type AgentRunConfig,
  type AgentResult,
  type SomRunConfig,
  type SomRungResult,
  type VisionLoopConfig,
  type VisionLoopResult,
} from "@hypercrawl/agent";
import { generateTemplate, resolveToolgenClient } from "@hypercrawl/toolgen";
import type { Page as PuppeteerPage } from "puppeteer";

type Env = Record<string, string | undefined>;

export type VisionProvider = "anthropic" | "claude-cli" | "hermes" | "shim";

/** Explicit vision pins win; unset pins inherit DOM Hermes/auto when a URL exists. */
export function resolveVisionProvider(env: Env): VisionProvider {
  const pinned = env.HYPERCRAWL_VISION_PROVIDER;
  if (pinned === "claude-cli") return "claude-cli";
  if (pinned === "hermes" || pinned === "shim") return env.HERMES_LLM_URL ? pinned : "anthropic";
  if (pinned) return "anthropic";
  const dom = env.HYPERCRAWL_LLM_PROVIDER;
  if ((dom === "hermes" || dom === "auto") && env.HERMES_LLM_URL) return "hermes";
  return "anthropic";
}

function hermesVisionOpts(env: Env) {
  return {
    baseUrl: env.HERMES_LLM_URL!,
    ...(env.HERMES_LLM_TOKEN ? { token: env.HERMES_LLM_TOKEN } : {}),
    ...(env.HERMES_LLM_MODEL ? { model: env.HERMES_LLM_MODEL } : {}),
  };
}

export function visionTransportFromEnv(provider: VisionProvider, env: Env) {
  const judge = createBrowserCheckpointJudgeFromEnv(env);
  return { ...visionTransport(provider, env), ...(judge ? { browserCheckpoint: judge } : {}) };
}

function visionTransport(provider: VisionProvider, env: Env): { transport?: ReturnType<typeof createClaudeCliComputerUseTransport> } {
  if (provider === "claude-cli") {
    return { transport: createClaudeCliComputerUseTransport({ model: env.HYPERCRAWL_VISION_CLI_MODEL }) };
  }
  if (provider === "hermes") {
    return { transport: createHermesComputerUseTransport(hermesVisionOpts(env)) };
  }
  if (provider === "shim") {
    return { transport: createFailoverComputerUseTransport({
      primary: createShimComputerUseTransport({ ...hermesVisionOpts(env), url: env.HERMES_LLM_URL! }),
      fallback: createClaudeCliComputerUseTransport({ model: env.HYPERCRAWL_VISION_CLI_MODEL }),
    }) };
  }
  return {};
}

export function somTransportFromEnv(provider: VisionProvider, env: Env): { transport?: ReturnType<typeof createHermesSomTransport> } {
  if (provider === "claude-cli") {
    return { transport: createClaudeCliSomTransport({ model: env.HYPERCRAWL_VISION_CLI_MODEL }) };
  }
  if (provider === "hermes") {
    return { transport: createHermesSomTransport(hermesVisionOpts(env)) };
  }
  if (provider === "shim") {
    return { transport: createFailoverSomTransport({
      primary: createShimSomTransport({ ...hermesVisionOpts(env), url: env.HERMES_LLM_URL! }),
      fallback: createClaudeCliSomTransport({ model: env.HYPERCRAWL_VISION_CLI_MODEL }),
    }) };
  }
  return {};
}

/** Per-run browser-runtime selection for the default agent path (parity with capture). */
export interface RunAgentBackendOpts {
  /** "playwright" (default) or "puppeteer" (puppeteer-extra-plugin-stealth escalation). */
  backend?: BackendId;
  /** Run a real (non-headless) window. Default true (headless). */
  headless?: boolean;
}

/**
 * Default production runAgent: construct the real Anthropic model + a driver on the
 * requested backend + guard, launch a session-less page on that backend, drive it, then
 * tear down. Backend defaults to playwright (so omitted == today's behavior); puppeteer
 * opens the stealth page and wraps it with the Puppeteer driver adapter. The injected
 * test seam (`deps.runAgent`) keeps the plain `(config) => result` signature — backend
 * only matters on this real path, which actually opens a browser.
 */
export async function defaultRunAgent(
  config: AgentRunConfig,
  backendOpts: RunAgentBackendOpts = {},
): Promise<AgentResult> {
  if (isLinkedInUrl(config.startUrl)) throw new Error(LINKEDIN_PROFILE_REQUIRED);
  assertNoLinkedInStorageState(config.storageState);
  // No model credentials: fail now, before a browser opens and loads the page for nothing.
  const unavailable = agentModelUnavailable(process.env);
  if (unavailable) throw new Error(unavailable);
  const model = resolveAgentModel(process.env);
  const guard = createGuard(config.guard);
  const backend = backendOpts.backend ?? "playwright";
  const drivable = await withDrivablePage({
    storageState: config.storageState,
    ...(backendOpts.backend !== undefined ? { backend: backendOpts.backend } : {}),
    ...(backendOpts.headless !== undefined ? { headless: backendOpts.headless } : {}),
  });
  try {
    // withDrivablePage returns the live page (Playwright Page on the default path;
    // Puppeteer page through the same field on the puppeteer path — see core's
    // DrivablePage doc). Pick the matching adapter so the shared loop drives either.
    const driver =
      backend === "puppeteer"
        ? createPuppeteerDriver(drivable.page as unknown as PuppeteerPage)
        : createPlaywrightDriver(drivable.page);
    return await runAgentReal(config, { model, driver, guard });
  } finally {
    await drivable.close();
  }
}

/** The acquire ladder's vision rung (rung 5): the computer-use loop on the configured transport. */
export function runVisionRungDefault(config: VisionLoopConfig): Promise<VisionLoopResult> {
  return runVisionLoopReal(config);
}

/**
 * hypercrawl_agent driver=vision. Native endpoints use the configured image transport;
 * the older OpenAI-shaped Hermes loop is kept unless the endpoint selects native HTTP.
 */
export function runVisionToolDefault(config: VisionLoopConfig, provider: VisionProvider, env: Env): Promise<VisionLoopResult> {
  if (provider === "hermes" && env.HERMES_LLM_API !== "native") {
    return runHermesVisionLoopReal({
      ...config,
      hermesUrl: env.HERMES_LLM_URL!,
      ...(env.HERMES_LLM_TOKEN ? { hermesToken: env.HERMES_LLM_TOKEN } : {}),
      ...(env.HERMES_LLM_MODEL ? { model: env.HERMES_LLM_MODEL } : {}),
    });
  }
  return runVisionLoopReal(config);
}

/** The acquire ladder's set-of-marks rung (rung 4). */
export function runSomRungDefault(config: SomRunConfig): Promise<SomRungResult> {
  return runSomRungReal(config);
}

export type GenerateFn = (input: { url: string; html: string; fields?: string[]; onUsdCost?: (usd: number) => void }) => Promise<Template>;

/**
 * Template generation from env (Anthropic by default; Hermes/auto only with
 * HERMES_LLM_URL; cursor). Undefined when no backend is configured, keeping the
 * "wire generate only when a client exists" contract.
 */
export function createGenerate(env: Env): GenerateFn | undefined {
  const llm = resolveToolgenClient(env);
  return llm ? (input) => generateTemplate(input, llm) : undefined;
}
