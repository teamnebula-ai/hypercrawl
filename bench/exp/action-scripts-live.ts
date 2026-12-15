/**
 * P7.3 LIVE validation (BLOCKED until the team provides test accounts). Runs one
 * library script on its live site in a signed-in browser built from a saved
 * Playwright storage state of a TEST account the operator owns:
 *
 *   npx tsx bench/exp/action-scripts-live.ts --script x.post --storage-state <test-account-state.json> \
 *     --inputs '{"text":"..."}' --runs 20 [--base https://x.com] [--confirm]
 *
 * Without --confirm every run is a dry run (nothing is posted). With --confirm:
 *  - each run posts once with a run-unique suffix appended to every string input;
 *  - runs are paced by the product's own action policy (HYPERCRAWL_SCRIPT_DAILY_CAP,
 *    default 20 a day; HYPERCRAWL_SCRIPT_MIN_GAP_S, default 60 s), so 20 runs take
 *    at least 19 minutes;
 *  - a success counts only if the permalink, opened on a FRESH page, shows the
 *    posted text (checkPermalink);
 *  - each success is replayed once with the same inputs: the receipt store must
 *    return "duplicate" (this checks the store, not the site; the fresh-page check
 *    above and the site's own history are the ground truth for the post).
 *
 * Refused here: linkedin.post (LinkedIn acts only in the tenant's LinkedIn profile
 * session, through the MCP server with HYPERCRAWL_LINKEDIN_ACT=1), a storage state
 * that carries LinkedIn cookies, and a --base outside the script's live site.
 * Credentials and storage states come from the operator; none is stored here.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createPlaywrightDriver } from "@hypercrawl/browser";
import { assertNoLinkedInStorageState, isLinkedInDomain, LINKEDIN_PROFILE_REQUIRED } from "@hypercrawl/core";
import {
  InMemoryIdempotencyStore,
  authorScript,
  fromPageDriver,
  interpretLoginCheck,
  libraryEntry,
  onScriptSite,
  runScript,
  type ActionPolicy,
  type InputValues,
} from "@hypercrawl/scripts";
import { InMemoryActionHistory, scriptActionPolicy, scriptPolicyLimits, type ScriptPolicyLimits } from "../../packages/mcp-server/src/script-policy.js";

export interface LivePlan {
  scriptId: string;
  base: string;
  host: string;
  inputs: InputValues;
  runs: number;
  confirm: boolean;
  limits: ScriptPolicyLimits;
  policy: ActionPolicy;
}

/** Validate the arguments and the storage state; throws on anything the product would refuse. */
export function liveRunPlan(argv: string[], storageState: unknown, env: NodeJS.ProcessEnv): LivePlan {
  const arg = (name: string) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const id = arg("script");
  const entry = id ? libraryEntry(id) : undefined;
  if (!entry || !arg("storage-state")) throw new Error("usage: --script <id> --storage-state <file> [--inputs json] [--runs n] [--base url] [--confirm]");
  if (entry.live && isLinkedInDomain(entry.live.host)) {
    throw new Error(`${entry.id}: ${LINKEDIN_PROFILE_REQUIRED} This runner never acts on LinkedIn; use hypercrawl_act action=script in the LinkedIn profile session.`);
  }
  assertNoLinkedInStorageState(storageState);
  const base = arg("base") ?? entry.live?.base;
  if (!base) throw new Error(`${entry.id} is generic: pass --base`);
  const host = new URL(base).hostname.toLowerCase();
  if (isLinkedInDomain(host)) throw new Error(LINKEDIN_PROFILE_REQUIRED);
  if (entry.live && !onScriptSite(base, entry.live.host, entry.live.hostAliases ?? [])) throw new Error(`--base ${base} is outside ${entry.live.host}`);
  const limits = scriptPolicyLimits(env);
  return {
    scriptId: entry.id,
    base,
    host,
    inputs: JSON.parse(arg("inputs") ?? "{}") as InputValues,
    runs: Number(arg("runs") ?? 20),
    confirm: argv.includes("--confirm"),
    limits,
    policy: scriptActionPolicy({ env, history: new InMemoryActionHistory() }),
  };
}

