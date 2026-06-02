import { defineConfig } from "tsup";

// Bundle the bin into one self-contained ESM file: inline all @hypercrawl/*
// workspace packages + pure-JS deps, but keep the native deps (playwright +
// better-sqlite3) external so they install from npm and load their binaries.
export default defineConfig({
  entry: ["src/index.ts"],
  // CJS output: this is a Node bin, and some transitive deps (via the Anthropic
  // SDK) use dynamic require() which an ESM bundle cannot satisfy. CJS handles
  // them natively. With package "type":"module", tsup emits dist/index.cjs.
  format: ["cjs"],
  platform: "node",
  target: "node18",
  bundle: true,
  // Inline everything except the native deps, which must load their own binaries.
  external: ["playwright", "better-sqlite3"],
  banner: { js: "#!/usr/bin/env node" },
  clean: true,
  dts: false,
  minify: false,
});
