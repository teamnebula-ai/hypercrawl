import { z } from "zod";
import { EgressDeniedError, resolveAllowedUrl, type EgressOptions } from "@hypercrawl/core";

/**
 * Check a caller-supplied URL against the shared egress policy (core/src/egress.ts).
 * Returns the refusal message, or null when the URL may be dialled. A hostname that
 * does not resolve is let through here: nothing can be dialled without an address,
 * and the browser route guard re-checks every request the page actually makes.
 */
export async function egressRefusal(url: string, options: EgressOptions = {}): Promise<string | null> {
  try {
    await resolveAllowedUrl(url, { unresolved: "allow", ...options });
    return null;
  } catch (error) {
    if (error instanceof EgressDeniedError) return error.message;
    throw error;
  }
}

/**
 * `z.string().url()` plus the egress policy: http(s) only, and never a loopback,
 * private, link-local/metadata or other special-use destination (unless
 * HYPERCRAWL_ALLOW_PRIVATE_NETWORK=1). The MCP SDK validates tool input with
 * safeParseAsync, so the DNS check runs before any handler code.
 */
export function egressUrl() {
  return z.string().url().superRefine(async (value, ctx) => {
    const refusal = await egressRefusal(value);
    if (refusal) ctx.addIssue({ code: "custom", message: refusal });
  });
}
