/**
 * Cron next-run computation — a thin, pure wrapper over cron-parser that pins
 * the timezone so DST is handled correctly (a schedule's wall-clock time holds
 * across a spring-forward boundary while its UTC offset shifts). Kept separate
 * from the store so the timezone math is unit-tested without a database.
 */

import { CronExpressionParser } from "cron-parser";

/**
 * The next occurrence of `cron` strictly after `after`, evaluated in `timezone`
 * (an IANA name, e.g. "America/New_York"). Throws if the expression is invalid.
 */
export function nextRun(cron: string, timezone: string, after: Date): Date {
  let expr;
  try {
    expr = CronExpressionParser.parse(cron, { currentDate: after, tz: timezone });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`invalid cron expression '${cron}': ${message}`);
  }
  return expr.next().toDate();
}

/** Whether `cron` parses as a valid expression. */
export function isValidCron(cron: string): boolean {
  try {
    CronExpressionParser.parse(cron);
    return true;
  } catch {
    return false;
  }
}
