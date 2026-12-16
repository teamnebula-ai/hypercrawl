/**
 * LinkedIn reads through linkedin-mcp-server (https://github.com/stickerdaniel/linkedin-mcp-server)
 * on the same Mac as the Collector: its own signed-in browser profile, on the Mac's own
 * connection, so neither IPRoyal nor the hosted server profile is involved.
 *
 * Only four of its read-only tools can be reached from here. Messages, invitations and every
 * other tool have no route. Reads use a real person's LinkedIn account, so they run one at a
 * time, stop at a daily limit, and back off after a sign-in or rate-limit answer.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";
import { LINKEDIN_LOCAL_ERRORS, type LinkedInLocalConfig, type LinkedInSearchKind, type LinkedInSearchResult } from "./linkedin-local-protocol.js";
import { normalizeLinkedInReadUrl, type LinkedInReadPage } from "./protocol.js";

/** Pinned: a newer release can open the shared profile with a newer browser and lock older ones out. */
export const LINKEDIN_MCP_PACKAGE = "mcp-server-linkedin@4.23.3";

const fail = (code: typeof LINKEDIN_LOCAL_ERRORS[number]) => new Error(code);

export type LinkedInToolClient = Pick<Client, "callTool" | "close" | "onclose">;
export interface LinkedInLocalEngine {
  supports(url: string): boolean;
  readPage(url: string, cancelled?: () => boolean): Promise<LinkedInReadPage>;
  search(kind: LinkedInSearchKind, keywords: string, cancelled?: () => boolean): Promise<LinkedInSearchResult>;
  stop(): Promise<void>;
}

interface ToolCall { name: string; arguments: Record<string, string> }
const ToolResultSchema = z.object({
  url: z.string().max(4096),
  sections: z.record(z.string(), z.string()).default({}),
  references: z.record(z.string(), z.array(z.object({ kind: z.string(), url: z.string(), text: z.string().optional() }))).default({}),
  section_errors: z.record(z.string(), z.object({ error_type: z.string().optional() })).default({}),
  profile_urn: z.string().regex(/^[A-Za-z0-9_-]{10,64}$/).nullish().catch(undefined),
});
type ToolResult = z.infer<typeof ToolResultSchema>;

/**
 * The tool call for a URL, or undefined when this engine cannot read it as well as the other
 * routes: a member-ID profile (/in/AC…) has to be followed to its named profile, and feeds,
 * jobs, schools and connections lists need the page itself.
 */
export function linkedInLocalTarget(value: string): ToolCall | undefined {
  let path: string;
  try { path = new URL(normalizeLinkedInReadUrl(value)).pathname; } catch { return undefined; }
  const person = /^\/in\/([\w-]+)\/$/.exec(path)?.[1];
  if (person) return /^AC[A-Za-z0-9_-]{20,}$/.test(person) ? undefined : { name: "get_person_profile", arguments: { linkedin_username: person } };
  const company = /^\/company\/([\w-]+)\/$/.exec(path)?.[1];
  return company ? { name: "get_company_profile", arguments: { company_name: company } } : undefined;
}

const escapeHtml = (value: string) => value.replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const lines = (text: string) => text.split("\n").map(line => line.trim()).filter(Boolean);

function webUrl(value: string): string | undefined {
  try {
    const url = new URL(value, "https://www.linkedin.com/");
    return ["https:", "http:"].includes(url.protocol) ? url.href : undefined;
  } catch { return undefined; }
}

