/**
 * Top-level CLI failure rendering.
 *
 * The redaction here is deliberate (CodeQL baseline, #122): an arbitrary thrown
 * value can carry a DSN, a bearer token, or a driver payload, so we never render
 * one. But redacting EVERYTHING also swallowed the messages this codebase wrote
 * on purpose — usage text and validation errors reached the operator as a bare
 * "command failed", which is how a foreign-key violation on `apikey create`
 * spent a week being misread as a TLS problem.
 *
 * So the split is by provenance, not by content: a `CliError` is a string this
 * repo authored and is rendered verbatim; anything else stays redacted and is
 * only printed in full when the operator opts in on their own machine.
 */

/** Env var an operator sets to print the underlying error instead of the redacted line. */
export const DEBUG_ERRORS_ENV = "HYPERCRAWL_DEBUG_ERRORS";

/**
 * An operator-facing failure whose message this codebase authored: usage text,
 * argument validation, or a diagnosis we mapped from a driver error. Only throw
 * this with a message you have read — never interpolate a raw error, a
 * connection string, or a credential into it.
 */
export class CliError extends Error {
  /** Nominal marker so detection survives a duplicated copy of this module. */
  readonly isCliError = true as const;

  constructor(message: string) {
    super(message);
    this.name = "CliError";
  }
}

/**
 * The name #231 introduced for the same idea. Kept as an alias so its callers (args.ts)
 * share one mechanism with main's CliError instead of a second, differently-rendered class.
 */
export const OperatorError = CliError;
export type OperatorError = CliError;

function isCliError(error: unknown): error is CliError {
  return (
    error instanceof CliError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { isCliError?: unknown }).isCliError === true &&
      typeof (error as { message?: unknown }).message === "string")
  );
}

/**
 * Error CLASS, derived from instanceof only. Never from `error.name`, which is
 * writable and so attacker-controllable.
 */
function errorKind(error: unknown): string {
  if (error instanceof TypeError) return "TypeError";
  if (error instanceof RangeError) return "RangeError";
  if (error instanceof SyntaxError) return "SyntaxError";
  return "Error";
}

/** Format an operator-safe top-level CLI failure without exposing error payloads. */
export function formatCliFailure(
  error: unknown,
  env: Record<string, string | undefined> = process.env,
): string {
  // Messages we wrote ourselves are the whole point of the CLI's error output.
  if (isCliError(error)) return `hypercrawl: ${error.message}`;

  const kind = errorKind(error);

  // Opt-in escape hatch: the operator asked for the payload on their own box.
  if (env[DEBUG_ERRORS_ENV] === "1") {
    const detail =
      error instanceof Error ? (error.stack ?? error.message) : safeStringify(error);
    return `hypercrawl: ${kind}: command failed\n${detail}`;
  }

  return `hypercrawl: ${kind}: command failed (set ${DEBUG_ERRORS_ENV}=1 to print the underlying error)`;
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
