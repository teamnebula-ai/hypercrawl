/**
 * @hypercrawl/browser — human-behaviour primitives (P7.4).
 *
 * Timing and motion are drawn from distributions, never constants: log-normal think
 * times, Fitts-timed minimum-jerk mouse paths that curve and sometimes overshoot and
 * correct, per-character typing cadence that varies with the digraph, an occasional
 * typo fixed with Backspace, and a read dwell proportional to the text on screen.
 *
 * Every draw goes through a seeded RNG, so a run is reproducible in tests; real runs
 * seed per identity + session (`sessionSeed`).
 *
 * PARAMETER SOURCES. The numbers in `HUMAN_PRIORS` are LITERATURE PRIORS: values taken
 * from (or rounded from) published HCI / keystroke-dynamics work as recalled, not
 * fitted to our own users. Nobody has measured them on HyperCrawl's owners yet; treat
 * them as a reasonable starting distribution to replace with measured data.
 *  - Think time: Keystroke-Level Model mental-preparation operator M = 1.35 s
 *    (Card, Moran & Newell, "The Psychology of Human-Computer Interaction", 1983). A
 *    script step is an already-made decision, so we centre lower (0.8 s) and keep the
 *    right-skewed log-normal shape that response-time distributions show (Luce, 1986).
 *  - Pointing time: Fitts' law MT = a + b * log2(D/W + 1) (Fitts, 1954; Shannon form,
 *    MacKenzie, 1992). Mouse throughput in ISO 9241-9 studies is about 3.7–4.9 bits/s
 *    (Soukoreff & MacKenzie, 2004), so b ~ 1/4.5 s/bit ~ 220 ms/bit, a ~ 120 ms.
 *  - Path shape: minimum-jerk velocity profile (Flash & Hogan, 1985); a primary
 *    submovement that often misses and is followed by a corrective one (Meyer et al.,
 *    1988, optimized-submovement model), overshoot being the commoner miss for fast
 *    aimed movements (Elliott, Helsen & Chua, 2001). Overshoot rate 0.3, size 3–8% of D.
 *  - Endpoint scatter: aimed endpoints are roughly normal around the target centre
 *    with an effective width ~ 4.13 sd (Fitts effective-width convention), so we use
 *    sd = width / 6 and clamp inside the box.
 *  - Typing: mean inter-key interval ~ 239 ms for 168k typists (Dhakal, Feit,
 *    Kristensson & Oulasvirta, "Observations on Typing from 136 Million Keystrokes",
 *    CHI 2018), key hold ~ 100 ms in the same corpus; alternate-hand digraphs are
 *    faster than same-hand, same-finger slowest (Salthouse, 1986; Gentner, 1983).
 *  - Mouse button hold ~ 100 ms (mouse-dynamics literature, e.g. Ahmed & Traore, 2007).
 *  - Reading: ~ 238 wpm silent reading of non-fiction (Brysbaert, 2019); before
 *    acting people skim a fraction of what is on screen, so dwell uses ~15% of the
 *    full read time, capped.
 */

export interface HumanRng {
  /** Uniform in [0, 1). */
  next(): number;
  uniform(lo: number, hi: number): number;
  normal(mean?: number, sd?: number): number;
  chance(p: number): boolean;
}

export interface LogNormalSpec {
  /** Median (= exp(mu)) in milliseconds. */
  medianMs: number;
  /** Standard deviation of ln(x). */
  sigma: number;
  minMs: number;
  maxMs: number;
}

export interface Point {
  x: number;
  y: number;
}
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}
/** A path sample: position plus ms since the movement started. */
export interface PathPoint extends Point {
  t: number;
}

export type KeyStroke =
  | { kind: "char"; char: string; delayMs: number; holdMs: number }
  | { kind: "backspace"; delayMs: number; holdMs: number };

