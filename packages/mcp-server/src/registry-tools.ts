/**
 * Saved-scraper management: read, rename and delete one generated registry tool.
 *
 * A registry row is a Template keyed by (tenant, domain, url_pattern) holding one
 * or more tools. Every call resolves the tool inside the CURRENT tenant only
 * (tenantId is a live getter), and every write goes through that exact row key.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Registry } from "@hypercrawl/registry";
import type { Template, ToolDef } from "@hypercrawl/shared";

export interface RegistryToolsDeps {
  registry: Registry;
  tenantId: () => string;
}

const SENSITIVE_HEADER = /cookie|auth|token|key|secret|session|csrf/i;

const text = (body: unknown) => ({
  content: [{ type: "text" as const, text: typeof body === "string" ? body : JSON.stringify(body, null, 2) }],
});
const fail = (msg: string) => ({ isError: true, ...text(msg) });

/** The tool's definition with credentials from a captured API request removed. */
function redactTool(tool: ToolDef): Record<string, unknown> {
  const meta = tool._ghost_meta;
  if (meta.type !== "api") return { ...tool };
  const { body, ...request } = meta.request;
  const headers = Object.fromEntries(
    Object.entries(request.headers).map(([k, v]) => [k, SENSITIVE_HEADER.test(k) ? "[redacted]" : v]),
  );
  return {
    ...tool,
    _ghost_meta: { ...meta, request: { ...request, headers, ...(body !== undefined ? { bodyBytes: body.length } : {}) } },
  };
}

type Located = { template: Template; tool: ToolDef } | { error: string };

/** Find the single template in this tenant that holds `tool` for `domain`. */
async function locate(deps: RegistryToolsDeps, domain: string, tool: string, urlPattern?: string): Promise<Located> {
  const templates = (await deps.registry.findByDomain(deps.tenantId(), domain)).filter(
    (t) => (urlPattern === undefined || t.url_pattern === urlPattern) && t.tools.some((d) => d.name === tool),
  );
  if (templates.length === 0) return { error: `Tool ${tool} not found for ${domain}.` };
  if (templates.length > 1) {
    const patterns = templates.map((t) => t.url_pattern).join(", ");
    return { error: `Tool ${tool} exists in several templates for ${domain} (${patterns}); pass url_pattern.` };
  }
  const template = templates[0]!;
  return { template, tool: template.tools.find((d) => d.name === tool)! };
}

const target = {
  domain: z.string().min(1),
  tool: z.string().min(1),
  url_pattern: z.string().min(1).optional().describe("Only needed when the tool name exists in more than one template."),
};

export function registerRegistryTools(server: McpServer, deps: RegistryToolsDeps): void {
  server.registerTool(
    "hypercrawl_tool_get",
    {
      description:
        "Show one generated site tool in full: its template (domain, URL pattern, version, hit count, timestamps) " +
        "and definition (fields and selectors, or the saved API request with credential headers redacted).",
      inputSchema: target,
    },
    async ({ domain, tool, url_pattern }) => {
      const found = await locate(deps, domain, tool, url_pattern);
      if ("error" in found) return fail(found.error);
      const { template: t } = found;
      return text({
        domain: t.domain,
        url_pattern: t.url_pattern,
        version: t.version,
        hit_count: t.hit_count,
        created_at: t.created_at,
        updated_at: t.updated_at,
        sibling_tools: t.tools.filter((d) => d.name !== tool).map((d) => d.name),
        tool: redactTool(found.tool),
      });
    },
  );

  server.registerTool(
    "hypercrawl_tool_delete",
    {
      description:
        "Delete one generated site tool. Other tools in the same template are kept; the template row is removed " +
        "when this was its last tool. Fails when the tool does not exist.",
      inputSchema: target,
    },
    async ({ domain, tool, url_pattern }) => {
      const found = await locate(deps, domain, tool, url_pattern);
      if ("error" in found) return fail(found.error);
      const { template } = found;
      const remaining = template.tools.filter((d) => d.name !== tool);
      if (remaining.length === 0) {
        const removed = await deps.registry.delete(deps.tenantId(), template.domain, template.url_pattern);
        if (removed === 0) return fail(`Tool ${tool} not found for ${domain}; nothing deleted.`);
      } else {
        await deps.registry.upsert(deps.tenantId(), {
          ...template,
          tools: remaining,
          version: template.version + 1,
          updated_at: new Date().toISOString(),
        });
      }
      return text({
        domain: template.domain,
        url_pattern: template.url_pattern,
        deleted: tool,
        template_deleted: remaining.length === 0,
        remaining_tools: remaining.map((d) => d.name),
      });
    },
  );

  server.registerTool(
    "hypercrawl_tool_rename",
    {
      description: "Rename one generated site tool. Fails when the tool does not exist or the new name is taken for that domain.",
      inputSchema: { ...target, new_name: z.string().trim().min(1) },
    },
    async ({ domain, tool, url_pattern, new_name }) => {
      const found = await locate(deps, domain, tool, url_pattern);
      if ("error" in found) return fail(found.error);
      const taken = (await deps.registry.findByDomain(deps.tenantId(), domain)).some((t) =>
        t.tools.some((d) => d.name === new_name),
      );
      if (taken) return fail(`A tool named ${new_name} already exists for ${domain}.`);
      const { template } = found;
      await deps.registry.upsert(deps.tenantId(), {
        ...template,
        tools: template.tools.map((d) => (d.name === tool ? { ...d, name: new_name } : d)),
        version: template.version + 1,
        updated_at: new Date().toISOString(),
      });
      return text({ domain: template.domain, url_pattern: template.url_pattern, renamed: tool, to: new_name });
    },
  );
}
