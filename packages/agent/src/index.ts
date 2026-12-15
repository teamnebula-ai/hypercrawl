/**
 * @hypercrawl/agent — public barrel (opt-in LLM package).
 *
 * Autonomous, goal-driven browse-AND-act agent (computer-use / Comet style).
 * given a natural-language goal + start URL, an AgentModel drives a live browser
 * screenshot->action->screenshot until done, under an allowlist/budget Guard.
 *
 * The keyless core (driver, tool contract, guard, field-map filler) lives in
 * @hypercrawl/browser and is re-exported here so every existing import resolves.
 * The default build loads this package only when HYPERCRAWL_LLM=1.
 */

export * from "@hypercrawl/browser";
export * from "./model.js";
export * from "./model-hermes.js";
export * from "./provider.js";
export * from "./vision-driver.js";
export * from "./vision-loop.js";
export * from "./browser-checkpoint.js";
export * from "./vision-loop-hermes.js";
export * from "./vision-transport-protocol.js";
export * from "./vision-transport-claude-cli.js";
export * from "./vision-transport-hermes.js";
export * from "./loop.js";
export * from "./som.js";
export * from "./som-overlay.js";
export * from "./som-rung.js";
export * from "./som-rung-real.js";
export * from "./som-transport.js";
export * from "./learn.js";