/** Literature priors (see the file header for sources). Not measured on our users. */
export const HUMAN_PRIORS = {
  thinkTime: { medianMs: 800, sigma: 0.5, minMs: 250, maxMs: 6000 } as LogNormalSpec,
  interKey: { medianMs: 190, sigma: 0.38, minMs: 35, maxMs: 1500 } as LogNormalSpec,
  keyHold: { medianMs: 100, sigma: 0.25, minMs: 40, maxMs: 300 } as LogNormalSpec,
  clickHold: { medianMs: 95, sigma: 0.3, minMs: 40, maxMs: 300 } as LogNormalSpec,
  /** Pause between noticing a typo and pressing Backspace. */
  typoNotice: { medianMs: 320, sigma: 0.4, minMs: 120, maxMs: 1500 } as LogNormalSpec,
  /** Gap between wheel notches while scrolling. */
  scrollTick: { medianMs: 70, sigma: 0.45, minMs: 16, maxMs: 400 } as LogNormalSpec,
  /** Fixed part of a read dwell (orienting), before any reading. */
  dwellBase: { medianMs: 350, sigma: 0.4, minMs: 120, maxMs: 2000 } as LogNormalSpec,
  /** Fitts' law, Shannon form, mouse. */
  fitts: { aMs: 120, bMsPerBit: 220, sigma: 0.15 },
  overshootRate: 0.3,
  /** Words per minute for silent reading, and the fraction read before acting. */
  readingWpm: 238,
  readFraction: { median: 0.15, sigma: 0.5 },
  /** Per-character typo probability (letters only). Low by default. */
  typoRate: 0.01,
} as const;

/**
 * Per-profile timing. `full` is exactly `HUMAN_PRIORS` (the literature priors above).
 * `light` keeps the cheap tells-removal (curved minimum-jerk path to a random point in
 * the box, varied typing cadence, nothing repeated exactly) but cuts the expensive
 * parts: think time and read dwell are short and there is no reading term, pointing is
 * a quick flick (Fitts constants of a fast, practised mouse user, not the ISO 9241-9
 * means), typing is a fast typist (~80 ms down-to-down, ~140 wpm) with no typos. These
 * light numbers are engineering choices for a per-click budget of <= 300 ms median,
 * NOT fitted to human data.
 */
export interface ProfileTiming {
  thinkTime: LogNormalSpec;
  dwellBase: LogNormalSpec;
  /** Multiplier on the reading term of the dwell; 0 = no reading. */
  readScale: number;
  /** Cap on the dwell for this profile (the caller's cap still applies). */
  maxDwellMs: number;
  interKey: LogNormalSpec;
  keyHold: LogNormalSpec;
  clickHold: LogNormalSpec;
  /** Pause on target before pressing. */
  settle: LogNormalSpec;
  typoNotice: LogNormalSpec;
  scrollTick: LogNormalSpec;
  fitts: { aMs: number; bMsPerBit: number; sigma: number };
  overshootRate: number;
  /** SD of the path's bow, as a fraction of the distance (primary submovement). */
  curvature: number;
  /** Default typo rate (a pacer option or setting may override it for full). */
  typoRate: number;
  /** Think multiplier for scrolls and single keys. */
  minorThinkScale: number;
}

export const PROFILE_TIMING: Record<"light" | "full", ProfileTiming> = {
  full: {
    thinkTime: HUMAN_PRIORS.thinkTime,
    dwellBase: HUMAN_PRIORS.dwellBase,
    readScale: 1,
    maxDwellMs: Infinity,
    interKey: HUMAN_PRIORS.interKey,
    keyHold: HUMAN_PRIORS.keyHold,
    clickHold: HUMAN_PRIORS.clickHold,
    settle: { medianMs: 70, sigma: 0.45, minMs: 15, maxMs: 400 },
    typoNotice: HUMAN_PRIORS.typoNotice,
    scrollTick: HUMAN_PRIORS.scrollTick,
    fitts: HUMAN_PRIORS.fitts,
    overshootRate: HUMAN_PRIORS.overshootRate,
    curvature: 0.07,
    typoRate: HUMAN_PRIORS.typoRate,
    minorThinkScale: 0.5,
  },
  light: {
    thinkTime: { medianMs: 60, sigma: 0.35, minMs: 45, maxMs: 300 },
    dwellBase: { medianMs: 70, sigma: 0.35, minMs: 30, maxMs: 250 },
    readScale: 0,
    maxDwellMs: 250,
    interKey: { medianMs: 80, sigma: 0.35, minMs: 30, maxMs: 400 },
    keyHold: { medianMs: 55, sigma: 0.25, minMs: 25, maxMs: 140 },
    clickHold: { medianMs: 45, sigma: 0.3, minMs: 25, maxMs: 150 },
    settle: { medianMs: 18, sigma: 0.45, minMs: 6, maxMs: 100 },
    typoNotice: { medianMs: 150, sigma: 0.35, minMs: 60, maxMs: 500 },
    scrollTick: { medianMs: 30, sigma: 0.4, minMs: 10, maxMs: 150 },
    fitts: { aMs: 40, bMsPerBit: 22, sigma: 0.15 },
    overshootRate: 0.1,
    // Fewer overshoot corrections than full, so a little more bow keeps paths from
    // reading as straight lines. Costs no time.
    curvature: 0.17,
    typoRate: 0,
    minorThinkScale: 0.5,
  },
};

