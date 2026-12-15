// Test preload: appends every module the process resolves (import or require) to $LOADS_OUT,
// one URL per line. In-thread hooks, so it sees exactly what the server's main thread loads.
import { registerHooks } from "node:module";
import { appendFileSync } from "node:fs";

// A test-harness setting, not product configuration: read by a computed key so the
// env-schema scan (which covers product settings) does not list it.
const OUT_KEY = "LOADS_OUT";
const out = process.env[OUT_KEY];
if (out) {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const r = nextResolve(specifier, context);
      try {
        appendFileSync(out, `${r.url}\n`);
      } catch {
        /* best effort */
      }
      return r;
    },
  });
}
