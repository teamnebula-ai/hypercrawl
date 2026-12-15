/**
 * The published bin is a CommonJS bundle (dist/index.cjs). It must load and answer
 * tools/list when a consumer outside this repo require()s it, and when an ESM consumer
 * import()s it, with the same tools as the ESM source entry.
 */
import { describe, expect, it } from "vitest";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = join(PKG, "../..");
const ENTRY = join(PKG, "src/index.ts");

function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || /^(HYPERCRAWL_|DATABASE_URL$|APP_DATABASE_URL$|ANTHROPIC_)/.test(k)) continue;
    env[k] = v;
  }
  return env;
}

async function toolNames(args: string[], cwd: string): Promise<string[]> {
  let stderr = "";
  const transport = new StdioClientTransport({ command: process.execPath, args, cwd, env: cleanEnv(), stderr: "pipe" });
  transport.stderr?.on("data", (d: Buffer) => { stderr += d.toString(); });
  const client = new Client({ name: "bundle-load", version: "0.0.0" });
  try {
    await client.connect(transport);
    return (await client.listTools()).tools.map((t) => t.name).sort();
  } catch (err) {
    throw new Error(`${err instanceof Error ? err.message : String(err)}\n--- server stderr ---\n${stderr.slice(0, 2000)}`);
  } finally {
    await client.close().catch(() => {});
  }
}

describe("published bundle", () => {
  it("loads from require() and import() outside the repo, with the source entry's tools", async () => {
    const out = mkdtempSync(join(PKG, ".bundle-"));
    const consumer = mkdtempSync(join(tmpdir(), "hc-consumer-"));
    try {
      const { build } = await import("tsup");
      const config = (await import("../tsup.config.js")).default as Record<string, unknown>;
      await build({ ...config, outDir: out, silent: true, clean: false, config: false } as never);
      for (const f of ["index.cjs", "llm-rungs.cjs"]) copyFileSync(join(out, f), join(consumer, f));
      const bin = join(consumer, "index.cjs");
      // What `npm install hypercrawl-mcp` puts beside the bin: its declared runtime dependency.
      mkdirSync(join(consumer, "node_modules"));
      const req = createRequire(join(ROOT, "package.json"));
      for (const dep of ["playwright", "playwright-core"]) {
        symlinkSync(realpathSync(dirname(req.resolve(`${dep}/package.json`))), join(consumer, "node_modules", dep), "dir");
      }

      const fromSource = await toolNames(["--import", "tsx", ENTRY], ROOT);
      expect(fromSource.length).toBeGreaterThan(0);
      const fromRequire = await toolNames(["-e", `require(${JSON.stringify(bin)})`], consumer);
      expect(fromRequire).toEqual(fromSource);
      const fromImport = await toolNames(
        ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(bin).href)})`],
        consumer,
      );
      expect(fromImport).toEqual(fromSource);
    } finally {
      rmSync(out, { recursive: true, force: true });
      rmSync(consumer, { recursive: true, force: true });
    }
  }, 180_000);
});
