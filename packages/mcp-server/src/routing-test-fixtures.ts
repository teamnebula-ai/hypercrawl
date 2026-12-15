export const URL = "https://fixture.invalid/page";
export const SHIM = "https://synthetic-shim.invalid";
export const TOKEN = "fixture";
export const visionResult = { stoppedReason: "end_turn" as const, steps: 1, usdSpent: 0,
  finalUrl: URL, finalText: "fixture data", transcript: [] };
export const ENV_KEYS = ["HYPERCRAWL_LLM", "HYPERCRAWL_VISION_PROVIDER", "HYPERCRAWL_VISION_CLI_MODEL",
  "HYPERCRAWL_LLM_PROVIDER", "HERMES_LLM_URL", "HERMES_LLM_TOKEN", "HERMES_LLM_MODEL",
  "ANTHROPIC_API_KEY", "DATABASE_URL", "APP_DATABASE_URL", "HYPERCRAWL_NATIVE_PROXY",
  "HYPERCRAWL_PROXY", "HYPERCRAWL_PROXIES", "HYPERCRAWL_PROXY_TEMPLATE",
  "HYPERCRAWL_PROXY_POOL_SIZE"] as const;
export type Provider = "anthropic" | "claude-cli" | "hermes" | "shim";
export type RouteCase = { name: string; pin?: string; dom?: string; url?: boolean; route: Provider };
export const cases: RouteCase[] = [
  { name: "default Anthropic", route: "anthropic" },
  { name: "inherit Hermes", dom: "hermes", url: true, route: "hermes" },
  { name: "inherit auto", dom: "auto", url: true, route: "hermes" },
  { name: "pin Anthropic over Hermes", pin: "anthropic", dom: "hermes", url: true, route: "anthropic" },
  { name: "pin CLI over Hermes", pin: "claude-cli", dom: "hermes", url: true, route: "claude-cli" },
  { name: "pin Hermes over Anthropic", pin: "hermes", dom: "anthropic", url: true, route: "hermes" },
  { name: "pin shim over Hermes", pin: "shim", dom: "hermes", url: true, route: "shim" },
  { name: "Hermes without URL", pin: "hermes", dom: "hermes", route: "anthropic" },
  { name: "shim without URL", pin: "shim", dom: "hermes", route: "anthropic" },
  { name: "unknown pin over Hermes", pin: "unknown-provider", dom: "hermes", url: true, route: "anthropic" },
  { name: "pin Hermes over CLI", pin: "hermes", dom: "claude-cli", url: true, route: "hermes" },
  { name: "CLI without URL", pin: "claude-cli", route: "claude-cli" },
];
export function configure(c: RouteCase) {
  if (c.pin) process.env.HYPERCRAWL_VISION_PROVIDER = c.pin;
  if (c.dom) process.env.HYPERCRAWL_LLM_PROVIDER = c.dom;
  if (c.url) { process.env.HERMES_LLM_URL = SHIM; process.env.HERMES_LLM_TOKEN = TOKEN;
    process.env.HERMES_LLM_MODEL = "fixture-hermes-model"; }
  process.env.HYPERCRAWL_VISION_CLI_MODEL = "fixture-cli-model";
}
