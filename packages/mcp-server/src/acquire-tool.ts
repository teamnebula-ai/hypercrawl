/**
 * @hypercrawl/mcp-server — acquire-tool.ts
 *
 * The data-acquisition FRONT DOOR: run acquire()'s ladder over the cheap data
 * rungs (waterfall -> per-domain specialist) with a `data` intent, so the markdown
 * floor becomes a LOUD `blocked` outcome instead of a silent boilerplate return
 * (finding F5). This is the first MCP-tool adoption of acquire() (Issue 1A): it
 * ships as a NEW `hypercrawl_acquire` tool, leaving the existing data/crawl/agent
 * tools untouched. The ladder spans waterfall (1) -> learned extract (2) ->
 * DOM agent (3) -> set-of-marks (4) -> vision (5) -> specialist (6); the
 * extract/agent/SoM/vision rungs are OPTIONAL (present only when the handler wires
 * them). Every acquire runs under a USD cap: the caller's `maxUsd`, else
 * `HYPERCRAWL_ACQUIRE_MAX_USD` (default $0.50), so the $-priced rungs can never
 * run unbounded.
 *
 * The rung functions are INJECTED (runWaterfall / runSpecialist), so this
 * orchestration is unit-tested with no browser/network/registry. Capability
 * memory (F3) is OPTIONAL and also injected: when present it picks the cheapest
 * recently-working START rung and records each rung outcome so the ladder learns
 * (cheap-rung failures push the start up; the winning rung is reinforced); when
 * absent (e.g. no DB) the pure cold-start heuristic picks the start and nothing is
 * recorded. Memory calls are non-fatal — a DB hiccup never breaks acquisition.
 *
 * LEARNING LOOP (Phase 2, P1). Memory is keyed by host + PATH TEMPLATE (`/p/:id`).
 * When the store also implements LearningMemory, a win teaches it artifacts:
 *   - a replay template learned in the same pass from the network the browser
 *     rungs captured (method, body, the headers that matter), parameterized by the
 *     page's id/slug segments so sibling pages replay their own record;
 *   - after an agent / SoM / vision win, an extractor generated (toolgen) from the
 *     final page HTML + returned data and validated against that page.
 * The next run starts at the cheapest rung holding a usable artifact. Every use of
 * an artifact is re-verified with the intent-aware success check; a failure
 * demotes it and the ladder keeps climbing — never a silent wrong answer.
 *
 * RECORD IDENTITY (Phase 3). With no needle, a stale artifact can still return a
 * well-shaped record for a DIFFERENT entity (an endpoint that ignores the id, an
 * extractor hitting a sibling widget). Each artifact stores the identity relations
 * that held when it was learned (core `learnIdentity`: record id/url/name fields vs
 * the page's path id/slug, query ids, canonical/og:url, JSON-LD ids, title, h1),
 * and every reuse re-checks them on the new page (`checkIdentity`). A replay is
 * checked from the URL alone (no render); only when every learned relation needs
 * the page HTML is the shared single render used (its cost lands on the run). A
 * disagreement demotes the artifact and the ladder continues.
 *
 * READ SCRIPTS (Phase 7, P7.2). A hydration win whose records sit in the page's
 * PLAIN HTML stores a read recipe (core read-scripts.ts) on the template. Later
 * runs try it first as a tier-0 rung on one plain GET, no browser: the F4
 * structure check decides reuse / heal (apply and verify) or regenerate (skip
 * it); a recipe answer passes the ladder's relevance and needle rules plus shape,
 * pointer and identity guards, else the ladder runs. A failure or a regenerate is
 * a miss. The recipe is relearned from the ladder's win when that win reads the
 * recipe's own record kinds (the records drifted) or after RECIPE_MISS_LIMIT
 * consecutive misses; one page of another kind cannot replace it. The attempt
 * reports the structure decision. A recipe answer carries `route: "recipe"`.
 */