// ---------------------------------------------------------------------------
// Seeded RNG: xmur3 string hash -> mulberry32.
// ---------------------------------------------------------------------------

function xmur3(str: string): number {
  let h = 1779033703 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  h = Math.imul(h ^ (h >>> 16), 2246822507);
  h = Math.imul(h ^ (h >>> 13), 3266489909);
  return (h ^= h >>> 16) >>> 0;
}

export function createHumanRng(seed: string | number): HumanRng {
  let a = xmur3(String(seed));
  let spare: number | undefined;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    uniform: (lo, hi) => lo + (hi - lo) * next(),
    normal(mean = 0, sd = 1): number {
      if (spare !== undefined) {
        const z = spare;
        spare = undefined;
        return mean + sd * z;
      }
      let u = 0;
      while (u === 0) u = next();
      const v = next();
      const r = Math.sqrt(-2 * Math.log(u));
      spare = r * Math.sin(2 * Math.PI * v);
      return mean + sd * r * Math.cos(2 * Math.PI * v);
    },
    chance: (p) => next() < p,
  };
}

/** The seed for a real run: one stream per identity + session. */
export function sessionSeed(identity: string, session: string): string {
  return `${identity}␟${session}`;
}

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

/**
 * Draw from a log-normal truncated to [minMs, maxMs]. Out-of-range draws are redrawn
 * rather than clamped: clamping piles samples onto the bound, and repeated identical
 * durations are themselves a bot tell.
 */
export function sampleLogNormal(rng: HumanRng, spec: LogNormalSpec): number {
  for (let i = 0; i < 16; i++) {
    const x = spec.medianMs * Math.exp(rng.normal(0, spec.sigma));
    if (x >= spec.minMs && x <= spec.maxMs) return x;
  }
  return clamp(spec.medianMs, spec.minMs, spec.maxMs);
}

/** Think time before an action. */
export function thinkTimeMs(rng: HumanRng, spec: LogNormalSpec = HUMAN_PRIORS.thinkTime): number {
  return sampleLogNormal(rng, spec);
}

/** Read dwell before acting on a page showing `visibleWords` words. */
export function dwellMs(
  rng: HumanRng,
  visibleWords: number,
  opts: { maxMs: number; base?: LogNormalSpec; readScale?: number },
): number {
  const base = sampleLogNormal(rng, opts.base ?? HUMAN_PRIORS.dwellBase);
  const fraction = clamp(
    HUMAN_PRIORS.readFraction.median * Math.exp(rng.normal(0, HUMAN_PRIORS.readFraction.sigma)),
    0.02,
    0.8,
  );
  const read = Math.max(0, visibleWords) * (60_000 / HUMAN_PRIORS.readingWpm) * fraction * (opts.readScale ?? 1);
  return Math.min(opts.maxMs, base + read);
}

// ---------------------------------------------------------------------------
// Pointing.
// ---------------------------------------------------------------------------

/** A click point inside `box`: normal scatter around the centre (sd = size/6), clamped. */
export function pickTargetPoint(rng: HumanRng, box: Box): Point {
  const axis = (start: number, size: number): number => {
    if (size <= 0) return start;
    const centre = start + size / 2;
    const margin = Math.min(size * 0.1, 3);
    const lo = start + Math.max(margin, Math.min(0.5, size / 4));
    const hi = start + size - Math.max(margin, Math.min(0.5, size / 4));
    return clamp(rng.normal(centre, size / 6), lo, hi);
  };
  return { x: axis(box.x, box.width), y: axis(box.y, box.height) };
}