/** Callers expect html, so the text and links are laid out as a plain page. Nothing upstream sent is trusted as markup. */
function toPage(url: string, result: ToolResult): LinkedInReadPage {
  let landed: string | undefined;
  try { landed = normalizeLinkedInReadUrl(result.url); } catch { /* refused below */ }
  const text = Object.values(result.sections).join("\n\n").trim().slice(0, 500_000);
  if (landed !== url || !text) throw fail("linkedin_local_failed");
  // LinkedIn's menu in the text means the page had no main content. Its "doesn't exist" screens look like that.
  if (/^Skip to main content$/m.test(text)) {
    throw fail(/^(?:This (?:LinkedIn )?page (?:doesn|isn).t (?:exist|available)|The page you.re searching for no longer exists)/im.test(text) ? "linkedin_not_found" : "linkedin_local_failed");
  }
  const links = Object.values(result.references).flat().slice(0, 500).map(r => [webUrl(r.url), r.text ?? ""] as const);
  const connections = /^[\d,.]+\+?\s+connections?$/im.exec(text)?.[0];
  if (result.profile_urn && connections) {
    links.push([`https://www.linkedin.com/search/results/people/?connectionOf=${encodeURIComponent(JSON.stringify([result.profile_urn]))}`, connections]);
  }
  const [heading, ...body] = lines(text);
  const html = `<main><h1>${escapeHtml(heading!)}</h1>${body.map(line => `<p>${escapeHtml(line)}</p>`).join("")}<ul>${
    links.flatMap(([href, label]) => href ? [`<li><a href="${escapeHtml(href)}">${escapeHtml(label || href)}</a></li>`] : []).join("")}</ul></main>`;
  if (html.length > 1_048_576) throw fail("linkedin_local_failed");
  return { url, title: `${heading!.slice(0, 500)} | LinkedIn`, html, text, authenticated: true, source: "local-browser" };
}

const CARD_NOISE = /^(?:[•·]\s*)?(?:1st|2nd|3rd\+?|You|Message|Connect|Follow|Following|Pending|Visit website|View my newsletter)$/i;

/** Result cards arrive as one text block plus links in page order; each card's text runs to the next card's name. */
function toSearch(kind: LinkedInSearchKind, result: ToolResult): LinkedInSearchResult {
  const path = kind === "people" ? /^\/in\/[\w%-]+\/$/ : /^\/company\/[\w%-]+\/$/;
  const text = Object.values(result.sections).join("\n");
  const cards: Array<{ title: string; url: string; start: number; end: number }> = [];
  let cursor = 0;
  for (const ref of Object.values(result.references).flat()) {
    const url = webUrl(ref.url), title = ref.text?.trim().slice(0, 512);
    if (!url || !title || new URL(url).hostname !== "www.linkedin.com" || !path.test(new URL(url).pathname) || cards.some(card => card.url === url)) continue;
    const start = text.indexOf(title, cursor);
    if (start >= 0) cursor = start + title.length;
    cards.push({ title, url, start, end: start + title.length });
  }
  return { url: result.url, results: cards.slice(0, 100).map((card, i) => {
    const next = cards.slice(i + 1).find(other => other.start >= 0)?.start;
    const snippet = card.start < 0 ? "" : lines(text.slice(card.end, next)).filter(line => !CARD_NOISE.test(line)).slice(0, 3).join(" · ").slice(0, 300);
    return { title: card.title, url: card.url, ...(snippet ? { snippet } : {}) };
  }) };
}

async function connectServer(command: string): Promise<LinkedInToolClient> {
  // --no-auto-import: never copy a login out of Chrome; a shared session can be signed out in both places.
  // --login-inline-wait 0: a missing login answers at once instead of holding the call open.
  // stderr is ignored because it names the profiles being read.
  const transport = new StdioClientTransport({ command, args: [LINKEDIN_MCP_PACKAGE, "--no-auto-import", "--login-inline-wait", "0"], stderr: "ignore" });
  const client = new Client({ name: "hypercrawl-collector", version: "1.0.0" });
  try { await client.connect(transport, { timeout: 45_000 }); return client; }
  catch (error) { await client.close().catch(() => {}); throw error; }
}

