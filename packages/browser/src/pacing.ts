/**
 * @hypercrawl/browser — the injectable human pacer (P7.4).
 *
 * `{ beforeAction, typeText, moveAndClick, dwell, scroll }` over any page that offers
 * the `DriverPage` mouse/keyboard primitives. The DOM driver uses it on its
 * click/type/scroll paths when built through `createActDriver` (or with
 * `createDriver(page, { pacer })`), and a script runtime can use it directly.
 *
 * - `beforeAction` checks the account's daily cap and quiet hours FIRST (a refusal
 *   returns immediately, nothing is slept or touched), then dwells once per page in
 *   proportion to the visible text, then sleeps a log-normal think time.
 * - `moveAndClick` moves along a curved, Fitts-timed path to a random point inside the
 *   box (not its centre) and presses with a human hold time.
 * - `typeText` types per character with digraph-dependent cadence and the occasional
 *   typo + Backspace; the field always ends with exactly the requested text.
 * - `scroll` splits a distance into wheel notches with human gaps; the total is exact.
 *
 * All randomness comes from one seeded stream, so the same seed reproduces the same
 * calls and sleeps. `sleep` and `now` are injectable for tests.
 */

import { loadEnvConfig } from "@hypercrawl/shared";
import type { DriverPage } from "@hypercrawl/core";
import {
  PROFILE_TIMING,
  createHumanRng,
  dwellMs,
  pickTargetPoint,
  planMousePath,
  planTyping,
  sampleLogNormal,
  sessionSeed,
  thinkTimeMs,
  type Box,
  type Point,
} from "./human.js";
import { hostOf, matchHostSuffix, normalizeHostList, type FrictionKind } from "./pacing-auto.js";
import {
  checkActionWindow,
  createMemoryLedger,
  defaultActionLedger,
  limitsFromEnv,
  type ActionLedger,
  type PacedActionKind,
  type PacingLimits,
  type PacingRefusal,
} from "./pacing-limits.js";

/** The page primitives the pacer drives. Raw down/up are used when present. */
export interface HumanPage
  extends Pick<
    DriverPage,
    "url" | "evaluate" | "mouseMove" | "mouseClick" | "mouseWheel" | "keyboardType" | "keyboardPress"
  > {
  mouseDown?(): Promise<void>;
  mouseUp?(): Promise<void>;
  keyDown?(key: string): Promise<void>;
  keyUp?(key: string): Promise<void>;
  /**
   * Insert text into the focused element as text (an input event, no key events).
   * Used for control characters: a typed "\n" is an Enter key press, which submits
   * forms and sends messages, so a newline or tab is inserted instead.
   */
  insertText?(text: string): Promise<void>;
}

/**
 * Checks that the element itself would receive a press at a point given as a fraction
 * of its box (0..1 on each axis). Resolves null when it would, else the reason it
 * would not ("covered by div#overlay", "disabled").
 */
export type PointCheck = (fx: number, fy: number) => Promise<string | null>;

/** Per-action profile request; wins over the per-host override and the base profile. */
export interface ActionProfileOption {
  profile?: HumanProfile;
}

export interface MoveAndClickOptions extends ActionProfileOption {
  check?: PointCheck;
}

/** A paced press was not made because the target would not receive it. */
export class TargetNotActionableError extends Error {
  readonly code = "target_not_actionable";
  constructor(public readonly reason: string) {
    super(`target would not receive the press: ${reason}`);
    this.name = "TargetNotActionableError";
  }
}

export type PacingDecision = { ok: true; waitedMs: number } | { ok: false; refusal: PacingRefusal };