/** Fitts' law movement time (ms) with log-normal noise. */
export function fittsDurationMs(
  rng: HumanRng,
  distance: number,
  width: number,
  fitts: { aMs: number; bMsPerBit: number; sigma: number } = HUMAN_PRIORS.fitts,
): number {
  const { aMs, bMsPerBit, sigma } = fitts;
  const id = Math.log2(distance / Math.max(4, width) + 1);
  return (aMs + bMsPerBit * id) * Math.exp(rng.normal(0, sigma));
}

/** Minimum-jerk position profile s(tau) in [0, 1]. */
function minJerk(tau: number): number {
  return tau * tau * tau * (10 - 15 * tau + 6 * tau * tau);
}

function bezier(p0: Point, p1: Point, p2: Point, p3: Point, s: number): Point {
  const u = 1 - s;
  const a = u * u * u;
  const b = 3 * u * u * s;
  const c = 3 * u * s * s;
  const d = s * s * s;
  return { x: a * p0.x + b * p1.x + c * p2.x + d * p3.x, y: a * p0.y + b * p1.y + c * p2.y + d * p3.y };
}

/** One submovement from `a` to `b` over `durationMs`, sampled at ~60 Hz, starting at t0. */
function submovement(
  rng: HumanRng,
  a: Point,
  b: Point,
  durationMs: number,
  t0: number,
  curvature: number,
): PathPoint[] {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const d = Math.hypot(dx, dy);
  // Unit normal for the bow; two control points with independent offsets give C or S curves.
  const nx = d === 0 ? 0 : -dy / d;
  const ny = d === 0 ? 0 : dx / d;
  const o1 = rng.normal(0, curvature) * d;
  const o2 = rng.normal(0, curvature) * d;
  const c1 = { x: a.x + dx / 3 + nx * o1, y: a.y + dy / 3 + ny * o1 };
  const c2 = { x: a.x + (2 * dx) / 3 + nx * o2, y: a.y + (2 * dy) / 3 + ny * o2 };
  const out: PathPoint[] = [];
  let t = 0;
  for (;;) {
    t += 16.7 + rng.uniform(-2.5, 2.5);
    if (t >= durationMs) break;
    const p = bezier(a, c1, c2, b, minJerk(t / durationMs));
    // Physiological tremor: sub-pixel to ~1 px noise.
    out.push({ x: p.x + rng.normal(0, 0.4), y: p.y + rng.normal(0, 0.4), t: t0 + t });
  }
  out.push({ x: b.x, y: b.y, t: t0 + durationMs });
  return out;
}

/**
 * Plan a mouse path from `from` to `to`. The last point is exactly `to`. With
 * probability `overshootRate` the primary submovement lands past the target and a short
 * corrective submovement brings it back.
 */
export function planMousePath(
  rng: HumanRng,
  from: Point,
  to: Point,
  opts: {
    targetWidth: number;
    overshootRate?: number;
    fitts?: { aMs: number; bMsPerBit: number; sigma: number };
    curvature?: number;
  },
): PathPoint[] {
  const d = Math.hypot(to.x - from.x, to.y - from.y);
  if (d < 1) return [{ x: to.x, y: to.y, t: 0 }];
  const total = Math.max(60, fittsDurationMs(rng, d, opts.targetWidth, opts.fitts));
  const overshoot = d > 30 && rng.chance(opts.overshootRate ?? HUMAN_PRIORS.overshootRate);
  const curvature = opts.curvature ?? 0.07;
  if (!overshoot) return submovement(rng, from, to, total, 0, curvature);
  const ux = (to.x - from.x) / d;
  const uy = (to.y - from.y) / d;
  const past = Math.max(3, d * rng.uniform(0.03, 0.08));
  const side = rng.normal(0, past * 0.4);
  const aim = { x: to.x + ux * past - uy * side, y: to.y + uy * past + ux * side };
  const primaryMs = total * rng.uniform(0.75, 0.85);
  const primary = submovement(rng, from, aim, primaryMs, 0, curvature);
  const t0 = primary[primary.length - 1]!.t + rng.uniform(30, 90);
  const correction = submovement(rng, aim, to, Math.max(90, total - primaryMs + rng.uniform(40, 120)), t0, 0.02);
  return [...primary, ...correction];
}

