/**
 * tools/list costs model context on every session, so drop the JSON Schema bytes that tell
 * an agent nothing:
 *  - `propertyNames: {type: "string"}` on records (every JSON object key is a string);
 *  - the root `$schema` (draft-07) marker, but only when the schema uses no keyword whose
 *    meaning differs between draft-07 and 2020-12 (the dialect MCP assumes without it), so
 *    the schema validates exactly the same values either way.
 * Every tool, parameter, type, enum, bound and description is kept.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

/** Keywords that draft-07 and 2020-12 read differently. */
const DIALECT_SENSITIVE = new Set(["$ref", "definitions", "$defs", "dependencies", "additionalItems", "prefixItems", "$recursiveRef", "$dynamicRef"]);

/** Keywords whose values are data (instances), not schemas: never rewritten or scanned. */
const DATA_KEYWORDS = new Set(["default", "const", "enum", "examples"]);

function isStringKeyRule(v: unknown): boolean {
  return !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 1 && (v as { type?: unknown }).type === "string";
}

function dialectSensitive(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(dialectSensitive);
  if (!node || typeof node !== "object") return false;
  for (const [k, v] of Object.entries(node)) {
    if (DATA_KEYWORDS.has(k)) continue;
    if (DIALECT_SENSITIVE.has(k)) return true;
    if (k === "items" && Array.isArray(v)) return true;
    // Property names under `properties` are data, not keywords.
    if (k === "properties" && v && typeof v === "object") {
      if (Object.values(v).some(dialectSensitive)) return true;
      continue;
    }
    if (dialectSensitive(v)) return true;
  }
  return false;
}

function dropStringKeyRules(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(dropStringKeyRules);
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    if (DATA_KEYWORDS.has(k)) {
      out[k] = v;
    } else if (k === "properties" && v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = Object.fromEntries(Object.entries(v).map(([name, s]) => [name, dropStringKeyRules(s)]));
    } else if (k === "propertyNames" && isStringKeyRule(v)) {
      continue;
    } else {
      out[k] = dropStringKeyRules(v);
    }
  }
  return out;
}

/** The same schema, without the bytes that carry no meaning (see the file comment). */
export function compactSchema<T>(schema: T): T {
  if (!schema || typeof schema !== "object") return schema;
  const out = dropStringKeyRules(schema) as Record<string, unknown>;
  if (out.$schema === "http://json-schema.org/draft-07/schema#" && !dialectSensitive(out)) delete out.$schema;
  return out as T;
}

/**
 * Wrap the SDK's tools/list handler so every listed schema is compacted. Call after the first
 * registerTool (the SDK installs its handler then); later registrations are listed through it too.
 */
export function compactToolList(server: McpServer): void {
  const handlers = (server.server as unknown as { _requestHandlers?: Map<string, (req: unknown, extra: unknown) => Promise<unknown>> })._requestHandlers;
  const sdkList = handlers?.get("tools/list");
  if (!sdkList) return;
  server.server.setRequestHandler(ListToolsRequestSchema, async (request, extra) => {
    const result = (await sdkList(request, extra)) as { tools: Array<Record<string, unknown>> };
    return {
      ...result,
      tools: result.tools.map((t) => ({
        ...t,
        inputSchema: compactSchema(t.inputSchema),
        ...(t.outputSchema ? { outputSchema: compactSchema(t.outputSchema) } : {}),
      })),
    } as never;
  });
}
