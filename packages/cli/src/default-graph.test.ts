import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build, type Metafile } from "esbuild";

// HYPERCRAWL_LLM is off by default, so the default path (the CLI, which also serves
// the MCP server) must not load model code: no @hypercrawl/agent, no
// @hypercrawl/toolgen and no @anthropic-ai/sdk in its static import graph. The LLM
// code is reached only through dynamic import() once the setting is on.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const LLM_SOURCE = /^packages\/(agent|toolgen)\//;
const LLM_EXTERNAL = /^@anthropic-ai\/sdk(\/|$)/;

/** Outputs reachable from `entry` through static imports only (dynamic import() excluded). */
function staticClosure(meta: Metafile, entry: string): string[] {
  const seen = new Set<string>([entry]);
  const todo = [entry];
  while (todo.length) {
    const out = meta.outputs[todo.pop()!]!;
    for (const imp of out.imports) {
      if (imp.external || imp.kind !== "import-statement" || seen.has(imp.path)) continue;
      seen.add(imp.path);
      todo.push(imp.path);
    }
  }
  return [...seen];
}

describe("default path import graph", () => {
  it("the CLI entry statically reaches no LLM package and no model SDK", async () => {
    const outdir = mkdtempSync(join(ROOT, "packages/cli/.graph-"));
    try {
      const { metafile } = await build({
        absWorkingDir: ROOT,
        entryPoints: { cli: "packages/cli/src/index.ts" },
        outdir,
        bundle: true,
        splitting: true,
        format: "esm",
        platform: "node",
        target: "node22",
        write: false,
        metafile: true,
        logLevel: "silent",
        plugins: [{
          name: "externalize-npm",
          setup(b) {
            b.onResolve({ filter: /^[^./]/ }, (a) => (/^@hypercrawl\//.test(a.path) ? undefined : { path: a.path, external: true }));
          },
        }],
      });
      const entry = Object.keys(metafile.outputs).find((o) => metafile.outputs[o]!.entryPoint === "packages/cli/src/index.ts")!;
      const closure = staticClosure(metafile, entry);
      const llmInputs = closure.flatMap((o) => Object.keys(metafile.outputs[o]!.inputs).filter((i) => LLM_SOURCE.test(i)));
      const sdkImports = closure.flatMap((o) => metafile.outputs[o]!.imports.filter((i) => i.external && LLM_EXTERNAL.test(i.path)));
      expect(llmInputs).toEqual([]);
      expect(sdkImports).toEqual([]);
      // The LLM code is still reachable, lazily.
      const all = Object.values(metafile.outputs).flatMap((o) => Object.keys(o.inputs));
      expect(all.some((i) => i === "packages/mcp-server/src/llm-rungs.ts")).toBe(true);
    } finally {
      rmSync(outdir, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("production serve bundle (deploy/build-serve.mjs)", () => {
  it("serve.mjs carries no model code, loads it from a lazy chunk, and still starts", async () => {
    const outDir = mkdtempSync(join(ROOT, "packages/cli/.serve-"));
    try {
      const mod = (await import(pathToFileURL(join(ROOT, "deploy/build-serve.mjs")).href)) as {
        buildServe?: (opts: { outDir: string; logLevel?: string }) => Promise<void>;
      };
      expect(typeof mod.buildServe).toBe("function");
      await mod.buildServe!({ outDir, logLevel: "silent" });

      const read = (f: string) => readFileSync(join(outDir, f), "utf8");
      const emitted = readdirSync(outDir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".mjs"));
      // Static closure of serve.mjs over the files the build emitted (dynamic import() excluded).
      const files = new Set<string>(["serve.mjs"]);
      const todo = ["serve.mjs"];
      while (todo.length) {
        const f = todo.pop()!;
        for (const m of read(f).matchAll(/^(?:import|export)\s(?:[^;]*?from\s*)?"(\.{1,2}\/[^"]+)"/gm)) {
          const target = posix.normalize(posix.join(posix.dirname(f), m[1]!));
          if (!files.has(target)) { files.add(target); todo.push(target); }
        }
      }
      const eager = [...files].map(read).join("\n");
      expect(eager).not.toMatch(/from "@anthropic-ai\/sdk"/);
      expect(eager).not.toMatch(/async function runVisionLoop\(|function runSomRungReal\(|async function generateTemplate\(/);

      const lazy = emitted.filter((f) => !files.has(f)).map(read).join("\n");
      expect(lazy).toMatch(/async function runVisionLoop\(/);

      // Code that resolves files by import.meta.url (the Office parse worker) must still
      // find them next to whichever file it landed in.
      for (const f of emitted) {
        if (read(f).includes('new URL("./office-parse.mjs", import.meta.url)')) {
          expect(emitted, f).toContain(posix.join(posix.dirname(f), "office-parse.mjs").replace(/^\.\//, ""));
        }
      }

      const help = spawnSync(process.execPath, [join(outDir, "serve.mjs"), "--help"], { cwd: ROOT, encoding: "utf8" });
      expect(help.stderr).not.toMatch(/Error/);
      expect(help.stdout).toContain("hypercrawl <command>");
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 180_000);
});
