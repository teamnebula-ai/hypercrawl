/**
 * Top-level CLI failure rendering.
 *
 * The redaction here is deliberate (CodeQL baseline, #122): an arbitrary throw
 * must never print its payload, because errors on this path routinely carry a
 * DSN, a bearer token or a proxy URL with credentials in the message.
 *
 * Applied to EVERY error it also swallowed the ones we author. `hypercrawl
 * --help` rendered as "hypercrawl: TypeError: command failed" -- the binary
 * looked crashed rather than mis-invoked, and there was no way to learn
 * otherwise. So the rule is by provenance, not by content: an {@link
 * OperatorError} is a message this codebase wrote for a person to read and is
 * rendered verbatim; anything else is still redacted.
 */

/**
 * An error whose message we authored for an operator to read.
 *
 * Constructing one is the assertion that its message contains no payload —
 * usage text, a named-but-unvalued flag, a "run --help" pointer. Never build one
 * from a caught error's message, an HTTP body, or an environment value.
 */
export class OperatorError extends Error {
  constructor(message: string) {
    super(message);
    // Fixed, not `this.constructor.name`: the name is never rendered (see
    // formatCliFailure) but a subclass should not be able to influence it.
    this.name = "OperatorError";
  }
}

/** Is the debug escape hatch explicitly on? Absent/empty/0/false all mean off. */
function debugEnabled(env: Record<string, string | undefined>): boolean {
  const v = env.HYPERCRAWL_DEBUG_ERRORS?.trim().toLowerCase();
  return Boolean(v) && v !== "0" && v !== "false";
}

/**
 * Format an operator-safe top-level CLI failure.
 *
 * - An {@link OperatorError} renders verbatim (its own `name` is ignored, so a
 *   forged name cannot smuggle text into the output).
 * - With `HYPERCRAWL_DEBUG_ERRORS` set, the underlying error is printed in full.
 *   Documented, opt-in, and the only way to see a real stack from this path.
 * - Everything else collapses to a fixed string carrying no payload.
 */
export function formatCliFailure(
  error: unknown,
  env: Record<string, string | undefined> = process.env,
): string {
  if (error instanceof OperatorError) return `hypercrawl: ${error.message}`;
  if (debugEnabled(env)) {
    const detail = error instanceof Error ? (error.stack ?? `${error.name}: ${error.message}`) : String(error);
    return `hypercrawl: ${detail}`;
  }
  if (error instanceof TypeError) return "hypercrawl: TypeError: command failed";
  if (error instanceof RangeError) return "hypercrawl: RangeError: command failed";
  if (error instanceof SyntaxError) return "hypercrawl: SyntaxError: command failed";
  return "hypercrawl: Error: command failed";
}