import {
  acquire,
  defaultAcquireMaxUsd,
  capabilityKeyOf,
  selectStartTier,
  succeeded,
  instantiateReplay,
  parameterizeReplay,
  learnApiFromCaptured,
  runExtractTool,
  isExtractResultUsable,
  containsNeedle,
  normalizeForMatch,
  learnIdentity,
  checkIdentity,
  identityNeedsHtml,
  parseIdentityRelations,
  readScriptsEnabled,
  parseReadRecipe,
  recipeStructureDecision,
  applyReadRecipe,
  learnReadRecipe,
  plainHydrationRecords,
  sameRecordKinds,
} from "@hypercrawl/core";
import type {
  CapturedResponse,
  AcquireResult,
  AcquireOutcome,
  CapturedRequest,
  Intent,
  LadderRung,
  LearningHooks,
  RungResult,
  RemainingBudget,
  ReadRecipe,
} from "@hypercrawl/core";
import { coldStartRung, newArtifact, usableArtifacts, InMemoryCapabilityMemory, RECIPE_MISS_LIMIT } from "@hypercrawl/registry";
import type { CapabilityOutcome, ColdStartCtx, LearnedArtifact, LearningMemory } from "@hypercrawl/registry";
import type { ToolDef } from "@hypercrawl/shared";
import type { PlatformResult } from "@hypercrawl/platforms";
import { normalizeWaterfall, normalizePlatform, normalizeExtract, isTransientAgentStop } from "./rung-runners.js";

export { defaultAcquireMaxUsd };

/** Process-local capability memory used when no database is configured. */
const LOCAL_CAPABILITY_MEMORY = new InMemoryCapabilityMemory();

/** `HYPERCRAWL_LEARNING=0` turns the learning loop off (routing memory still records). */
export function learningEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.HYPERCRAWL_LEARNING !== "0";
}

/**
 * The capability store for an acquisition: the Postgres store when DATABASE_URL is
 * set, else one process-local in-memory store. With learning disabled the store is
 * narrowed to routing only (no artifacts are read or written).
 */
export function capabilityStoreFor(
  env: Record<string, string | undefined>,
  makeDbStore: () => DataAcquireMemory,
): DataAcquireMemory {
  const store: DataAcquireMemory = env.DATABASE_URL ? makeDbStore() : LOCAL_CAPABILITY_MEMORY;
  if (learningEnabled(env)) return store;
  return { startRung: (...a) => store.startRung(...a), record: (...a) => store.record(...a) };
}

/**
 * One render per URL per acquisition, shared by every rung (waterfall, learned
 * extractor, extractor learning), with the render's captured API traffic kept
 * for single-pass learning.
 */
export interface PageMemo {
  render(url: string): Promise<string>;
  pageHtml(url: string): Promise<string | null>;
  captured(url: string): CapturedResponse[] | undefined;
}

export function createPageMemo(
  fetch: (url: string, onApiResponses: (captured: CapturedResponse[]) => void) => Promise<string>,
): PageMemo {
  const pages = new Map<string, Promise<string>>();
  const captured = new Map<string, CapturedResponse[]>();
  const render = (url: string): Promise<string> => {
    let p = pages.get(url);
    if (!p) {
      p = fetch(url, (c) => captured.set(url, c));
      pages.set(url, p);
    }
    return p;
  };
  return {
    render,
    pageHtml: (url) => render(url).catch(() => null),
    captured: (url) => captured.get(url),
  };
}

/**
 * The slice of @hypercrawl/registry's CapabilityMemory the data front door uses.
 * Structural, so tests inject a fake and the real store satisfies it directly.
 * The LearningMemory half is optional: a store without it routes but never learns.
 */
export interface DataAcquireMemory extends Partial<LearningMemory> {
  startRung(tenantId: string, domain: string, pageType: string, coldCtx: ColdStartCtx): Promise<number>;
  record(
    tenantId: string,
    domain: string,
    pageType: string,
    tier: number,
    outcome: CapabilityOutcome,
  ): Promise<void>;
}