export type OpenFresh = (url: string) => Promise<{ url: string; text: string }>;

/** Open `url` on a fresh page: it must stay there (no login bounce) and show every expected text. */
export async function checkPermalink(open: OpenFresh, url: string, texts: string[]): Promise<{ ok: true } | { ok: false; reason: string }> {
  const norm = (s: string) => s.replace(/\s+/g, " ").trim();
  const page = await open(url);
  if (new URL(page.url).pathname !== new URL(url).pathname) return { ok: false, reason: `the permalink moved to ${page.url}` };
  const body = norm(page.text);
  const missing = texts.filter((t) => !body.includes(norm(t)));
  return missing.length ? { ok: false, reason: `the permalink does not show: ${missing.join(" | ")}` } : { ok: true };
}

async function main() {
  const argv = process.argv.slice(2);
  const i = argv.indexOf("--storage-state");
  const statePath = i >= 0 ? argv[i + 1] : undefined;
  const state: unknown = statePath ? JSON.parse(readFileSync(statePath, "utf8")) : undefined;
  const plan = liveRunPlan(argv, state, process.env);
  const entry = libraryEntry(plan.scriptId)!;

  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext({ storageState: state as never });
  const page = await context.newPage();
  const driver = fromPageDriver(createPlaywrightDriver(page));
  const script = await authorScript(entry, driver, { base: plan.base, host: plan.host, inputs: plan.inputs });
  const store = new InMemoryIdempotencyStore();
  const openFresh: OpenFresh = async (url) => {
    const fresh = await context.newPage();
    try {
      await fresh.goto(url, { waitUntil: "domcontentloaded" });
      await fresh.waitForTimeout(1500);
      return { url: fresh.url(), text: await fresh.locator("body").innerText() };
    } finally {
      await fresh.close();
    }
  };
  const tally: Record<string, number> = {};
  for (let n = 0; n < plan.runs; n++) {
    const these = Object.fromEntries(Object.entries(plan.inputs).map(([k, v]) => [k, typeof v === "string" && !/^https?:/.test(v) && plan.confirm ? `${v} (${Date.now().toString(36)}-${n})` : v]));
    // Wait out the minimum gap instead of failing the run on it.
    if (plan.confirm && n > 0 && plan.limits.minGapMs > 0) await new Promise((r) => setTimeout(r, plan.limits.minGapMs + 1000));
    const r = await runScript(script, these, { driver, mode: plan.confirm ? "confirm" : "dry_run", store, scope: "live", policy: plan.policy });
    let outcome: string = r.status;
    if (entry.intent === "login_check") outcome = (await interpretLoginCheck(entry, r, driver)).state;
    let permalink: Awaited<ReturnType<typeof checkPermalink>> | undefined;
    if (r.status === "succeeded" && entry.intent !== "login_check") {
      const texts = Object.values(these).filter((v): v is string => typeof v === "string" && !/^https?:/.test(v)).slice(0, 1);
      permalink = await checkPermalink(openFresh, r.resultUrl, texts);
      if (!permalink.ok) outcome = "permalink_unverified";
    }
    tally[outcome] = (tally[outcome] ?? 0) + 1;
    console.log(JSON.stringify({ n, status: r.status, outcome, resultUrl: r.status === "succeeded" ? r.resultUrl : undefined, permalink, failure: r.status === "failed" ? r.failure : undefined }));
    if (plan.confirm && r.status === "succeeded" && entry.intent !== "login_check") {
      const again = await runScript(script, these, { driver, mode: "confirm", store, scope: "live", policy: plan.policy });
      console.log(JSON.stringify({ n, replay: again.status }));
    }
  }
  console.log(JSON.stringify({ script: plan.scriptId, runs: plan.runs, confirm: plan.confirm, tally }));
  await browser.close();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
