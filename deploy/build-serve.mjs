#!/usr/bin/env node
/**
 * Bundle the HyperCrawl CLI into a single Node-runnable ESM file for production.
 *
 * Workspace packages export TypeScript sources for local `tsx` / typecheck workflows.
 * Production systemd units must not load those via `tsx`; this script follows the same
 * pattern as package-collector-plugin.mjs: esbuild bundles `@hypercrawl/*` into
 * packages/cli/dist/serve.mjs and leaves npm dependencies external in node_modules.
 */
import { build } from "esbuild";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const outfile = join(root, "packages/cli/dist/serve.mjs");
const workspace = /^@hypercrawl\//;

await mkdir(dirname(outfile), { recursive: true });

await build({
  absWorkingDir: root,
  entryPoints: ["packages/cli/src/index.ts"],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  logLevel: "info",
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

console.log(`built ${outfile}`);