/** What the learning loop hands the cheap rungs on a later run. */
export interface LearnedForRun {
  /** A replay request instantiated for this URL from the learned path-template replay. */
  api?: CapturedRequest;
  /**
   * Replay NO stored template on this pass (a learned replay was just found stale;
   * an older stored copy of the same request must not answer instead).
   */
  noReplay?: boolean;
}

export interface DataAcquireDeps {
  /**
   * Run the data waterfall (rungs 0/1) for url+needle. Real: core.acquireData.
   * `learned.api`, when given, is the learned replay for this URL: the waterfall
   * must try it as its Layer-1 template (and report `replayFailed` when it fails).
   * Return `captured` when the browser pass recorded network (single-pass learning).
   */
  runWaterfall: (url: string, needle: string, learned?: LearnedForRun) => Promise<AcquireResult>;
  /** Run the platform provider (rung 6); null when inapplicable. Real: platformFetch. */
  runSpecialist: (url: string) => Promise<PlatformResult | null>;
  /**
   * Optional rung 2: run a learned extract tool (registry selectors). Returns a
   * normalized RungResult, or null when no tool applies (skip). Present only when
   * the handler wires it.
   */
  runExtract?: (url: string) => Promise<RungResult | null>;
  /**
   * Optional rung 3: drive the DOM agent to extract the data (normalized RungResult).
   * `remaining` is the budget left after cheaper rungs — the agent caps its own
   * spend by it so two $-priced rungs can't each spend the full per-acquire total.
   */
  runAgent?: (url: string, remaining?: RemainingBudget) => Promise<RungResult>;
  /** Optional rung 4: the set-of-marks agent; null = fallthrough to vision (rung 5).
   *  `remaining` is the budget left after cheaper rungs (see runAgent). */
  runSom?: (url: string, remaining?: RemainingBudget) => Promise<RungResult | null>;
  /** Optional rung 5: drive the computer-use vision loop (normalized RungResult).
   *  `remaining` is the budget left after cheaper rungs (see runAgent). */
  runVision?: (url: string, remaining?: RemainingBudget) => Promise<RungResult>;
  /** Per-call cost estimate for the specialist rung (USD). Default 0 for native. */
  specialistCostUsd?: number;
  /**
   * Per-acquire USD budget (short-circuits the climb, and is threaded to the
   * $-priced rungs as `remaining`). Unset = `defaultAcquireMaxUsd()`
   * (env `HYPERCRAWL_ACQUIRE_MAX_USD`, default 0.50).
   */
  maxUsd?: number;
  /** Per-acquire Hermes slot-seconds budget (F2). */
  maxSlotSeconds?: number;
  /** True when a per-domain specialist handles this URL — steers the cold-start rung. */
  hasSpecialist?: boolean;
  /**
   * Optional capability memory (F3). When present, `startRung` picks the start
   * rung and every non-skip rung outcome is recorded. When omitted, the pure
   * cold-start heuristic picks the start and nothing is recorded. `pageType`
   * should be the URL's path template (core `pathTemplateOf`), the key the
   * learning loop stores artifacts under.
   */
  memory?: { store: DataAcquireMemory; tenantId: string; domain: string; pageType: string };
  /**
   * The page HTML for this URL (memoized per acquisition by the caller so every
   * rung shares one render). Needed to run a learned extractor and to learn one.
   */
  pageHtml?: (url: string) => Promise<string | null>;
  /**
   * Generate candidate extract tools from a page (toolgen generateTemplate).
   * `fields` are hints derived from the data the winning rung returned. Absent =
   * no extractor learning.
   */
  generateExtractor?: (url: string, html: string, fields?: string[]) => Promise<ToolDef[]>;
  /**
   * Read scripts: one plain GET of the page (status and content type checked, no
   * page-class veto), or null when it failed. Should share its fetch with the
   * waterfall's fetch first so a recipe that falls back costs no second GET.
   * Absent = no read recipes are learned or run.
   */
  fetchPlainHtml?: (url: string) => Promise<string | null>;
  /** Learn and run read recipes. Default `HYPERCRAWL_READ_SCRIPTS` (on). Needs fetchPlainHtml and a learning store. */
  readScripts?: boolean;
  /** Mirror a freshly learned replay request elsewhere (e.g. the registry). Non-fatal. */
  onApiLearned?: (url: string, req: CapturedRequest) => void;
  /** Clock (tests / bench). */
  now?: () => Date;
}

