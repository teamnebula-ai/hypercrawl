/**
 * @hypercrawl/browser — per-account daily action caps and quiet hours (P7.4).
 *
 * Both are evaluated in the OWNER's timezone: the daily count resets at local
 * midnight, and quiet hours are local wall-clock hours. They are on by default
 * (HYPERCRAWL_ACTION_DAILY_CAP=200, HYPERCRAWL_QUIET_HOURS=23:00-07:00). A refused
 * action comes back as a typed `PacingRefusal` carrying the next allowed time.
 *
 * Clicks, typed entries, key presses, selects and uploads count toward the cap;
 * scrolling, navigation, in-page scripts and downloads do not. Inside quiet hours
 * every one of them is refused on a paced driver (reading the current page, listing
 * and switching tabs, and screenshots are not gated). The default ledger is in-process memory:
 * counts do not survive a restart or span replicas unless a persistent
 * `ActionLedger` is injected.
 */

import { loadEnvConfig } from "@hypercrawl/shared";

export interface QuietHours {
  /** Minutes after local midnight. start > end means the window crosses midnight. */
  startMin: number;
  endMin: number;
}

export interface PacingLimits {
  /** Max counted actions per account per local day; 0 = no cap. */
  dailyCap: number;
  /** null = no quiet hours. */
  quietHours: QuietHours | null;
  /** IANA timezone of the account owner. */
  timeZone: string;
}

export type PacedActionKind =
  | "click"
  | "type"
  | "scroll"
  | "key"
  | "select"
  | "upload"
  | "navigate"
  | "evaluate"
  | "download";

export interface PacingRefusal {
  code: "pacing_refused";
  reason: "daily_cap" | "quiet_hours";
  account: string;
  /** ISO-8601 UTC instant when the next action would be allowed. */
  nextAllowedAt: string;
  message: string;
}

export interface ActionLedger {
  count(account: string, day: string): number;
  add(account: string, day: string): void;
}

export type WindowDecision = { ok: true } | { ok: false; refusal: PacingRefusal };

/** Thrown by a paced driver when an action is refused; carries the typed refusal. */
export class PacingRefusedError extends Error {
  readonly code = "pacing_refused";
  constructor(public readonly refusal: PacingRefusal) {
    super(refusal.message);
    this.name = "PacingRefusedError";
  }
}

/** Kinds that use a daily-cap slot. Every kind is refused in quiet hours. */
export const COUNTED_ACTIONS: ReadonlySet<PacedActionKind> = new Set(["click", "type", "key", "select", "upload"]);
const COUNTED = COUNTED_ACTIONS;

export function parseQuietHours(raw: string): QuietHours | null {
  const s = raw.trim().toLowerCase();
  if (s === "" || s === "off" || s === "0" || s === "none" || s === "false") return null;
  const m = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(s);
  if (!m) throw new Error(`quiet hours: expected HH:MM-HH:MM or off, got "${raw}"`);
  const [h1, m1, h2, m2] = [m[1], m[2], m[3], m[4]].map(Number) as [number, number, number, number];
  if (h1 > 23 || h2 > 23 || m1 > 59 || m2 > 59) throw new Error(`quiet hours: out of range "${raw}"`);
  return { startMin: h1 * 60 + m1, endMin: h2 * 60 + m2 };
}

interface LocalParts {
  y: number;
  m: number;
  d: number;
  minutes: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formatters.set(tz, f);
  }
  return f;
}

function localParts(date: Date, tz: string): LocalParts & { s: number } {
  const parts: Record<string, number> = {};
  for (const p of formatter(tz).formatToParts(date)) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  return {
    y: parts.year!,
    m: parts.month!,
    d: parts.day!,
    minutes: (parts.hour! % 24) * 60 + parts.minute!,
    s: parts.second!,
  };
}

/** The UTC instant of local wall time y-m-d + `minutes` in `tz`. */
export function zonedTimeToUtc(y: number, m: number, d: number, minutes: number, tz: string): Date {
  const wall = Date.UTC(y, m - 1, d, 0, minutes);
  let guess = wall;
  for (let i = 0; i < 3; i++) {
    const p = localParts(new Date(guess), tz);
    const asUtc = Date.UTC(p.y, p.m - 1, p.d, 0, p.minutes, p.s);
    const next = guess + (wall - asUtc);
    if (next === guess) break;
    guess = next;
  }
  return new Date(guess);
}

