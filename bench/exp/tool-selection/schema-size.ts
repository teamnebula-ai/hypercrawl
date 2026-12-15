/**
 * Offline proxy for tool-selection cost: per MCP surface, the tool count, the
 * tools/list size (bytes of the Anthropic tool definitions, JSON) and a rough
 * token count (bytes / 4), plus how many legacy capabilities the surface reaches.
 *
 *   npx tsx bench/exp/tool-selection/schema-size.ts [core verbs legacy all]
 */
import { pathToFileURL } from "node:url";
import { FACADES } from "../../../packages/mcp-server/src/toolsets.js";
import { listSurface } from "./score.js";

export interface SurfaceSize { tools: number; bytes: number; approxTokens: number; capabilities: number }

export async function measureSurfaces(surfaces: string[]): Promise<Record<string, SurfaceSize>> {
  const out: Record<string, SurfaceSize> = {};
  for (const surface of surfaces) {
    const tools = await listSurface(surface as never);
    const bytes = JSON.stringify(tools).length;
    // Capabilities = distinct legacy tools reachable (a facade reaches its targets).
    const reach = new Set<string>();
    for (const t of tools) {
      const facade = FACADES.find((f) => f.name === t.name);
      for (const target of facade ? facade.targets : [t.name]) reach.add(target);
    }
    out[surface] = { tools: tools.length, bytes, approxTokens: Math.ceil(bytes / 4), capabilities: reach.size };
  }
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const surfaces = process.argv.slice(2);
  const m = await measureSurfaces(surfaces.length ? surfaces : ["core", "verbs", "legacy", "all"]);
  process.stdout.write("| surface | tools | bytes | ~tokens | capabilities reached |\n| --- | --- | --- | --- | --- |\n");
  for (const [s, v] of Object.entries(m)) process.stdout.write(`| ${s} | ${v.tools} | ${v.bytes} | ${v.approxTokens} | ${v.capabilities} |\n`);
  process.exit(0);
}
