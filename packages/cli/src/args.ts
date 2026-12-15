/**
 * CLI argument front door.
 *
 * Every invocation passes through here, which is why a throw in it is not a
 * command failing but the whole binary failing. That is what shipped: `help` was
 * not a declared option and node:util's parseArgs is STRICT by default, so
 * `hypercrawl --help` threw TypeError[ERR_PARSE_ARGS_UNKNOWN_OPTION] before any
 * command ran -- and the top-level handler rendered every TypeError as
 * "hypercrawl: TypeError: command failed". A mis-typed flag was indistinguishable
 * from a crash, for every subcommand at once.
 *
 * Kept separate from index.ts so the parse is unit-testable without executing a
 * command.
 */
import { parseArgs } from "node:util";
import { OperatorError } from "./errors.js";

/** A usage problem: the operator's invocation, not an internal fault. */
export class CliUsageError extends OperatorError {}

/** Declared options. `help` is one of them — see the note at the top of the file. */
export const CLI_OPTIONS = {
  help: { type: "boolean", short: "h" },
  format: { type: "string", default: "markdown" },
  domain: { type: "string" },
  tool: { type: "string" },
  transport: { type: "string" },
  "http-port": { type: "string" },
  "http-host": { type: "string" },
  "wait-until": { type: "string" },
  actions: { type: "string" },
  "paginate-next": { type: "string" },
  "max-pages": { type: "string" },
  "page-wait": { type: "string" },
  goal: { type: "string" },
  "from-browser": { type: "string" },
  profile: { type: "string" },
  remote: { type: "string" },
  schema: { type: "string" },
  "allow-domains": { type: "string" },
  "allow-actions": { type: "string" },
  "max-steps": { type: "string" },
  "max-usd": { type: "string" },
  model: { type: "string" },
  tenant: { type: "string" },
  user: { type: "string" },
  name: { type: "string" },
  platform: { type: "string" },
  label: { type: "string" },
  proxy: { type: "string" },
  organization: { type: "string" },
  company: { type: "string" },
  concurrency: { type: "string" },
  json: { type: "boolean", default: false },
} as const;

/**
 * The literal parse, kept as its own function so TypeScript infers the exact
 * per-option value types from CLI_OPTIONS (`--format` is a string, `--help` a
 * boolean). Widening this to Record<string, string | boolean> would hand every
 * call site in index.ts a `string | true` it has to narrow by hand.
 */
function rawParse(args: string[]) {
  return parseArgs({ args, allowPositionals: true, options: CLI_OPTIONS });
}

export type ParsedCliArgs = ReturnType<typeof rawParse>;

/**
 * Parse argv, turning a usage problem into a message a person can act on.
 *
 * Node's own message quotes the offending token WHOLE (`Unknown option
 * '--token=sk-live-...'`), so re-throwing it would print a credential to stderr
 * and into any captured log for a plausible typo. Only the option NAME is
 * echoed; whatever followed `=` is dropped.
 */
export function parseCliArgs(args: string[]): ParsedCliArgs {
  try {
    return rawParse(args);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (typeof code === "string" && code.startsWith("ERR_PARSE_ARGS_")) {
      const named = /'(-{1,2}[^'=\s]+)/.exec((err as Error).message)?.[1];
      throw new CliUsageError(
        `${named ? `unknown or malformed option '${named}'` : "could not parse arguments"}. ` +
          "Run `hypercrawl --help` for usage.",
      );
    }
    throw err;
  }
}

/** The command list shown by `hypercrawl`, `hypercrawl --help`, and `hypercrawl help`. */
export function usageText(): string {
  return [
    "hypercrawl <command>",
    "  doctor                                  env/health check",
    "  crawl <url> [--format ..]               fetch + markdown (or html)",
    "         [--wait-until networkidle]        wait for network idle before capture (SPAs)",
    '         [--actions \'<json>\']              run steps before capture: [{"type":"click","selector":..}]',
    "         [--paginate-next <selector>]      walk pages by clicking this 'next' control",
    "         [--max-pages N] [--page-wait ms]  pagination cap + settle delay",
    "  tools [--domain d]                      list registry tools",
    "  import <registry.db>                    import a legacy registry",
    "  generate <url>                          generate tools for a site (needs HYPERCRAWL_LLM=1 and a model)",
    "  extract <url> --domain <d> --tool <t>   run a generated tool",
    "  agent <start-url> --goal '<goal>'        autonomous browse-AND-act agent (needs HYPERCRAWL_LLM=1)",
    "         [--schema '<json>']               JSON Schema the final data must satisfy",
    "         [--allow-domains a.com,b.com]      navigable hosts (default: start-url host)",
    "         [--allow-actions navigate,click..] permitted tools (default: all)",
    "         [--max-steps N] [--max-usd N] [--model <id>]",
    "  cookies sync <domain>                   pull cookies from the Collector extension",
    "  auth save <domain>                      capture a logged-in session (storageState) locally",
    "    --remote <https-url>                  send it to a HyperCrawl server instead (needs HYPERCRAWL_API_KEY)",
    "  auth list                               list saved sessions (domain, cookies, mtime)",
    "  auth push <domain>                      upload a saved session to Secret Manager",
    "  auth token                              mint a Firebase ID token (Bearer) for the MCP endpoint",
    "  browser serve                           run an owned persistent Chromium profile + loopback CDP",
    "  linkedin login --organization N --company NAME   bootstrap a private company session from stdin",
    "  serve [--transport http|stdio]          run the MCP server (+ bridge); http exposes /mcp + /v1",
    "         [--http-port N] [--http-host H]",
    "  apikey create --tenant <id> --user <id> --name <label>   mint a REST API key (shown once)",
    "  apikey list --tenant <id>               list a tenant's API keys",
    "  apikey revoke <id> --tenant <id>        revoke an API key",
  ].join("\n");
}
