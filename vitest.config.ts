import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/**/src/**/*.test.ts", "bench/**/*.test.ts"],
    environment: "node",
    // Suites call legacy tool names directly; the default MCP surface (`core`)
    // hides them. Tests that cover the default pass `toolsets` explicitly.
    env: { HYPERCRAWL_TOOLSETS: "all" },
    // Several suites spin up their OWN ephemeral Postgres (testcontainers) and
    // set the shared process.env.DATABASE_URL. The lazy getDb() service client is
    // a module-level singleton, so running suites in parallel within one worker
    // lets a later container's teardown terminate a singleton pool another suite
    // is still using ("terminating connection due to administrator command").
    // Run each test FILE in its own forked process, one at a time, so module
    // state (and the singleton pool) is isolated per file and each container is
    // fully stopped before the next suite starts.
    pool: "forks",
    fileParallelism: false,
  },
});
