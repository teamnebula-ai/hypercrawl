/**
 * Signs linkedin-mcp-server in with the LinkedIn login Chrome already has, sent by the Collector
 * extension after the person pressed Save LinkedIn login. Upstream can only read a browser's cookie
 * files, so its own import runs here with that one read replaced: it still takes the profile lock,
 * checks the login against LinkedIn's feed, and puts the previous session back when that fails.
 */
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";
import { LINKEDIN_MCP_PACKAGE } from "./linkedin-local-protocol.js";
import { CookieSchema, type Cookie } from "./protocol.js";

/** What the extension sends: LinkedIn cookies only, with a login among them. */
export const LinkedInLoginSchema = z.array(CookieSchema.extend({ domain: z.string().regex(/^\.?(?:[a-z0-9-]+\.)*linkedin\.com$/i) })).max(50)
  .refine(cookies => cookies.some(c => c.name === "li_at" && c.value));

/** "busy": another chat's browser holds the profile. "failed": the import never got an answer from LinkedIn. */
export type LoginImport = "accepted" | "rejected" | "busy" | "failed";

/** Cookies arrive on stdin, never as arguments. The exit code is the whole answer; upstream's output is dropped. */
const IMPORT_SCRIPT = `
import json, signal, sys
from types import SimpleNamespace
login = json.load(sys.stdin)
sys.argv = ["mcp-server-linkedin", "--import-from-browser", "chrome"]
signal.signal(signal.SIGTERM, lambda *_: signal.raise_signal(signal.SIGINT))
from linkedin_mcp_server import cli_main
from linkedin_mcp_server.browser_import import orchestrate
from linkedin_mcp_server.browser_import.extract import LinkedInCookie
from linkedin_mcp_server.exceptions import BrowserBusyError
cookies = [LinkedInCookie(**cookie) for cookie in login["cookies"]]
source = SimpleNamespace(browser="chrome", profile_dir_name="HyperCrawl Collector")
orchestrate._discover_and_rank = lambda _browser: ([(source, None)], [])
orchestrate.extract_linkedin_cookies = lambda _source: cookies
official = orchestrate.import_session_from_browser
async def import_login(browser, *, user_data_dir):
    try:
        accepted = await official(browser, user_data_dir=user_data_dir, superseded_by=login["generation"])
    except BrowserBusyError:
        sys.exit(4)
    sys.exit(0 if accepted else 3)
orchestrate.import_session_from_browser = import_login
cli_main.main()
`;
const OUTCOMES: Record<number, LoginImport> = { 0: "accepted", 3: "rejected", 4: "busy" };

/** `generation` is the session being replaced; upstream keeps a newer one that another process just signed in. */
export function importLinkedInLogin(command: string, cookies: Cookie[], generation: string | undefined, signal: AbortSignal, timeoutMs = 120_000): Promise<LoginImport> {
  const login = { generation: generation ?? null, cookies: cookies.map(c => ({
    name: c.name, value: c.value, domain: c.domain, path: c.path, expires: c.expires ?? -1,
    secure: c.secure ?? true, http_only: c.httpOnly ?? false, same_site: !c.sameSite || c.sameSite === "unspecified" ? "Lax" : c.sameSite,
  })) };
  return new Promise(resolve => {
    const child = spawn(command, ["--from", LINKEDIN_MCP_PACKAGE, "python", "-c", IMPORT_SCRIPT], { env: getDefaultEnvironment(), stdio: ["pipe", "ignore", "ignore"] });
    // SIGTERM lets upstream put the previous session back before it exits.
    const stop = () => { child.kill("SIGTERM"); };
    const timer = setTimeout(stop, timeoutMs);
    signal.addEventListener("abort", stop, { once: true });
    const done = (outcome: LoginImport) => { clearTimeout(timer); signal.removeEventListener("abort", stop); resolve(outcome); };
    child.once("error", () => done("failed"));
    child.once("exit", code => done(OUTCOMES[code ?? -1] ?? "failed"));
    child.stdin.on("error", () => {}); // a child that never started; "error" or "exit" answers
    child.stdin.end(JSON.stringify(login));
  });
}

/** Which login the profile holds, or undefined when nobody signed it in. Same default path as the server this engine starts. */
export async function storedLinkedInSession(path = join(homedir(), ".linkedin-mcp", "source-state.json")): Promise<string | undefined> {
  try { return z.object({ login_generation: z.string().min(1) }).parse(JSON.parse(await readFile(path, "utf8"))).login_generation; }
  catch { return undefined; }
}