// ---------------------------------------------------------------------------
// Typing.
// ---------------------------------------------------------------------------

/** QWERTY finger map: hand L/R + finger 1 (index) .. 4 (pinky). */
const FINGER: Record<string, string> = {};
const ROWS: Array<[string, string]> = [
  ["`1qaz~!QAZ", "L4"],
  ["2wsx@WSX", "L3"],
  ["3edc#EDC", "L2"],
  ["4rfv5tgb$RFV%TGB", "L1"],
  ["6yhn7ujm^YHN&UJM", "R1"],
  ["8ik,*IK<", "R2"],
  ["9ol.(OL>", "R3"],
  ["0p;/-['=]\\)P:?_{\"+}|", "R4"],
];
for (const [keys, finger] of ROWS) for (const k of keys) FINGER[k] = finger;

const NEIGHBOURS: Record<string, string> = {
  q: "wa", w: "qes", e: "wrd", r: "etf", t: "ryg", y: "tuh", u: "yij", i: "uok", o: "ipl", p: "ol",
  a: "qsz", s: "awdx", d: "sefc", f: "drgv", g: "fthb", h: "gyjn", j: "hukm", k: "jil", l: "ko",
  z: "asx", x: "zsc", c: "xdv", v: "cfb", b: "vgn", n: "bhm", m: "nj",
};

function digraphFactor(prev: string | undefined, ch: string): number {
  let f = 1;
  if (ch !== ch.toLowerCase() && ch.toLowerCase() !== ch.toUpperCase()) f *= 1.25; // shift
  if (prev === " ") f *= 1.12; // word initiation
  if (ch === " ") f *= 0.9;
  const a = prev ? FINGER[prev] : undefined;
  const b = FINGER[ch];
  if (!b) return f * (ch === " " ? 1 : 1.4); // unknown / non-ASCII
  if (!a) return f;
  if (prev === ch) return f * 0.95; // repeated key
  if (a[0] !== b[0]) return f * 0.8; // alternate hands
  if (a === b) return f * 1.3; // same finger, different key
  return f; // same hand, different finger
}

/**
 * Plan the keystrokes for `text`. The plan, replayed (`applyKeystrokes`), always yields
 * exactly `text`. Letters are mistyped with probability `typoRate` (a QWERTY neighbour),
 * then noticed, erased with Backspace and retyped.
 */
export function planTyping(
  rng: HumanRng,
  text: string,
  opts: { typoRate: number; interKey?: LogNormalSpec; keyHold?: LogNormalSpec; typoNotice?: LogNormalSpec },
): KeyStroke[] {
  const out: KeyStroke[] = [];
  const interKey = opts.interKey ?? HUMAN_PRIORS.interKey;
  const hold = (): number => sampleLogNormal(rng, opts.keyHold ?? HUMAN_PRIORS.keyHold);
  let prev: string | undefined;
  for (const ch of text) {
    const delay = sampleLogNormal(rng, interKey) * digraphFactor(prev, ch);
    const lower = ch.toLowerCase();
    const near = NEIGHBOURS[lower];
    if (near && opts.typoRate > 0 && rng.chance(opts.typoRate)) {
      let wrong = near[Math.floor(rng.next() * near.length)]!;
      if (ch !== lower) wrong = wrong.toUpperCase();
      out.push({ kind: "char", char: wrong, delayMs: delay, holdMs: hold() });
      out.push({ kind: "backspace", delayMs: sampleLogNormal(rng, opts.typoNotice ?? HUMAN_PRIORS.typoNotice), holdMs: hold() });
      out.push({
        kind: "char",
        char: ch,
        delayMs: sampleLogNormal(rng, interKey) * 1.15,
        holdMs: hold(),
      });
    } else {
      out.push({ kind: "char", char: ch, delayMs: delay, holdMs: hold() });
    }
    prev = ch;
  }
  return out;
}

/** Replay a keystroke plan into the text it leaves in an empty field. */
export function applyKeystrokes(strokes: KeyStroke[]): string {
  const buf: string[] = [];
  for (const k of strokes) {
    if (k.kind === "char") buf.push(k.char);
    else buf.pop();
  }
  return buf.join("");
}
