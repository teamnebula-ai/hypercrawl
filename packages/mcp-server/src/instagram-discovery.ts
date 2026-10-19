import { classifyInstagram } from "@hypercrawl/platforms";

export const INSTAGRAM_PROFILE_URL_ERROR = "referenceUrl must be an Instagram profile URL";

/** Keep the Instagram-scoped operation from dispatching another platform. */
export function isInstagramProfileUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return false;
    const route = classifyInstagram(value);
    return route?.kind === "profile" && route.username.length <= 30;
  } catch {
    return false;
  }
}

/**
 * A profile read that failed. The REST façade answers 502 with `code` (see
 * docs/error-codes.md) instead of a 500, so a caller can tell "Instagram would
 * not let us read it" from "HyperCrawl broke". `message` is safe to return.
 */
export class InstagramReadError extends Error {
  constructor(readonly code: string, readonly retryable: boolean, message: string) {
    super(message);
    this.name = "InstagramReadError";
  }
}
