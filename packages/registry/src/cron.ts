/**
 * Compute cron occurrences in an explicit timezone. Keep this helper separate
 * from schedule storage so callers can test date boundaries without a database.
 */

import { createRequire } from "node:module";
import type * as CronParser from "cron-parser";

// cron-parser (and luxon under it) is required on first use: most processes that import
// the registry never evaluate a schedule. The literal require() keeps a bundled
// (CommonJS) build bundling it; the ESM sources resolve it from this file.
let cronParser: typeof CronParser | undefined;
function parser(): typeof CronParser.CronExpressionParser {
  cronParser ??= (typeof require === "function" ? require("cron-parser") : createRequire(import.meta.url)("cron-parser")) as typeof CronParser;
  return cronParser.CronExpressionParser;
}

function requireExpression(cron: string): void {
  if (typeof cron !== "string" || cron.trim().length === 0) {
    throw new Error("invalid cron expression: expected a nonempty expression");
  }
}

/**
 * Return the next occurrence strictly after `after` in an IANA timezone.
 * Reject invalid expressions, timezones, and boundary dates.
 */
export function nextRun(cron: string, timezone: string, after: Date): Date {
  requireExpression(cron);
  if (typeof timezone !== "string" || timezone.trim().length === 0) {
    throw new Error("invalid timezone: expected a nonempty IANA timezone");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  } catch {
    throw new Error(`invalid timezone '${timezone}'`);
  }
  if (!(after instanceof Date) || !Number.isFinite(after.getTime())) {
    throw new Error("after must be a valid date");
  }
  try {
    const next = parser().parse(cron, {
      currentDate: after,
      tz: timezone,
      hashSeed: cron,
    }).next().toDate();
    if (!Number.isFinite(next.getTime()) || next.getTime() <= after.getTime()) {
      throw new Error("no occurrence strictly after the supplied date");
    }
    return next;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`invalid cron expression '${cron}': ${message}`);
  }
}

/** Check whether a nonempty cron expression parses. */
export function isValidCron(cron: string): boolean {
  try {
    requireExpression(cron);
    parser().parse(cron, { hashSeed: cron });
    return true;
  } catch {
    return false;
  }
}
