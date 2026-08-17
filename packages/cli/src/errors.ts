/** Format an operator-safe top-level CLI failure without exposing error payloads. */
export function formatCliFailure(error: unknown): string {
  if (error instanceof TypeError) return "hypercrawl: TypeError: command failed";
  if (error instanceof RangeError) return "hypercrawl: RangeError: command failed";
  if (error instanceof SyntaxError) return "hypercrawl: SyntaxError: command failed";
  return "hypercrawl: Error: command failed";
}