function addDays(p: LocalParts, n: number): LocalParts {
  const dt = new Date(Date.UTC(p.y, p.m - 1, p.d + n));
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate(), minutes: 0 };
}

const dayKey = (p: LocalParts): string =>
  `${p.y}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;

function inQuiet(minutes: number, q: QuietHours): boolean {
  if (q.startMin === q.endMin) return false;
  if (q.startMin < q.endMin) return minutes >= q.startMin && minutes < q.endMin;
  return minutes >= q.startMin || minutes < q.endMin;
}

export function createMemoryLedger(): ActionLedger {
  const counts = new Map<string, number>();
  const key = (a: string, d: string): string => `${a}\u0000${d}`;
  return {
    count: (a, d) => counts.get(key(a, d)) ?? 0,
    add: (a, d) => {
      counts.set(key(a, d), (counts.get(key(a, d)) ?? 0) + 1);
    },
  };
}

/** Process-wide default ledger, shared by every paced driver in this process. */
export const defaultActionLedger: ActionLedger = createMemoryLedger();

/**
 * May `account` perform a `kind` action at `now`? Allowed counted actions are
 * recorded in the ledger; refused ones are not.
 */
export function checkActionWindow(args: {
  account: string;
  kind: PacedActionKind;
  now: Date;
  limits: PacingLimits;
  ledger: ActionLedger;
}): WindowDecision {
  const { account, kind, now, limits, ledger } = args;
  const tz = limits.timeZone;
  const local = localParts(now, tz);
  const q = limits.quietHours;
  if (q && inQuiet(local.minutes, q)) {
    const day = q.startMin > q.endMin && local.minutes >= q.startMin ? addDays(local, 1) : local;
    const next = zonedTimeToUtc(day.y, day.m, day.d, q.endMin, tz).toISOString();
    return {
      ok: false,
      refusal: {
        code: "pacing_refused",
        reason: "quiet_hours",
        account,
        nextAllowedAt: next,
        message: `quiet hours for account "${account}" (${tz}); next allowed at ${next}`,
      },
    };
  }
  const today = dayKey(local);
  if (COUNTED.has(kind) && limits.dailyCap > 0) {
    if (ledger.count(account, today) >= limits.dailyCap) {
      const tomorrow = addDays(local, 1);
      const startMin = q && inQuiet(0, q) ? q.endMin : 0;
      const next = zonedTimeToUtc(tomorrow.y, tomorrow.m, tomorrow.d, startMin, tz).toISOString();
      return {
        ok: false,
        refusal: {
          code: "pacing_refused",
          reason: "daily_cap",
          account,
          nextAllowedAt: next,
          message: `daily action cap of ${limits.dailyCap} reached for account "${account}" (${tz}); next allowed at ${next}`,
        },
      };
    }
    ledger.add(account, today);
  }
  return { ok: true };
}

function validTimeZone(tz: string | undefined): string | undefined {
  if (!tz) return undefined;
  try {
    formatter(tz);
    return tz;
  } catch {
    return undefined;
  }
}

/** Limits from HYPERCRAWL_ACTION_DAILY_CAP / HYPERCRAWL_QUIET_HOURS / HYPERCRAWL_OWNER_TIMEZONE. */
export function limitsFromEnv(env: Record<string, string | undefined> = process.env): PacingLimits {
  const { values } = loadEnvConfig(env);
  let quietHours: QuietHours | null;
  try {
    quietHours = parseQuietHours(values.HYPERCRAWL_QUIET_HOURS);
  } catch {
    // A malformed value must not silently disable the protection: keep the default.
    quietHours = parseQuietHours("23:00-07:00");
  }
  return {
    dailyCap: values.HYPERCRAWL_ACTION_DAILY_CAP,
    quietHours,
    timeZone:
      validTimeZone(values.HYPERCRAWL_OWNER_TIMEZONE) ??
      Intl.DateTimeFormat().resolvedOptions().timeZone ??
      "UTC",
  };
}
