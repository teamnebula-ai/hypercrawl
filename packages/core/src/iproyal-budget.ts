import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import type { SubsystemHealth } from "./health.js";

const BALANCE_URL = "https://resi-api.iproyal.com/v1/me";
const BALANCE_TTL_MS = 30_000;
const DEFAULT_RESERVE_GB = 0.25;
const runningJob = new AsyncLocalStorage<{ admitted: boolean }>();

/** Give an already admitted request the same admission for its subsequent pages. */
export function runWithIpRoyalJob<T>(job: () => T): T {
  return runningJob.run({ admitted: false }, job);
}

export function isIpRoyalProxy(proxy: string | undefined): boolean {
  if (!proxy) return false;
  try {
    const host = new URL(proxy.includes("://") ? proxy : `http://${proxy}`).hostname.replace(/\.$/, "");
    return host === "iproyal.com" || host.endsWith(".iproyal.com");
  } catch {
    return false;
  }
}

export function isIpRoyalPaused(env: NodeJS.ProcessEnv = process.env): boolean {
  const pauseFile = env.HYPERCRAWL_IPROYAL_PAUSE_FILE?.trim();
  return env.HYPERCRAWL_IPROYAL_PAUSED === "1" || Boolean(pauseFile && existsSync(pauseFile));
}

export function createIpRoyalBudget(opts: { fetchImpl?: typeof fetch; now?: () => number } = {}) {
  const now = opts.now ?? Date.now;
  let cached: { token: string; at: number; gb: number | undefined } | undefined;
  let pending: { token: string; result: Promise<number | undefined> } | undefined;

  const fetchBalance = async (token: string): Promise<number | undefined> => {
    try {
      const response = await (opts.fetchImpl ?? fetch)(BALANCE_URL, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.timeout(2500),
      });
      if (!response.ok) return undefined;
      const gb = (await response.json() as { available_traffic?: unknown }).available_traffic;
      return typeof gb === "number" && Number.isFinite(gb) && gb >= 0 ? gb : undefined;
    } catch {
      return undefined;
    }
  };

  return async (env: NodeJS.ProcessEnv): Promise<SubsystemHealth> => {
    if (isIpRoyalPaused(env)) return { status: "degraded", detail: "IPRoyal new jobs are paused" };
    const token = env.HYPERCRAWL_IPROYAL_API_TOKEN?.trim();
    if (!token) return { status: "unconfigured", detail: "IPRoyal balance monitoring is unconfigured" };
    const reserve = Number(env.HYPERCRAWL_IPROYAL_RESERVE_GB?.trim() || DEFAULT_RESERVE_GB);
    if (!Number.isFinite(reserve) || reserve < 0) {
      return { status: "degraded", detail: "IPRoyal balance reserve is invalid" };
    }
    let gb: number | undefined;
    if (cached && cached.token === token && now() - cached.at < BALANCE_TTL_MS) {
      gb = cached.gb;
    } else {
      const flight = pending?.token === token ? pending : { token, result: fetchBalance(token) };
      pending = flight;
      gb = await flight.result;
      if (pending === flight) {
        cached = { token, at: now(), gb };
        pending = undefined;
      }
    }
    // The operator can pause during the balance request.
    if (isIpRoyalPaused(env)) return { status: "degraded", detail: "IPRoyal new jobs are paused" };
    if (gb === undefined) return { status: "degraded", detail: "IPRoyal balance unavailable" };
    if (gb <= reserve) return { status: "degraded", detail: `IPRoyal balance is at or below the ${reserve} GB reserve` };
    return { status: "ok", detail: "IPRoyal balance is above reserve" };
  };
}

export const ipRoyalBudgetHealth = createIpRoyalBudget();

export class IpRoyalAdmissionError extends Error {
  override name = "IpRoyalAdmissionError";
}

export async function admitIpRoyalProxy(
  proxy: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  budget = ipRoyalBudgetHealth,
): Promise<void> {
  if (!isIpRoyalProxy(proxy)) return;
  const job = runningJob.getStore();
  if (job?.admitted) return;
  const health = await budget(env);
  if (health.status === "degraded") throw new IpRoyalAdmissionError(health.detail);
  if (job) job.admitted = true;
}