/** A learned replay: the path-template request plus the shape of the response it was learned from. */
export interface ApiArtifactPayload {
  request: CapturedRequest;
  /** Key paths (depth ≤ 3) of the learned response; a replay must keep this shape. */
  shape: string[];
}

/** Key paths of a JSON document (objects by key, arrays through their first element). */
export function shapeOf(v: unknown, prefix = "", depth = 0, out: Set<string> = new Set()): string[] {
  if (depth > 3 || v === null || typeof v !== "object") return [...out];
  if (Array.isArray(v)) {
    if (v.length > 0) shapeOf(v[0], `${prefix}[].`, depth + 1, out);
    return [...out];
  }
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    out.add(prefix + k);
    shapeOf(x, `${prefix}${k}.`, depth + 1, out);
  }
  return [...out];
}

/**
 * Does a replayed payload still look like the document the replay was learned
 * from? A stale endpoint often answers 200 with an error envelope or a different
 * resource — non-empty, so the generic emptiness check passes it. Requiring the
 * key structure to mostly match (Jaccard ≥ 0.5) catches that without a needle.
 */
export function shapeMatches(learned: string[], data: unknown): boolean {
  if (learned.length === 0) return true;
  const got = new Set(shapeOf(data));
  if (got.size === 0) return false;
  let inter = 0;
  for (const k of learned) if (got.has(k)) inter++;
  return inter / (learned.length + got.size - inter) >= 0.5;
}

/** Field-name hints from the data a rung returned (top-level keys of the record). */
export function fieldHints(data: unknown): string[] | undefined {
  const rec = Array.isArray(data) ? data[0] : data;
  if (rec === null || typeof rec !== "object" || Array.isArray(rec)) return undefined;
  const keys = Object.keys(rec as Record<string, unknown>).filter((k) => /^[A-Za-z_][\w-]{0,40}$/.test(k));
  return keys.length > 0 ? keys.slice(0, 12) : undefined;
}

/** Does an extracted value appear in the data the winning rung returned? */
function valueBacked(data: unknown, value: string): boolean {
  if (normalizeForMatch(value).length < 2) return false;
  if (containsNeedle(data, value)) return true;
  // "$19.99" extracted vs 19.99 returned: compare the numeric core.
  const num = value.replace(/[^\d.]/g, "").replace(/^\.+|\.+$/g, "");
  return /\d/.test(num) && num.length >= 2 && containsNeedle(data, num);
}

/**
 * Validate a generated extractor against the page it was generated from and the
 * data the expensive rung returned there: it must resolve most of its fields
 * (isExtractResultUsable), carry the needle when one was asked for, and at least
 * half of its filled fields must be backed by the returned data. A tool that
 * extracts something else from the page is rejected — it would be a wrong answer
 * on the next run.
 */
export function validateLearnedExtractor(tool: ToolDef, html: string, data: unknown, needle = ""): boolean {
  if (tool._ghost_meta.type !== "extract") return false;
  let res;
  try {
    res = runExtractTool(tool, html);
  } catch {
    return false;
  }
  if (!isExtractResultUsable(res)) return false;
  if (needle && !containsNeedle(res.fields, needle)) return false;
  const filled = Object.values(res.fields).filter((v) => v.length > 0);
  const backed = filled.filter((vals) => vals.some((v) => valueBacked(data, v))).length;
  return backed >= Math.max(1, Math.ceil(filled.length / 2));
}

/**
 * Run the data front door. The ladder is cost-ordered [waterfall (tier 1) ->
 * specialist (tier 6)]; acquire() climbs to the specialist only when the
 * waterfall did NOT satisfy the data intent (a markdown floor / empty payload
 * fails the intent-aware success check, F5). The START rung comes from capability
 * memory when available (cheapest-that-recently-works, pulled down to the rung of
 * a usable learned artifact), else the cold-start heuristic (a matched specialist
 * -> start at the specialist, skipping the waterfall). Returns the AcquireOutcome.
 */