export interface Pacer {
  /** Gate (caps, quiet hours), then dwell on a new page, then think. */
  beforeAction(kind: PacedActionKind, page: HumanPage, opts?: ActionProfileOption): Promise<PacingDecision>;
  /** Gate only (caps, quiet hours), with no dwell or think time. */
  permit(kind: PacedActionKind): PacingDecision;
  /** Read dwell proportional to the visible text; returns the ms slept. */
  dwell(page: HumanPage, opts?: ActionProfileOption): Promise<number>;
  /**
   * Curved move to a random point inside `box`, then a human press. Returns the point.
   * With `check`, the point is verified before the move and again just before the
   * press; if the element would not receive it, nothing is pressed and a
   * `TargetNotActionableError` is thrown.
   */
  moveAndClick(page: HumanPage, box: Box, opts?: MoveAndClickOptions): Promise<Point>;
  /** Type `text` into the focused element with human cadence; ends on exactly `text`. */
  typeText(page: HumanPage, text: string, opts?: ActionProfileOption): Promise<void>;
  /** Wheel-scroll by `dy` pixels in notches; the total is exact. */
  scroll(page: HumanPage, dy: number, opts?: ActionProfileOption): Promise<void>;
  /** Last known pointer position. */
  readonly cursor: Point;
  /** The base profile (before per-host and per-action overrides). */
  readonly profile: HumanProfile;
  /**
   * A view of this pacer with another base profile. It shares the random stream,
   * cursor, dwell memory, caps and ledger; only the default profile differs. The
   * per-host override still applies to it (per-action options win over both).
   */
  withProfile(profile: HumanProfile): Pacer;
  /** The profile an action on `url` gets with no per-action option (base, or full for a full host). */
  profileFor(url: string): HumanProfile;
  /**
   * Record friction (a challenge page, a 429, a pacing refusal, an action that failed to
   * verify) on a host. Kept for the life of the pacer and shared by every view; never
   * cleared. Under HYPERCRAWL_HUMANIZE=auto the host is paced safe from then on.
   */
  noteFriction(host: string, kind: FrictionKind): void;
  /** Friction recorded for `host` (a hostname or a URL), in first-seen order. */
  friction(host: string): FrictionKind[];
  /** Friction incidents recorded for `host`: every `noteFriction` call, repeats included. */
  incidents?(host: string): number;
}

/** A pacing profile. "off" is not a pacer: it means no pacer at all. */
export type HumanProfile = "light" | "full";
/** HYPERCRAWL_HUMANIZE: auto picks off / light / full per action (see pacing-auto.ts). */
export type HumanizeSetting = "auto" | "off" | HumanProfile;

const HUMANIZE_ALIASES: Record<string, "off" | HumanProfile> = { fast: "off", careful: "light", safe: "full" };

/**
 * Parse a HYPERCRAWL_HUMANIZE value: auto | off | light | full, with the user-facing
 * aliases fast (off), careful (light) and safe (full), and the old flag words kept
 * (0 / off / false / no = off; 1 / true / yes / on = light). Unset is auto. Anything
 * else throws.
 */
export function parseHumanize(raw: string | undefined): HumanizeSetting {
  if (raw === undefined || raw.trim() === "") return "auto";
  const v = raw.trim().toLowerCase();
  if (v === "auto" || v === "light" || v === "full") return v;
  if (v in HUMANIZE_ALIASES) return HUMANIZE_ALIASES[v]!;
  if (["0", "off", "false", "no"].includes(v)) return "off";
  if (["1", "on", "true", "yes"].includes(v)) return "light";
  throw new Error(`HYPERCRAWL_HUMANIZE: expected auto | off | light | full (or fast / careful / safe, 0 / 1), got "${raw}"`);
}

export interface PacerOptions {
  seed: string | number;
  /** Base profile. Default "full" here (the original behaviour); the env default is light. */
  profile?: HumanProfile;
  /**
   * Host suffixes whose actions use the full profile ("linkedin.com" matches
   * linkedin.com and www.linkedin.com, not notlinkedin.com). Default none.
   */
  fullHosts?: readonly string[];
  /** Account the caps are counted against. Default "default". */
  account?: string;
  /** Caps and quiet hours. Omit for none (tests, measurement). */
  limits?: PacingLimits;
  ledger?: ActionLedger;
  /** Typo rate for the full profile (light never makes typos). */
  typoRate?: number;
  /** Dwell cap; light is further capped at its own (short) maximum. */
  maxDwellMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

const realSleep = (ms: number): Promise<void> =>
  ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms));

/** In-page: words in the viewport (page words scaled by the visible fraction) and size. */
const VISIBLE_TEXT_EXPR = `(() => {
  const d = document;
  const t = d.body ? (d.body.innerText || "") : "";
  const words = t.split(/\\s+/).filter(Boolean).length;
  const h = Math.max(1, d.documentElement.scrollHeight || 1);
  const vh = window.innerHeight || 800;
  return { words: Math.round(words * Math.min(1, vh / h)), width: window.innerWidth || 1280, height: vh };
})()`;

