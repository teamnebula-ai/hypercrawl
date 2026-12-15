import { z } from "zod";
import { looksBlocked } from "@hypercrawl/core";
import { TemplateSchema, type Template } from "@hypercrawl/shared";
import { fetchPublicText } from "./public-fetch.js";
import { classifyCrawlBody } from "./site-tools.js";
import { ledgerSpend, type SpendSink } from "./spend-ledger.js";

export const publicGenerateInput = z.object({ url: z.string().url().max(2048) }).strict();

export interface PublicGenerateDeps {
  tenantId: string;
  generate?: (input: { url: string; html: string; onUsdCost?: (usd: number) => void }) => Promise<Template>;
  /** Daily spend ledger for the generator's model cost. */
  recordSpend?: SpendSink;
  registry: { upsert(tenantId: string, template: Template): Promise<void> };
}

export interface GenerateDeps extends PublicGenerateDeps {
  /** Session-aware page fetch (browser, saved logins). Never used when `public` is set. */
  fetchHtml: (url: string) => Promise<string>;
}

/**
 * The one generate path (hypercrawl_generate, hypercrawl_generate_public and the
 * data verb's action=generate). `public: true` swaps the session-aware fetch for a
 * bounded anonymous GET with page checks, and accepts only extract tools for the
 * requested site and path; everything else (model call, spend ledger, registry
 * write) is shared.
 */
export async function runTemplateGeneration(
  input: { url: string; public?: boolean },
  deps: PublicGenerateDeps & { fetchHtml?: (url: string) => Promise<string> },
): Promise<Template> {
  const isPublic = input.public === true;
  const url = isPublic ? publicGenerateInput.parse({ url: input.url }).url : input.url;
  // Capture the authenticated tenant before the network/model awaits. Neither the
  // request nor a model-generated template can choose the storage tenant.
  const tenantId = deps.tenantId;
  if (isPublic && !tenantId.trim()) throw new Error("Public generation requires an authenticated tenant");
  if (!deps.generate) throw new Error(isPublic ? "Public tool generation is not configured" : "Tool generation is not configured");
  let html: string;
  if (isPublic) {
    html = await fetchPublicText(url);
    const invalid = classifyCrawlBody(html);
    if (invalid) throw new Error(`Public generation ${invalid.code}: ${invalid.error}`);
    if (looksBlocked(html)) throw new Error("Public generation BLOCKED: upstream did not return readable page content");
  } else {
    if (!deps.fetchHtml) throw new Error("Tool generation needs a page fetcher");
    html = await deps.fetchHtml(url);
  }

  const generated = await deps.generate({
    url, html, onUsdCost: (usd) => ledgerSpend(deps.recordSpend, "toolgen", tenantId, usd),
  });
  const template = isPublic ? TemplateSchema.parse(generated) : generated;
  if (isPublic) {
    const target = new URL(url);
    const domain = target.hostname;
    const pattern = `${domain}${target.pathname}`;
    if (template.domain !== domain || template.url_pattern !== pattern || template.tools.some((tool) =>
      tool._ghost_meta.domain !== domain || tool._ghost_meta.url_pattern !== pattern || tool._ghost_meta.type !== "extract",
    )) throw new Error("Public generation requires extract-only tools for the requested site and path");
    if (!template.tools.length) throw new Error("Public generation returned no extract tools");
  }

  await deps.registry.upsert(tenantId, template);
  return template;
}

/** Public generation never enters the authenticated browser or provider recovery ladder. */
export async function generatePublicTemplate(input: unknown, deps: PublicGenerateDeps): Promise<Template> {
  const { url } = publicGenerateInput.parse(input);
  return runTemplateGeneration({ url, public: true }, deps);
}