export async function runDataAcquire(
  url: string,
  opts: { needle?: string },
  deps: DataAcquireDeps,
): Promise<AcquireOutcome> {
  const needle = opts.needle ?? "";
  const intent: Intent = { kind: "data", ...(opts.needle ? { needle: opts.needle } : {}) };
  const now = deps.now ?? (() => new Date());
  const mem = deps.memory;
  const learnStore = mem?.store.getArtifacts && mem.store.putArtifact && mem.store.verifyArtifact ? mem.store : undefined;
  const key = capabilityKeyOf(url);
  // The resolved capability template (sibling evidence can template a single-word
  // slug that pathTemplateOf keeps literal): URL identity and replay binding use it.
  const template = mem?.pageType;
  const tmplOpt = template ? { template } : {};

  // Usable learned artifacts for this host + path template (non-fatal lookup).
  let artifacts: LearnedArtifact[] = [];
  // A demoted replay for this template: no stored copy of a replay may answer either.
  let apiDemoted = false;
  if (mem && learnStore && key) {
    try {
      const all = await learnStore.getArtifacts!(mem.tenantId, mem.domain, mem.pageType);
      artifacts = usableArtifacts(all, key.path, now().getTime());
      apiDemoted = all.some((a) => a.kind === "api" && a.demoted);
    } catch {
      artifacts = [];
    }
  }
  const learnedApi = artifacts.find((a) => a.kind === "api");
  const readScripts =
    (deps.readScripts ?? readScriptsEnabled()) && Boolean(deps.fetchPlainHtml) && Boolean(mem && learnStore && key);
  // A verified API replay is the stronger artifact: the recipe runs only without one.
  const recipeArtifact = artifacts.find((a) => a.kind === "recipe");
  const recipe = readScripts && !learnedApi ? parseReadRecipe(recipeArtifact?.payload) : null;
  // Learn (or relearn) a recipe from this run's win: none usable, or this run's miss
  // demotes the stored one (RECIPE_MISS_LIMIT consecutive misses), or the miss's ladder
  // win reads the recipe's own record kinds (the records drifted). A miss whose win is
  // another record kind keeps the recipe, so one odd page cannot replace it (no thrash).
  let relearnRecipe = recipe === null;
  let recipeMissed = false;
  const recipeMissDemotes = (recipeArtifact?.failures ?? 0) + 1 >= RECIPE_MISS_LIMIT;
  const learnedTool = artifacts.find((a) => a.kind === "extractor");
  const apiIdentity = parseIdentityRelations(learnedApi?.identity);
  const toolIdentity = parseIdentityRelations(learnedTool?.identity);

  /**
   * Does a replayed record belong to the page at `u`? URL anchors first (free).
   * Only when every learned relation needs the page HTML is the shared render
   * used — a cheap probe next to the wrong answer it prevents.
   */
  const identityAgrees = async (u: string, relations: ReturnType<typeof parseIdentityRelations>, data: unknown): Promise<boolean> => {
    if (relations.length === 0) return true;
    const html = identityNeedsHtml(relations) && deps.pageHtml ? await deps.pageHtml(u) : null;
    return checkIdentity(relations, u, html, data, tmplOpt).verdict !== "mismatch";
  };

  /** Verify a learned artifact right where it ran, BEFORE any re-learn of this run. */
  const verify = async (kind: LearnedArtifact["kind"], ok: boolean): Promise<void> => {
    if (!mem || !learnStore) return;
    try {
      await learnStore.verifyArtifact!(mem.tenantId, mem.domain, mem.pageType, kind, ok, { now });
    } catch {
      // non-fatal
    }
  };

  // Read recipe (tier 0): one plain GET, structure check, apply + verify. Never a browser.
  const recipeRung: LadderRung | null = recipe
    ? {
        tier: 0,
        run: async (u) => {
          let html: string | null = null;
          try {
            html = await deps.fetchPlainHtml!(u);
          } catch {
            html = null;
          }
          // A failed GET says nothing about the recipe: skip it, keep it.
          if (!html) return { via: "hydration", costUsd: 0, skip: true, reason: "recipe_fetch_failed" };
          let decision: "reuse" | "heal" | "regenerate" = "heal";
          try {
            decision = recipeStructureDecision(recipe, html).decision;
          } catch {
            decision = "heal";
          }
          if (decision === "regenerate") {
            // Skipped, no answer. It counts as a miss; the recipe is relearned once it is demoted.
            await verify("recipe", false);
            recipeMissed = true;
            relearnRecipe = recipeMissDemotes;
            return { via: "hydration", costUsd: 0, skip: true, reason: "recipe_regenerate" };
          }
          // reuse and heal both apply the recipe; neither answers without passing every check.
          const applied = applyReadRecipe(recipe, u, html, needle, tmplOpt);
          const r: RungResult = applied.ok
            ? { via: "hydration", data: applied.data, served: "fetch", route: "recipe", costUsd: 0, slotSeconds: 0 }
            : { via: "hydration", costUsd: 0, slotSeconds: 0, reason: applied.reason };
          const ok = applied.ok && succeeded(intent, r);
          await verify("recipe", ok);
          if (!ok) {
            recipeMissed = true;
            relearnRecipe = recipeMissDemotes;
            return { via: "hydration", costUsd: 0, slotSeconds: 0, reason: applied.ok ? "recipe_intent_not_satisfied" : applied.reason, artifact: { kind: "recipe", ok: false, structure: decision } };
          }
          return { ...r, artifact: { kind: "recipe", ok: true, structure: decision } };
        },
      }
    : null;

  // Cost-ordered ladder: waterfall (1) -> learned extract (2) -> DOM agent (3) ->
  // set-of-marks (4) -> vision (5) -> per-domain specialist (6). The extract/agent/
  // SoM/vision rungs are present only when the handler wires them (or, for rung 2,
  // when a learned extractor exists); acquire() climbs through whichever exist.
  const fullLadder: LadderRung[] = [
    {
      tier: 1,
      run: async (u) => {
        const learnedReplay = learnedApi?.payload as ApiArtifactPayload | undefined;
        const api = learnedReplay?.request ? instantiateReplay(u, learnedReplay.request, template) : null;
        let res = await deps.runWaterfall(u, needle, api ? { api } : apiDemoted ? { noReplay: true } : undefined);
        let apiOk = api !== null && res.source === "api-replay" && !res.replayFailed;
        let wrongRecord = false;
        if (apiOk && !shapeMatches(learnedReplay!.shape ?? [], res.data)) {
          // The learned endpoint answered, but not with the document it was learned
          // from (error envelope / different resource): stale.
          apiOk = false;
        } else if (apiOk && !(await identityAgrees(u, apiIdentity, res.data))) {
          // Well-shaped, but for a different record than this page's: stale.
          apiOk = false;
          wrongRecord = true;
        }
        if (api !== null && !apiOk && res.source === "api-replay") {
          // Never return a stale replay's data — rerun without it (browser tiers).
          res = await deps.runWaterfall(u, needle, { noReplay: true });
        }
        const r = normalizeWaterfall(res);
        if (res.captured && res.captured.length > 0) r.captured = res.captured;
        if (wrongRecord && r.reason === undefined) r.reason = "learned_replay_wrong_record";
        if (api) {
          r.artifact = { kind: "api", ok: apiOk };
          await verify("api", apiOk && succeeded(intent, r));
        }
        return r;
      },
    },
  ];
  const tool = learnedTool?.payload as ToolDef | undefined;
  if (deps.runExtract || (tool && deps.pageHtml)) {
    fullLadder.push({
      tier: 2,
      run: async (u) => {
        let staleTool = false;
        if (tool && deps.pageHtml) {
          const html = await deps.pageHtml(u);
          if (html) {
            let r: RungResult | null = null;
            try {
              const res = runExtractTool(tool, html);
              if (isExtractResultUsable(res)) r = normalizeExtract(res);
            } catch {
              r = null;
            }
            const ok = r !== null && succeeded(intent, r) && checkIdentity(toolIdentity, u, html, r.data, tmplOpt).verdict !== "mismatch";
            await verify("extractor", ok);
            if (r && ok) return { ...r, html, artifact: { kind: "extractor", ok: true } };
            staleTool = true;
          }
        }
        const r = deps.runExtract ? await deps.runExtract(u) : null;
        if (!staleTool) return r;
        // The learned extractor failed (demoted above); report it on the attempt.
        return r
          ? { ...r, artifact: { kind: "extractor", ok: false } }
          : { via: "extract", costUsd: 0, slotSeconds: 0, reason: "learned_extractor_stale", artifact: { kind: "extractor", ok: false } };
      },
    });
  }
  if (deps.runAgent) fullLadder.push({ tier: 3, run: (u, _i, rem) => deps.runAgent!(u, rem) });
  if (deps.runSom) fullLadder.push({ tier: 4, run: (u, _i, rem) => deps.runSom!(u, rem) });
  if (deps.runVision) fullLadder.push({ tier: 5, run: (u, _i, rem) => deps.runVision!(u, rem) });
  fullLadder.push({
    tier: 6,
    run: async (u) => normalizePlatform(await deps.runSpecialist(u), deps.specialistCostUsd ?? 0),
  });
  const coldCtx: ColdStartCtx = { hasSpecialist: deps.hasSpecialist ?? false };

  // Pick the START rung: learned memory when available (cheapest recently-working
  // rung), else the pure cold-start heuristic. A memory failure is non-fatal.
  let remembered = coldStartRung(coldCtx);
  if (mem) {
    try {
      remembered = await mem.store.startRung(mem.tenantId, mem.domain, mem.pageType, coldCtx);
    } catch {
      // keep the cold-start tier
    }
  }
  const startTier = selectStartTier(
    fullLadder.map((r) => r.tier),
    { remembered, learned: artifacts.filter((a) => a.kind !== "recipe").map((a) => a.tier) },
  );

  const learning: LearningHooks | undefined =
    mem && learnStore && key
      ? {
          learnApi: async (u, captured, _intent, data) => {
            const req = await learnApiFromCaptured(captured, needle, { data });
            if (!req) return false;
            const p = parameterizeReplay(u, req, template);
            const source = captured.find(
              (c) => c.url === req.url && c.method === req.method && (req.body === undefined || c.requestBody === req.body),
            );
            const payload: ApiArtifactPayload = { request: p.request, shape: shapeOf(source?.body) };
            // The page was already rendered for this win (captured traffic comes from it).
            const html = deps.pageHtml ? await deps.pageHtml(u).catch(() => null) : null;
            const identity = learnIdentity(u, html, source?.body, tmplOpt);
            await learnStore.putArtifact!(
              mem.tenantId,
              mem.domain,
              mem.pageType,
              newArtifact("api", payload, now().getTime(), {
                ...(p.generalizable ? {} : { exactPath: key.path }),
                identity,
              }),
            );
            try {
              deps.onApiLearned?.(u, req);
            } catch {
              // non-fatal
            }
            return true;
          },
          ...(deps.generateExtractor
            ? {
                learnExtractor: async (u: string, html: string, data: unknown) => {
                  const tools = await deps.generateExtractor!(u, html, fieldHints(data));
                  const good = tools.find((t) => validateLearnedExtractor(t, html, data, needle));
                  if (!good) return false;
                  // An extractor reads the same DOM, so <h1> agreement is not independent evidence.
                  const identity = learnIdentity(u, html, runExtractTool(good, html).fields, { skipH1: true, ...tmplOpt });
                  await learnStore.putArtifact!(
                    mem.tenantId,
                    mem.domain,
                    mem.pageType,
                    newArtifact("extractor", good, now().getTime(), { identity }),
                  );
                  return true;
                },
              }
            : {}),
          ...(deps.pageHtml ? { pageHtml: deps.pageHtml } : {}),
        }
      : undefined;

  const outcome = await acquire(url, intent, {
    // The recipe rung runs first; the ladder below it starts where it would have.
    ...(recipeRung
      ? { ladder: [recipeRung, ...fullLadder.filter((r) => r.tier >= startTier)] }
      : { ladder: fullLadder, startTier }),
    maxUsd: deps.maxUsd ?? defaultAcquireMaxUsd(),
    ...(deps.maxSlotSeconds !== undefined ? { maxSlotSeconds: deps.maxSlotSeconds } : {}),
    ...(learning ? { learning } : {}),
  });

  // Record each non-skip rung attempt so memory learns: a cheap rung that failed
  // the intent pushes the start rung up next time; the winning rung is reinforced.
  // Non-fatal — a record failure must never break the acquisition result.
  if (readScripts && (relearnRecipe || recipeMissed) && !outcome.blocked && outcome.route === undefined && outcome.via === "hydration") {
    await learnRecipe(url, needle, outcome, deps, mem!, learnStore!, now, relearnRecipe ? null : recipe);
  }

  if (mem) {
    for (const attempt of outcome.attempts) {
      if (attempt.via === "skip") continue;
      // The recipe keeps its own verification state; tier 0 is not a ladder rung.
      if (attempt.tier === 0) continue;
      // F3 flake rule: a transient agent/vision stop (timeout / error) is a blip,
      // NOT a capability failure — never record it, so a network hiccup can't
      // demote a rung that normally works. The agent/vision normalizers fold such
      // stops into blocked + reason, so the attempt's reason carries the signal.
      if (!attempt.ok && attempt.reason !== undefined && isTransientAgentStop(attempt.reason)) {
        continue;
      }
      const capOutcome: CapabilityOutcome = attempt.ok
        ? { kind: "success", costUsd: attempt.costUsd }
        : { kind: "failure", costUsd: attempt.costUsd };
      try {
        await mem.store.record(mem.tenantId, mem.domain, mem.pageType, attempt.tier, capOutcome);
      } catch {
        // non-fatal
      }
    }
  }

  return outcome;
}

