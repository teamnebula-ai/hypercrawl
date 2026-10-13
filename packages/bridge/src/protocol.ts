import { z } from "zod";

// Node clamps invalid or overflowing deadlines to 1ms.
export function isBridgeTimeout(timeoutMs: number): boolean {
  return Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2_147_483_647;
}

export const CookieSchema = z.object({
  name: z.string(),
  value: z.string(),
  domain: z.string(),
  path: z.string(),
  expires: z.number().optional(),
  httpOnly: z.boolean().optional(),
  secure: z.boolean().optional(),
  sameSite: z.enum(["Lax", "Strict", "None", "unspecified"]).optional(),
});
export type Cookie = z.infer<typeof CookieSchema>;

/** Read-only navigation is deliberately narrower than the cookie domain allowlist. */
export function normalizeLinkedInReadUrl(value: string): string {
  const url = new URL(value);
  if (!/^https:\/\/(?:www\.)?linkedin\.com\//i.test(value)
    || url.protocol !== "https:" || !["www.linkedin.com", "linkedin.com"].includes(url.hostname)
    || url.port || url.username || url.password || url.search || url.hash
    || !/^\/(?:feed|in\/[\w-]+|company\/[\w-]+|school\/[\w-]+|mynetwork(?:\/grow)?)\/?$/.test(url.pathname)) {
    throw new Error("collector_url_not_allowed");
  }
  url.hostname = "www.linkedin.com";
  url.pathname = url.pathname.replace(/\/$/, "") + "/";
  return url.href;
}

export const PageReadResultSchema = z.object({
  url: z.string().max(4096),
  title: z.string().max(4096),
  html: z.string().max(1_048_576),
  text: z.string().max(1_048_576),
  authenticated: z.literal(true),
  source: z.literal("chrome-profile"),
});
export type PageReadResult = z.infer<typeof PageReadResultSchema>;

export const RequestSchema = z.discriminatedUnion("type", [
  z.object({ id: z.string().min(1), type: z.literal("ping") }),
  z.object({ id: z.string().min(1), type: z.literal("cookies.pull"), domain: z.string().min(1) }),
  z.object({ id: z.string().min(1), type: z.literal("page.read"), url: z.string().max(4096) }),
]);
export type Request = z.infer<typeof RequestSchema>;

export const ResponseSchema = z.discriminatedUnion("ok", [
  z.object({ id: z.string(), ok: z.literal(true), result: z.unknown() }),
  z.object({ id: z.string(), ok: z.literal(false), error: z.string() }),
]);
export type Response = z.infer<typeof ResponseSchema>;

// Distributive Omit so the union is preserved (not collapsed into an intersection).
type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;
export type RequestBody = DistributiveOmit<Request, "id">;

export type BridgeHandlers = {
  ping?: () => Promise<unknown> | unknown;
  cookiesPull?: (domain: string) => Promise<Cookie[]> | Cookie[];
  pageRead?: (url: string) => Promise<PageReadResult> | PageReadResult;
};
