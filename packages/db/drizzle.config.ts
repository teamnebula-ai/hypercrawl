import { defineConfig } from "drizzle-kit";

export default defineConfig({
  out: "./drizzle",
  schema: "./src/schema.ts",
  dialect: "postgresql",
  dbCredentials: {
    url: process.env.DATABASE_URL!,
  },
  // Recognize roles our schemas declare via .existing() but don't want
  // drizzle-kit to create — hypercrawl_service / hypercrawl_app are CREATEd
  // by the RLS bootstrap SQL (later task), not by generated migrations.
  entities: {
    roles: {
      provider: undefined,
      exclude: ["hypercrawl_service", "hypercrawl_app"],
    },
  },
});
