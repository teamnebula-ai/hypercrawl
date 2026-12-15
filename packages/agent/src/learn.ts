/**
 * @hypercrawl/agent — learn.ts (Phase 2 registry learning).
 *
 * Distill a SUCCESSFUL run transcript into a reusable artifact: derive the
 * concrete selector/action sequence the agent used and upsert a Template into the
 * existing Registry (packages/registry), keyed by host, so a repeat of the same
 * goal can be replayed deterministically without the LLM loop.
 *
 * Pure transform (deriveTemplate) + Registry write (learnFromRun). Tested with a
 * fixture transcript + temp dataDir.
 */

import type { Registry } from "@hypercrawl/registry";
import {
  TemplateSchema,
  type Template,
  type ToolDef,
  type SelectorsMeta,
  type SelectorSet,
} from "@hypercrawl/shared";
import type { AgentResult, ToolCall } from "@hypercrawl/browser";
import type { ToolType } from "@hypercrawl/browser";

/** Agent tool name -> the shared Template tool category (extract|click|fill|navigate). */
const TOOL_TYPE_MAP: Partial<Record<ToolType, SelectorsMeta["type"]>> = {
  navigate: "navigate",
  read_page: "extract",
  type: "fill",
  click: "click",
};

/** Hosts (and goals) reduce to a deterministic, filesystem/url-safe slug. */
function slugify(s: string): string {
  const lower = s.toLowerCase();
  let slug = "";
  let pendingSeparator = false;

  for (const char of lower) {
    const code = char.charCodeAt(0);
    const isLetter = code >= 97 && code <= 122;
    const isDigit = code >= 48 && code <= 57;
    if (isLetter || isDigit) {
      if (pendingSeparator && slug) slug += "-";
      slug += char;
      pendingSeparator = false;
    } else if (slug) {
      pendingSeparator = true;
    }
  }

  return slug;
}

/** Resolve the run's host from its final URL (falls back to the first navigate). */
function hostOf(result: AgentResult): string {
  const tryHost = (u: string | undefined): string | null => {
    if (!u) return null;
    try {
      return new URL(u).host;
    } catch {
      return null;
    }
  };
  const fromFinal = tryHost(result.finalUrl);
  if (fromFinal) return fromFinal;
  for (const step of result.transcript) {
    for (const call of step.turn.toolCalls) {
      if (call.name === "navigate") {
        const input = call.input as { url?: string };
        const h = tryHost(input?.url);
        if (h) return h;
      }
    }
  }
  return "unknown";
}

/**
 * Build the concrete selector set for a targeted call. Prefers an explicit CSS
 * selector, then ref, then a role/text combo — whatever the agent actually used.
 * Returns null for calls that carry no targeting (e.g. navigate/read_page).
 */
function selectorSetFor(name: ToolType, input: Record<string, unknown>): SelectorSet | null {
  const ref = typeof input.ref === "string" ? input.ref : undefined;
  const selector = typeof input.selector === "string" ? input.selector : undefined;
  const role = typeof input.role === "string" ? input.role : undefined;
  // For `type`/fill, the `text` param is the VALUE to enter, not a locator — so it
  // must never become part of a learned selector, neither as a bare `text=` locator
  // nor as the accessible-NAME of a `role=...[name="..."]` locator (a textbox is not
  // named after whatever you typed into it; that selector can never replay). We only
  // treat `text` as a locator for text-targeting calls (click). For type we fall
  // back to ref/selector/role. Dropping it here at the source means no poisoned
  // candidate is ever built — not even as a fallback.
  const text = name === "type" ? undefined : typeof input.text === "string" ? input.text : undefined;

  const candidates: Array<{ method: "by_data" | "by_context"; selector: string; confidence: number }> = [];
  if (selector) candidates.push({ method: "by_data", selector, confidence: 0.9 });
  if (ref) candidates.push({ method: "by_data", selector: `[ref="${ref}"]`, confidence: 0.7 });
  if (role && text) {
    candidates.push({ method: "by_context", selector: `role=${role}[name="${text}"]`, confidence: 0.6 });
  } else if (role) {
    candidates.push({ method: "by_context", selector: `role=${role}`, confidence: 0.4 });
  } else if (text) {
    candidates.push({ method: "by_context", selector: `text=${text}`, confidence: 0.4 });
  }
  const primary = candidates[0];
  if (!primary) return null;
  return { primary, fallbacks: candidates.slice(1) };
}

/**
 * Pure transform: turn a successful run's transcript into a Template (concrete
 * ref/selector action sequence keyed by host). No I/O. `now` is injected so the
 * derived created_at/updated_at are deterministic in tests.
 */
export function deriveTemplate(result: AgentResult, goal: string, now: () => Date): Template {
  if (result.stoppedReason !== "finished") {
    throw new Error(
      `cannot learn from an unsuccessful run (stoppedReason=${result.stoppedReason})`,
    );
  }

  const domain = hostOf(result);
  const ts = now().toISOString();
  const urlPattern = `${domain}#${slugify(goal)}`;

  const tools: ToolDef[] = [];
  let order = 0;

  for (const step of result.transcript) {
    for (const res of step.results) {
      // skip guard-refused or errored calls — only replayable, executed actions.
      if (!res.guard.allow) continue;
      if (res.error) continue;
      if (!res.driver) continue;

      const call: ToolCall = res.toolCall;
      const type = TOOL_TYPE_MAP[call.name];
      if (!type) continue; // drops finish / screenshot / scroll / key (non-replayable here)

      const input = (call.input ?? {}) as Record<string, unknown>;
      const selectors: Record<string, SelectorSet> = {};
      const set = selectorSetFor(call.name, input);
      if (set) selectors[`${type}_${order}`] = set;

      const inputSchema: Record<string, unknown> =
        call.name === "navigate"
          ? { url: input.url }
          : call.name === "type"
            ? { text: input.text, submit: input.submit ?? false }
            : {};

      tools.push({
        name: `${call.name}_${order}`,
        description: `Replay of step action ${order + 1}: ${call.name}`,
        inputSchema,
        _ghost_meta: {
          domain,
          url_pattern: urlPattern,
          type,
          version: 1,
          generated_at: ts,
          selectors,
        },
      });
      order++;
    }
  }

  const template: Template = {
    domain,
    url_pattern: urlPattern,
    template_version: "1.0.0",
    version: 1,
    hit_count: 0,
    created_at: ts,
    updated_at: ts,
    tools,
  };

  // validate against the frozen schema so we never write a malformed row.
  return TemplateSchema.parse(template);
}

/**
 * Derive a Template from a successful run and upsert it into the Registry for
 * `tenantId`. Returns the upserted Template. Only the Registry write is impure.
 * On a repeat (same host+goal key) the version is bumped so callers can detect
 * re-learning.
 */
export async function learnFromRun(
  registry: Registry,
  tenantId: string,
  result: AgentResult,
  goal: string,
  now: () => Date = () => new Date(),
): Promise<Template> {
  const derived = deriveTemplate(result, goal, now);

  const existing = await registry.get(tenantId, derived.domain, derived.url_pattern);
  const template: Template = existing
    ? {
        ...derived,
        created_at: existing.created_at,
        hit_count: existing.hit_count,
        version: existing.version + 1,
      }
    : derived;

  await registry.upsert(tenantId, template);
  return template;
}
