import type { NavigationResponseInfo } from "@hypercrawl/core";

/** Plain text and JSON cannot execute an HTML JavaScript challenge. */
export function isSuccessfulPlainDocument(response: NavigationResponseInfo | undefined): boolean {
  if (!response || !(response.status >= 200 && response.status < 300)) return false;
  const mediaType = (response.contentType ?? "").split(";", 1)[0]!.trim().toLowerCase();
  return mediaType === "text/plain" ||
    mediaType === "application/json" ||
    /^application\/[\w.+-]+\+json$/.test(mediaType);
}
