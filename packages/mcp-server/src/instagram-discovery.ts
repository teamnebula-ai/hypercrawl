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
