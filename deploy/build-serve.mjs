#!/usr/bin/env node
/**
 * Bundle the HyperCrawl CLI into a single Node-runnable ESM file for production.
 *
 * Workspace packages export TypeScript sources for local `tsx` / typecheck workflows.
 * Production systemd units must not load those via `tsx`; this script follows the same
 * pattern as package-collector-plugin.mjs: esbuild bundles `@hypercrawl/*` into
 * packages/cli/dist/serve.mjs and leaves npm dependencies external in node_modules.
 *
 * Code splitting keeps the opt-in LLM rungs (HYPERCRAWL_LLM=1) out of serve.mjs: the
 * modules the default path reaches only through dynamic import() (mcp-server's
 * llm-rungs.ts, @hypercrawl/agent, @hypercrawl/toolgen and the model SDK they import)
 * land in separate chunk files next to serve.mjs, loaded only when the setting is on.
 * Ship the whole packages/cli/dist directory.
 */
import { build } from "esbuild";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const workspace = /^@hypercrawl\//;

/** True when `specifier` resolves to packages/<ws>/node_modules for this importer. */
function nestedDependency(specifier, importer) {
  const rel = importer ? importer.slice(root.length + 1).split(/[\\/]/) : [];
  if (rel[0] !== "packages" || !rel[1]) return false;
  const name = specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0];
  return existsSync(join(root, "packages", rel[1], "node_modules", name, "package.json"));
}

/** Build serve.mjs (+ its lazily loaded chunk files) and office-parse.mjs into `outDir`. */
export async function buildServe({ outDir = join(root, "packages/cli/dist"), logLevel = "info" } = {}) {
const outfile = join(outDir, "serve.mjs");
await mkdir(outDir, { recursive: true });
// Drop chunks from an earlier build; their names carry content hashes.
for (const f of await readdir(outDir)) {
  if (f.endsWith(".mjs") && f !== "serve.mjs" && f !== "office-parse.mjs") await rm(join(outDir, f), { force: true });
}

await build({
  absWorkingDir: root,
  entryPoints: { serve: "packages/cli/src/index.ts" },
  outdir: outDir,
  entryNames: "[name]",
  // Chunks sit next to serve.mjs so import.meta.url lookups (the Office parse worker,
  // the collector bridge script) resolve exactly as they did from one file.
  chunkNames: "[name]-[hash]",
  outExtension: { ".js": ".mjs" },
  splitting: true,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  logLevel,
  // createRequire for CJS interop inside the ESM bundle (matches collector packaging).
  banner: {
    js: 'import { createRequire as __hcCreateRequire } from "node:module"; const require = __hcCreateRequire(import.meta.url);',
  },
  plugins: [
    {
      name: "externalize-non-workspace",
      setup(b) {
        b.onResolve({ filter: /^[^./]/ }, (args) => {
          // Bundle monorepo packages (their package exports point at .ts sources).
          if (workspace.test(args.path)) return;
          // A dependency npm installed under one workspace (packages/<ws>/node_modules,
          // e.g. a version that conflicts with the hoisted one) is invisible from
          // packages/cli/dist, where an external import resolves. Bundle it instead,
          // so the bundle uses the version that workspace declared. Without this the
          // production image (no dev deps) cannot even start: bridge's nanoid lives
          // only in packages/bridge/node_modules.
          if (nestedDependency(args.path, args.importer)) return;
          return { path: args.path, external: true };
        });
      },
    },
  ],
});

// The Office parse worker (core/src/documents/office.ts) imports this file by URL from
// next to serve.mjs, so DOCX/XLSX/PPTX/DOC/XLS/PPT parse in a terminable worker thread
// in production too. npm dependencies stay external, as for serve.mjs.
await build({
  absWorkingDir: root,
  entryPoints: ["packages/core/src/documents/office-parse.ts"],
  outfile: join(outDir, "office-parse.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  logLevel,
  banner: {
    js: 'import { createRequire as __hcCreateRequire } from "node:module"; const require = __hcCreateRequire(import.meta.url);',
  },
  plugins: [
    {
      name: "externalize-non-workspace",
      setup(b) {
        b.onResolve({ filter: /^[^./]/ }, (args) => {
          if (workspace.test(args.path) || nestedDependency(args.path, args.importer)) return;
          return { path: args.path, external: true };
        });
      },
    },
  ],
});

// Entry shebang is `#!/usr/bin/env tsx`; rewrite for direct `node` / executable use.
const bundled = await readFile(outfile, "utf8");
const withNodeShebang = bundled.replace(/^#!.*\n/, "#!/usr/bin/env node\n");
if (withNodeShebang === bundled && !bundled.startsWith("#!/usr/bin/env node\n")) {
  await writeFile(outfile, `#!/usr/bin/env node\n${bundled}`);
} else if (withNodeShebang !== bundled) {
  await writeFile(outfile, withNodeShebang);
}

if (logLevel !== "silent") console.log(`built ${outfile}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildServe();
}
