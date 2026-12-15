import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { llmStartupNotice } from "./server.js";

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
// Not asserted here: that the bundle starts. It does not at dbfc3a2 either (bundled
// zod throws "Class2 is not a constructor" at load), a separate, pre-existing defect.

describe("startup notice for the LLM opt-in", () => {
  it("says nothing on a default install with no model configured", () => {
    expect(llmStartupNotice({})).toBeUndefined();
  });

  it("tells a keyed install that a key alone no longer enables the LLM tools", () => {
    for (const env of [{ ANTHROPIC_API_KEY: "k" }, { HERMES_LLM_URL: "http://shim.invalid" },
      { HYPERCRAWL_LLM_PROVIDER: "cursor" }, { HYPERCRAWL_VISION_PROVIDER: "claude-cli" }]) {
      expect(llmStartupNotice(env)).toMatch(/HYPERCRAWL_LLM=1/);
    }
  });

  it("keeps the no-model warning once the LLM tools are on", () => {
    expect(llmStartupNotice({ HYPERCRAWL_LLM: "1" })).toMatch(/no model configured/);
    expect(llmStartupNotice({ HYPERCRAWL_LLM: "1", ANTHROPIC_API_KEY: "k" })).toBeUndefined();
    expect(llmStartupNotice({ HYPERCRAWL_LLM: "1", HYPERCRAWL_LLM_PROVIDER: "hermes", HERMES_LLM_URL: "http://s.invalid" })).toBeUndefined();
  });
});

describe("default bundle", () => {
  it("leaves model code out of index.cjs and ships it as a lazily loaded dist/llm-rungs.cjs", async () => {
    // Inside the package dir, so the bundle's externals resolve as they do when installed.
    const out = mkdtempSync(join(PKG, ".bundle-"));
    try {
      const { build } = await import("tsup");
      const config = (await import("../tsup.config.js")).default as Record<string, unknown>;
      await build({ ...config, outDir: out, silent: true, clean: false, config: false } as never);
      const bundle = readFileSync(join(out, "index.cjs"), "utf8");
      expect(bundle).not.toMatch(/messages\.create|anthropic-version|class Anthropic\b/);
      expect(bundle).not.toMatch(/require\("@anthropic-ai\/sdk"\)/);
      expect(bundle).not.toMatch(/function runVisionLoop\(|function generateTemplate\(/);
      // The workspace packages are private and ship .ts sources: no build may require them.
      expect(bundle).not.toMatch(/require\("@hypercrawl\//);
      // The LLM module is the bin's own sibling file, loaded only through the gate.
      // (esbuild keeps the gate's dynamic import() for a node18 target; import() of a .cjs works from CJS.)
      expect(bundle).toMatch(/(?:require|import)\("\.\/llm-rungs\.cjs"\)/);
      const topLevel = bundle.split("\n").filter((l) => /^var \w+ = require\("\.\/llm-rungs\.cjs"\)/.test(l));
      expect(topLevel).toEqual([]);

      const llm = readFileSync(join(out, "llm-rungs.cjs"), "utf8");
      expect(llm).toMatch(/function runVisionLoop\(/);
      expect(llm).toMatch(/function generateTemplate\(/);
      expect(llm).not.toMatch(/require\("@hypercrawl\//);
      // The model SDK is public on npm: an optional peer the user installs to opt in.
      expect(llm).toMatch(/require\("@anthropic-ai\/sdk"\)/);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 120_000);

  it("declares only installable optional peers", () => {
    const pkg = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")) as {
      peerDependencies?: Record<string, string>; peerDependenciesMeta?: Record<string, { optional?: boolean }>;
    };
    const peers = Object.keys(pkg.peerDependencies ?? {});
    expect(peers.filter((p) => p.startsWith("@hypercrawl/"))).toEqual([]);
    expect(peers).toContain("@anthropic-ai/sdk");
    expect(pkg.peerDependenciesMeta?.["@anthropic-ai/sdk"]?.optional).toBe(true);
  });
});
