import { fileURLToPath } from "node:url";
import { defineConfig } from "tsup";

/**
 * The bin ships two files. dist/index.cjs is the server and carries no model code.
 * dist/llm-rungs.cjs is mcp-server's llm-rungs.ts with @hypercrawl/agent and
 * @hypercrawl/toolgen inlined; mcp-server/src/llm-gate.ts loads it only when
 * HYPERCRAWL_LLM=1. The workspace packages are private and export .ts sources, so
 * they are always inlined, never required at run time. The model SDK
 * (@anthropic-ai/sdk) stays external: an optional peer the user installs to opt in.
 */
// Absolute, so the config also works when a caller builds from another cwd (the tests).
const at = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  entry: { index: at("./src/index.ts"), "llm-rungs": at("../mcp-server/src/llm-rungs.ts") },
  // CJS output: this is a Node bin, and some transitive deps use dynamic
  // require() which an ESM bundle cannot satisfy. CJS handles them natively.
  // With package "type":"module", tsup emits dist/index.cjs and dist/llm-rungs.cjs.
  format: ["cjs"],
  platform: "node",
  target: "node18",
  bundle: true,
  // Inline everything except the native deps, which must load their own binaries,
  // and the model SDK (also externalized as a peer).
  external: ["playwright", "better-sqlite3", "@anthropic-ai/sdk"],
  noExternal: [/^@hypercrawl\//],
  esbuildPlugins: [
    {
      // The gate's lazy import of the LLM module becomes a require of the sibling
      // dist/llm-rungs.cjs, so index.cjs does not inline it.
      name: "llm-rungs-sibling",
      setup(build) {
        build.onResolve({ filter: /^\.\/llm-rungs\.js$/ }, (args) =>
          /[\\/]llm-gate\.ts$/.test(args.importer) ? { path: "./llm-rungs.cjs", external: true } : undefined,
        );
      },
    },
  ],
  // Some sources load a dependency on first use through createRequire(import.meta.url) when
  // they run as ESM; shims gives the CommonJS build a real import.meta.url for that path.
  shims: true,
  // esbuild drops a re-export-only module that its package marks side-effect free
  // ("sideEffects" in package.json) and, with it, the call that initialises the module it
  // re-exports when that module is wrapped for a lazy import(). zod's "zod/v4" barrel hit
  // this: the MCP SDK's top-level z.custom() ran before zod's classes existed ("Class2 is
  // not a constructor"). Ignoring the hints keeps every module's init call in place.
  esbuildOptions(options) {
    options.ignoreAnnotations = true;
  },
  banner: { js: "#!/usr/bin/env node" },
  clean: true,
  dts: false,
  minify: false,
});
