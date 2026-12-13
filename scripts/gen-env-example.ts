/**
 * Regenerate `.env.example` and `docs/CONFIG.md` from the env schema.
 *
 *   npm run gen:env
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderConfigMarkdown, renderEnvExample } from "../packages/shared/src/config-docs.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
writeFileSync(join(root, ".env.example"), renderEnvExample());
writeFileSync(join(root, "docs", "CONFIG.md"), renderConfigMarkdown());
console.log("wrote .env.example and docs/CONFIG.md");
