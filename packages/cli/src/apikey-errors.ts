/**
 * Diagnoses for `hypercrawl apikey create`.
 *
 * `api_keys.tenant_id` and `api_keys.user_id` are both foreign keys, so minting
 * a key for an id that does not exist yet fails deep in the driver with
 * "insert or update on table \"api_keys\" violates foreign key constraint ...".
 * The CLI used to render that as "command failed", which reads like a
 * connection problem and sends you looking at the DSN. Map it to the actual
 * missing row instead.
 */

import { CliError } from "./errors.js";

/** Postgres class 23 integrity violation: foreign_key_violation. */
const FK_VIOLATION = "23503";

interface PgErrorish {
  code?: unknown;
  constraint?: unknown;
  cause?: unknown;
}

/**
 * Walk an error chain for a Postgres foreign-key violation, returning the
 * constraint name. Drizzle wraps the driver error in `.cause`, so the code we
 * need is never on the error that was thrown.
 */
function foreignKeyConstraint(error: unknown, depth = 0): string | undefined {
  if (depth > 5 || typeof error !== "object" || error === null) return undefined;
  const e = error as PgErrorish;
  if (e.code === FK_VIOLATION) {
    return typeof e.constraint === "string" ? e.constraint : "";
  }
  return foreignKeyConstraint(e.cause, depth + 1);
}

export interface ApiKeyTarget {
  tenantId: string;
  userId: string;
}

/**
 * Translate a failed `apikey create` into an operator-facing error when we can
 * name the cause, otherwise hand the original back so it stays redacted.
 *
 * Only caller-supplied ids are interpolated — never the driver payload, which
 * echoes the full statement.
 */
export function describeApiKeyCreateFailure(error: unknown, target: ApiKeyTarget): unknown {
  const constraint = foreignKeyConstraint(error);
  if (constraint === undefined) return error;

  if (constraint.includes("user_id")) {
    return new CliError(
      `no user '${target.userId}' exists, so the api_keys.user_id foreign key rejected the insert.\n` +
        `  Pass an existing --user, or create the user row first. Existing ids:\n` +
        `    hypercrawl apikey list --tenant ${target.tenantId}   (shows ids already in use)`,
    );
  }

  if (constraint.includes("tenant_id")) {
    return new CliError(
      `no tenant '${target.tenantId}' exists, so the api_keys.tenant_id foreign key rejected the insert.\n` +
        `  Create the tenant before minting a key for it.`,
    );
  }

  return new CliError(
    `the api_keys insert violated a foreign key${constraint ? ` (${constraint})` : ""}. ` +
      `Both --tenant and --user must already exist.`,
  );
}