export function createLinkedInLocalEngine(config: LinkedInLocalConfig, opts: {
  connect?: (command: string) => Promise<LinkedInToolClient>; now?: () => number; idleMs?: number; callTimeoutMs?: number; cooldownMs?: number } = {}): LinkedInLocalEngine {
  const now = opts.now ?? Date.now;
  const cooldownMs = opts.cooldownMs ?? 15 * 60_000;
  let client: LinkedInToolClient | undefined;
  let idle: NodeJS.Timeout | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  let outstanding = 0;
  let stopped = false;
  let blocked: { until: number; error: Error } | undefined;
  let day = "", used = 0;

  async function disconnect(): Promise<void> {
    clearTimeout(idle);
    const previous = client; client = undefined;
    await previous?.close().catch(() => {});
  }
  function backOff(code: "linkedin_local_sign_in_required" | "linkedin_local_rate_limited"): Error {
    const error = fail(code);
    blocked = { until: now() + cooldownMs, error };
    return error;
  }
  async function run(call: ToolCall): Promise<ToolResult> {
    if (blocked && now() < blocked.until) throw blocked.error;
    blocked = undefined;
    const today = new Date(now()).toDateString();
    if (today !== day) { day = today; used = 0; }
    if (used >= config.dailyLimit) throw fail("linkedin_local_daily_limit");
    clearTimeout(idle);
    let answer: Awaited<ReturnType<LinkedInToolClient["callTool"]>>;
    try {
      if (!client) {
        const connected = await (opts.connect ?? connectServer)(config.command);
        connected.onclose = () => { if (client === connected) client = undefined; };
        client = connected;
      }
      if (stopped) throw fail("linkedin_local_unavailable");
      used += 1;
      answer = await client.callTool(call, undefined, { timeout: opts.callTimeoutMs ?? 60_000 });
    } catch { await disconnect(); throw fail("linkedin_local_unavailable"); }
    // An open sign-in window belongs to the server process, so keep that process through the cooldown.
    const arm = (ms: number) => { idle = setTimeout(() => { void disconnect(); }, ms); idle.unref(); };
    const content = answer.content as Array<{ type: string; text?: string }> | undefined;
    const text = content?.find(part => part.type === "text")?.text ?? "";
    if (answer.isError) {
      // The first line is the answer; a bug-report template that mentions signing in can follow it.
      const said = text.trim().split("\n")[0]!;
      const signIn = /\b(?:log ?in|sign(?:ed)? in|session expired|authentication|no usable session)\b/i.test(said);
      arm(signIn ? cooldownMs : opts.idleMs ?? 120_000);
      // Other chats run the same server on the same profile, so this is ordinary contention.
      if (/currently using the browser|may still be running/i.test(said)) throw fail("linkedin_local_busy");
      if (/rate limit/i.test(said)) throw backOff("linkedin_local_rate_limited");
      if (signIn) throw backOff("linkedin_local_sign_in_required");
      throw fail(/^profile not found/i.test(said) ? "linkedin_not_found" : "linkedin_local_failed");
    }
    arm(opts.idleMs ?? 120_000);
    let result: ToolResult;
    try { result = ToolResultSchema.parse(JSON.parse(text)); } catch { throw fail("linkedin_local_failed"); }
    const errors = Object.values(result.section_errors).map(e => e.error_type);
    if (errors.includes("rate_limit")) throw backOff("linkedin_local_rate_limited");
    if (errors.includes("search_replaced")) throw fail("linkedin_local_failed");
    return result;
  }
  function enqueue(call: ToolCall, cancelled?: () => boolean): Promise<ToolResult> {
    if (stopped) return Promise.reject(fail("linkedin_local_unavailable"));
    if (outstanding >= 4) return Promise.reject(fail("linkedin_local_busy"));
    outstanding += 1;
    const result = queue.then(() => {
      if (stopped || cancelled?.()) throw fail("linkedin_local_unavailable");
      return run(call);
    });
    queue = result.catch(() => undefined);
    return result.finally(() => { outstanding -= 1; });
  }
  return {
    supports: url => linkedInLocalTarget(url) !== undefined,
    readPage: async (input, cancelled) => {
      const target = linkedInLocalTarget(input);
      if (!target) throw fail("linkedin_local_failed");
      return toPage(normalizeLinkedInReadUrl(input), await enqueue(target, cancelled));
    },
    search: async (kind, keywords, cancelled) =>
      toSearch(kind, await enqueue({ name: kind === "people" ? "search_people" : "search_companies", arguments: { keywords } }, cancelled)),
    stop: async () => { stopped = true; await disconnect(); },
  };
}