const PRINTABLE_ASCII = /^[\x20-\x7e]$/;
/** C0 controls and DEL: typed as keys these are Enter, Tab, Backspace and the like. */
const CONTROL_CHAR = /^[\x00-\x1f\x7f]$/;
/**
 * In-page: is the focused element (through open shadow roots and same-origin frames)
 * a multi-line field, i.e. a textarea or contenteditable? Exactly `true` when it is.
 */
const FOCUS_IS_MULTILINE_EXPR = `(() => {
  let a = document.activeElement;
  for (let i = 0; a && i < 20; i++) {
    if (a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    else if ((a.tagName === "IFRAME" || a.tagName === "FRAME") && a.contentDocument && a.contentDocument.activeElement) a = a.contentDocument.activeElement;
    else break;
  }
  return !!a && (a.tagName === "TEXTAREA" || a.isContentEditable === true);
})()`;

/** How many random points to try before deciding the target is covered. */
const POINT_TRIES = 5;

export function createPacer(opts: PacerOptions): Pacer {
  const rng = createHumanRng(opts.seed);
  const fullHosts = normalizeHostList(opts.fullHosts);
  const sleep = opts.sleep ?? realSleep;
  const now = opts.now ?? ((): Date => new Date());
  const account = opts.account ?? "default";
  const ledger = opts.ledger ?? createMemoryLedger();
  const maxDwellMs = opts.maxDwellMs ?? 5000;
  const timingOf = (profile: HumanProfile) => PROFILE_TIMING[profile];
  const typoRateOf = (profile: HumanProfile): number =>
    profile === "full" ? (opts.typoRate ?? PROFILE_TIMING.full.typoRate) : PROFILE_TIMING[profile].typoRate;
  const isFullHost = (url: string): boolean => fullHosts.length > 0 && matchHostSuffix(hostOf(url), fullHosts) !== undefined;
  /** Host -> friction kinds seen, in first-seen order. Sticky for the pacer's life. */
  const frictionByHost = new Map<string, FrictionKind[]>();
  /** Host -> friction incidents (every noteFriction call). Shared by every view. */
  const incidentsByHost = new Map<string, number>();
  const normHost = (h: string): string => (/^[a-z][a-z0-9+.-]*:\/\//i.test(h) ? hostOf(h) : h.trim().toLowerCase().replace(/\.$/, ""));
  /** The profile for an action: per-action option, else full host, else the base. */
  const resolveProfile = (base: HumanProfile, page: HumanPage, o?: ActionProfileOption): HumanProfile => {
    if (o?.profile) return o.profile;
    let url = "";
    try {
      url = page.url();
    } catch {
      url = "";
    }
    return isFullHost(url) ? "full" : base;
  };
  let viewport = { width: 1280, height: 800 };
  // Unknown start position: somewhere plausible in the viewport.
  let cursor: Point = { x: rng.uniform(200, 1000), y: rng.uniform(150, 600) };
  let placed = false;
  let lastDwellUrl: string | undefined;

  async function moveTo(page: HumanPage, target: Point, targetWidth: number, profile: HumanProfile): Promise<void> {
    const tm = timingOf(profile);
    const path = planMousePath(rng, cursor, target, { targetWidth, fitts: tm.fitts, overshootRate: tm.overshootRate, curvature: tm.curvature });
    let t = 0;
    for (const p of path) {
      await sleep(p.t - t);
      t = p.t;
      await page.mouseMove(p.x, p.y);
    }
    cursor = { x: target.x, y: target.y };
    placed = true;
  }

  async function dwell(page: HumanPage, profile: HumanProfile): Promise<number> {
    const tm = timingOf(profile);
    let words = 0;
    try {
      const r = await page.evaluate<{ words?: number; width?: number; height?: number }>(VISIBLE_TEXT_EXPR);
      words = Number(r?.words) || 0;
      if (r?.width && r?.height) viewport = { width: r.width, height: r.height };
    } catch {
      // A page that cannot be read still gets the base dwell.
    }
    const ms = dwellMs(rng, words, {
      maxMs: Math.min(maxDwellMs, tm.maxDwellMs),
      base: tm.dwellBase,
      readScale: tm.readScale,
    });
    await sleep(ms);
    return ms;
  }

  function permit(kind: PacedActionKind): PacingDecision {
    if (opts.limits) {
      const gate = checkActionWindow({ account, kind, now: now(), limits: opts.limits, ledger });
      if (!gate.ok) return gate;
    }
    return { ok: true, waitedMs: 0 };
  }

  const fraction = (p: Point, box: Box): [number, number] => [
    box.width > 0 ? (p.x - box.x) / box.width : 0.5,
    box.height > 0 ? (p.y - box.y) / box.height : 0.5,
  ];

  const view = (baseProfile: HumanProfile): Pacer => ({
    get cursor(): Point {
      return { ...cursor };
    },

    get profile(): HumanProfile {
      return baseProfile;
    },

    withProfile: (profile) => view(profile),

    profileFor: (url) => (isFullHost(url) ? "full" : baseProfile),

    noteFriction(host, kind) {
      const h = normHost(host);
      if (!h) return;
      const seen = frictionByHost.get(h) ?? [];
      if (!seen.includes(kind)) seen.push(kind);
      frictionByHost.set(h, seen);
      incidentsByHost.set(h, (incidentsByHost.get(h) ?? 0) + 1);
    },

    friction: (host) => [...(frictionByHost.get(normHost(host)) ?? [])],

    incidents: (host) => incidentsByHost.get(normHost(host)) ?? 0,

    permit,

    async beforeAction(kind, page, o) {
      const gate = permit(kind);
      if (!gate.ok) return gate;
      const profile = resolveProfile(baseProfile, page, o);
      const tm = timingOf(profile);
      let waited = 0;
      const url = page.url();
      if (url !== lastDwellUrl) {
        lastDwellUrl = url;
        waited += await dwell(page, profile);
      }
      // Scrolls and single keys need less deciding than a click or an entry.
      const think = thinkTimeMs(rng, tm.thinkTime) * (kind === "scroll" || kind === "key" ? tm.minorThinkScale : 1);
      await sleep(think);
      return { ok: true, waitedMs: waited + think };
    },

    dwell: (page, o) => dwell(page, resolveProfile(baseProfile, page, o)),

    async moveAndClick(page, box, mc) {
      const check = mc?.check;
      const profile = resolveProfile(baseProfile, page, mc);
      const tm = timingOf(profile);
      let target = pickTargetPoint(rng, box);
      if (check) {
        // A partly covered target still has points that reach it: try a few.
        let reason = await check(...fraction(target, box));
        for (let i = 1; reason !== null && i < POINT_TRIES; i++) {
          target = pickTargetPoint(rng, box);
          reason = await check(...fraction(target, box));
        }
        if (reason !== null) throw new TargetNotActionableError(reason);
      }
      await moveTo(page, target, Math.max(4, Math.min(box.width, box.height)), profile);
      // Brief settle on target before pressing (verification).
      await sleep(sampleLogNormal(rng, tm.settle));
      if (check) {
        // The page may have changed during the move (a banner, a modal): look again.
        const reason = await check(...fraction(target, box));
        if (reason !== null) throw new TargetNotActionableError(reason);
      }
      if (page.mouseDown && page.mouseUp) {
        await page.mouseDown();
        await sleep(sampleLogNormal(rng, tm.clickHold));
        await page.mouseUp();
      } else {
        await page.mouseClick(target.x, target.y);
      }
      return { ...target };
    },

    async typeText(page, rawText, o) {
      const profile = resolveProfile(baseProfile, page, o);
      const tm = timingOf(profile);
      let text = rawText;
      if (/[\r\n]/.test(text)) {
        // A line break is only text in a multi-line field. In a single-line input,
        // inserting one triggers implicit form submission, so it becomes a space (what
        // pasting multi-line text into an input gives). Unknown focus counts as single-line.
        let multiLine = false;
        try {
          multiLine = (await page.evaluate<unknown>(FOCUS_IS_MULTILINE_EXPR)) === true;
        } catch {
          multiLine = false;
        }
        text = multiLine ? text.replace(/\r\n?/g, "\n") : text.replace(/\r\n|\r|\n/g, " ");
      }
      if (!page.insertText && /[\x00-\x1f\x7f]/.test(text)) {
        const c = /[\x00-\x1f\x7f]/.exec(text)![0];
        throw new Error(
          `typeText: cannot enter control character U+${c.charCodeAt(0).toString(16).padStart(4, "0")} safely on this page (no insertText); nothing was typed`,
        );
      }
      const plan = planTyping(rng, text, {
        typoRate: typoRateOf(profile),
        interKey: tm.interKey,
        keyHold: tm.keyHold,
        typoNotice: tm.typoNotice,
      });
      let prevHold = 0;
      for (const k of plan) {
        // delayMs is down-to-down; the previous key's hold already used part of it.
        await sleep(Math.max(5, k.delayMs - prevHold));
        const key = k.kind === "backspace" ? "Backspace" : k.char;
        if (k.kind !== "backspace" && CONTROL_CHAR.test(key)) {
          // Never as a key: "\n" would be Enter (submit / send), "\t" a focus move.
          await page.insertText!(key);
          prevHold = 0;
          continue;
        }
        if (page.keyDown && page.keyUp && (k.kind === "backspace" || PRINTABLE_ASCII.test(key))) {
          await page.keyDown(key);
          await sleep(k.holdMs);
          await page.keyUp(key);
          prevHold = k.holdMs;
        } else {
          if (k.kind === "backspace") await page.keyboardPress("Backspace");
          else await page.keyboardType(key);
          prevHold = 0;
        }
      }
    },

    async scroll(page, dy, o) {
      const profile = resolveProfile(baseProfile, page, o);
      const tm = timingOf(profile);
      if (!placed) {
        const spot = {
          x: rng.uniform(viewport.width * 0.3, viewport.width * 0.7),
          y: rng.uniform(viewport.height * 0.3, viewport.height * 0.7),
        };
        await moveTo(page, spot, 200, profile);
      }
      const sign = dy < 0 ? -1 : 1;
      let left = Math.abs(Math.round(dy));
      let first = true;
      while (left > 0) {
        const notch = Math.round(rng.uniform(80, 130));
        const step = left <= 130 ? left : notch;
        if (!first) await sleep(sampleLogNormal(rng, tm.scrollTick));
        first = false;
        await page.mouseWheel(0, sign * step);
        left -= step;
      }
    },
  });
  return view(opts.profile ?? "full");
}

/**
 * The pacer for an act/session driver, or undefined when HYPERCRAWL_HUMANIZE=off (or 0).
 * Seeded per account + session; caps, quiet hours, typo rate and dwell cap come from
 * the settings, and counts go to the process-wide ledger.
 */
export function pacerFromEnv(o: {
  account?: string;
  session?: string;
  env?: Record<string, string | undefined>;
  sleep?: (ms: number) => Promise<void>;
  ledger?: ActionLedger;
  /** Overrides HYPERCRAWL_HUMANIZE for this pacer ("off" = no pacer). */
  profile?: HumanizeSetting;
}): Pacer | undefined {
  const env = o.env ?? process.env;
  const { values } = loadEnvConfig(env);
  const setting: HumanizeSetting = o.profile ?? values.HYPERCRAWL_HUMANIZE;
  if (setting === "off") return undefined;
  const account = o.account ?? "default";
  // Under auto the pacer's base is light; the driver picks off / light / full per action.
  const profile: HumanProfile = setting === "auto" ? "light" : setting;
  const session = o.session ?? `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return createPacer({
    seed: sessionSeed(account, session),
    profile,
    fullHosts: values.HYPERCRAWL_HUMANIZE_FULL_HOSTS,
    account,
    // Daily caps and quiet hours protect an account's standing on a site; a generic agent
    // session (no account) gets the timing only, so long-running agents are not refused.
    ...(o.account !== undefined ? { limits: limitsFromEnv(env) } : {}),
    ledger: o.ledger ?? defaultActionLedger,
    typoRate: values.HYPERCRAWL_HUMAN_TYPO_RATE,
    maxDwellMs: values.HYPERCRAWL_HUMAN_MAX_DWELL_MS,
    ...(o.sleep ? { sleep: o.sleep } : {}),
  });
}
