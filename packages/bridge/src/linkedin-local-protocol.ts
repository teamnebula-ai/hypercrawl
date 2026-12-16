/** Settings, errors and search shapes of the local LinkedIn engine, kept apart from it so the hosted server never loads the stdio client. */
import { z } from "zod";

/** Pinned: a newer release can open the shared profile with a newer browser and lock older ones out. */
export const LINKEDIN_MCP_PACKAGE = "mcp-server-linkedin@4.23.3";

/** What to tell the person when no route has a LinkedIn login. */
export const LINKEDIN_LOGIN_SETUP = "LinkedIn needs your login. In Chrome, open linkedin.com and sign in, then open the HyperCrawl Collector extension there and press " +
  "Save LinkedIn login. Then run this again; HyperCrawl picks the login up by itself.";

export const LinkedInLocalConfigSchema = z.object({
  /** Absolute path to uvx; launchd starts the broker without a login shell's PATH. */
  command: z.string().regex(/^\/[^\0]{1,1023}$/),
  dailyLimit: z.number().int().min(1).max(200).default(80),
}).strict();
export type LinkedInLocalConfig = z.infer<typeof LinkedInLocalConfigSchema>;

/** The only texts this engine reports. Upstream error text can name local paths, so it is dropped. */
export const LINKEDIN_LOCAL_ERRORS = ["linkedin_local_unavailable", "linkedin_local_busy", "linkedin_local_failed", "linkedin_local_sign_in_required",
  "linkedin_local_rate_limited", "linkedin_local_daily_limit", "linkedin_not_found"] as const;

export const LinkedInSearchInputSchema = z.object({
  kind: z.enum(["people", "companies"]),
  keywords: z.string().trim().min(1).max(200),
}).strict();
export type LinkedInSearchKind = z.infer<typeof LinkedInSearchInputSchema>["kind"];
export const LinkedInSearchResultSchema = z.object({
  url: z.string().max(4096),
  results: z.array(z.object({ title: z.string().max(512), url: z.string().max(512), snippet: z.string().max(512).optional() })).max(100),
});
export type LinkedInSearchResult = z.infer<typeof LinkedInSearchResultSchema>;