/**
 * Learn a read recipe from a hydration win, verified on the page's PLAIN HTML.
 * A fetch-served win learns from the records it returned. A rendered win learns
 * only when the plain HTML already carried records of the same kinds that pass
 * the ladder's relevance and needle rules (the page classifier had sent it to the
 * render: app shell, thin, video). The recipe must answer its own page before it
 * is stored. After a tolerated miss (`sameKindsAs`), it replaces the stored recipe
 * only when it reads the same record kinds. Non-fatal.
 */
async function learnRecipe(
  url: string,
  needle: string,
  outcome: AcquireOutcome,
  deps: DataAcquireDeps,
  mem: NonNullable<DataAcquireDeps["memory"]>,
  store: DataAcquireMemory,
  now: () => Date,
  /** Replace this recipe only with one of the same record kinds (a tolerated miss). */
  sameKindsAs: ReadRecipe | null = null,
): Promise<void> {
  try {
    const html = await deps.fetchPlainHtml!(url);
    if (!html) return;
    let data: unknown = outcome.data;
    if (outcome.served !== "fetch") {
      const plain = plainHydrationRecords(html, needle);
      const won = new Set(Array.isArray(outcome.data) ? outcome.data.map((r) => (r as { source?: unknown }).source) : []);
      if (plain.length === 0 || plain.some((r) => !won.has(r.source))) return;
      data = plain;
    }
    const template = mem.pageType;
    const recipe = learnReadRecipe({ url, html, via: "hydration", served: "fetch", data, needle, template });
    if (!recipe || !applyReadRecipe(recipe, url, html, needle, { template }).ok) return;
    if (sameKindsAs && !sameRecordKinds(sameKindsAs, recipe)) return;
    await store.putArtifact!(mem.tenantId, mem.domain, mem.pageType, newArtifact("recipe", recipe, now().getTime()));
  } catch {
    // non-fatal
  }
}
