import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import type { SubsystemHealth } from "./health.js";

export {
  isMeteredProxy,
  mayRouteAroundMeteredProxy,
  requiresResidentialProxy,
} from "./metered-proxy.js";
import { isMeteredProxy } from "./metered-proxy.js";

const runningJob = new AsyncLocalStorage<{ admitted: boolean }>();

/** Give an already admitted request the same admission for its subsequent pages. */
export function runWithMeteredProxyJob<T>(job: () => T): T {
  return runningJob.run({ admitted: false }, job);
}

/**
 * Operator pause for the metered proxy. A pause rejects new jobs and leaves
 * running ones alone. Set `HYPERCRAWL_METERED_PROXY_PAUSED=1`, or point
 * `HYPERCRAWL_METERED_PROXY_PAUSE_FILE` at a file whose presence means paused.
 */
export function isMeteredProxyPaused(env: NodeJS.ProcessEnv = process.env): boolean {
  const pauseFile = env.HYPERCRAWL_METERED_PROXY_PAUSE_FILE?.trim();
  return env.HYPERCRAWL_METERED_PROXY_PAUSED === "1" || Boolean(pauseFile && existsSync(pauseFile));
}

export type MeteredProxyBudget = (env: NodeJS.ProcessEnv) => Promise<SubsystemHealth>;

/**
 * Admission health for the metered proxy. Only the operator pause is checked;
 * a deployment that wants a provider balance check can pass its own budget to
 * {@link admitMeteredProxy}.
 */
export const meteredProxyHealth: MeteredProxyBudget = async (env) =>
  isMeteredProxyPaused(env)
    ? { status: "degraded", detail: "metered proxy new jobs are paused" }
    : { status: "ok", detail: "metered proxy admission is open" };

export class MeteredProxyAdmissionError extends Error {
  override name = "MeteredProxyAdmissionError";
}

export async function admitMeteredProxy(
  proxy: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  budget: MeteredProxyBudget = meteredProxyHealth,
): Promise<void> {
  if (!isMeteredProxy(proxy, env)) return;
  const job = runningJob.getStore();
  if (job?.admitted) return;
  const health = await budget(env);
  if (health.status === "degraded") throw new MeteredProxyAdmissionError(health.detail);
  if (job) job.admitted = true;
}
