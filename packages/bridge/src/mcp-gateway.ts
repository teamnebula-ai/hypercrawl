import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, CallToolResultSchema, ListToolsRequestSchema, SetLevelRequestSchema, McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { LinkedInReadPageSchema, normalizeLinkedInReadUrl, type LinkedInReadPage } from "./protocol.js";
import { linkedInPageFields } from "./linkedin-people.js";
import { LINKEDIN_LOGIN_SETUP } from "./linkedin-local-protocol.js";
import type { RemoteClient, ToolCatalog } from "./collector-mcp-remote.js";
export type PageReader = (url: string, cancelled: () => boolean) => Promise<LinkedInReadPage>;
interface Peer {
  server: Server; transport: StreamableHTTPServerTransport; id?: string;
  remote?: Promise<RemoteClient>; active: number; retain: boolean; closed: boolean;
  closePromise?: Promise<void>; retiring?: Promise<void>; currentClient?: RemoteClient;
  keepalive?: NodeJS.Timeout; lifetime: AbortController; notices: boolean; lastActivity: number; streams: number;
}

/** Protocol peers stay isolated; VM engines are acquired only by actual generic calls. */
export function createCollectorMcpGateway(catalog: ToolCatalog, readPage: PageReader,
  createRemote: (signal: AbortSignal) => Promise<RemoteClient>, opts: { idleMs?: number; sweepMs?: number; now?: () => number } = {}) {
  const sessions = new Map<string, Peer>();
  const peers = new Set<Peer>();
  const names = new Set(catalog.tools.map(tool => tool.name));
  let closing = false;
  const now = opts.now ?? Date.now;
  const tools = catalog.tools.map(tool => tool.name === "hypercrawl_linkedin_read" ? { ...tool,
    description: "Read an approved LinkedIn page through the current signed-in Chrome profile. Cookies stay in Chrome. " +
      "When Chrome is not connected, profiles and companies can come from this Mac's own LinkedIn browser (source: local-browser). " +
      "A connections list (/search/results/people/?connectionOf=[\"<member id>\"], optional network and page 1-100) also returns people[] with profile URLs.",
    inputSchema: { type: "object" as const, properties: { url: { type: "string", format: "uri" } }, additionalProperties: false },
    outputSchema: { type: "object" as const, properties: { url: { type: "string" }, title: { type: "string" }, text: { type: "string" }, authenticated: { const: true }, source: { enum: ["chrome-profile", "local-browser"] },
      connectionsUrl: { type: ["string", "null"] },
      people: { type: "array", items: { type: "object", properties: { name: { type: "string" }, headline: { type: "string" }, location: { type: "string" }, degree: { type: "string" }, profileUrl: { type: "string" } }, required: ["name", "headline", "location", "degree", "profileUrl"], additionalProperties: false } } },
    required: ["url", "title", "text", "authenticated", "source"], additionalProperties: false },
  } : tool);
  const sweep = setInterval(() => {
    for (const peer of peers) if (!peer.active && !peer.streams && now() - peer.lastActivity >= (opts.idleMs ?? 300_000)) void closePeer(peer).catch(() => {});
  }, opts.sweepMs ?? 30_000);
  sweep.unref();
  async function closeRemote(peer: Peer) {
    if (peer.retiring) return peer.retiring;
    const previous = peer.remote; peer.remote = undefined; peer.currentClient = undefined;
    clearInterval(peer.keepalive);
    if (previous) {
      peer.retiring = previous.then(client => client.close()).catch(() => {}).then(() => { peer.retiring = undefined; });
      await peer.retiring;
    }
  }
  function closePeer(peer: Peer): Promise<void> {
    if (peer.closed) return peer.closePromise ?? Promise.resolve();
    peer.closed = true; peer.lifetime.abort();
    if (peer.id) sessions.delete(peer.id);
    peers.delete(peer);
    peer.closePromise = (async () => {
      try { await peer.server.close(); }
      finally { try { await peer.transport.close(); } finally { await closeRemote(peer); } }
    })();
    return peer.closePromise;
  }
  async function createPeer(): Promise<Peer> {
    const server = new Server(catalog.serverInfo, { capabilities: { tools: {}, logging: {} } });
    let peer: Peer;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: id => { peer.id = id; sessions.set(id, peer); },
      onsessionclosed: () => closePeer(peer),
    });
    peer = { server, transport, active: 0, retain: false, closed: false, lifetime: new AbortController(), notices: true, lastActivity: now(), streams: 0 };
    peers.add(peer);
    server.onclose = () => { void closePeer(peer).catch(() => {}); };
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
    server.setRequestHandler(SetLevelRequestSchema, request => {
      peer.notices = ["debug", "info", "notice"].includes(request.params.level); return {};
    });
    server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
      if (closing || peer.closed || extra.signal.aborted) throw new Error("HyperCrawl connection is closing");
      if (!names.has(request.params.name)) throw new Error("Unknown HyperCrawl tool");
      if (request.params.name === "hypercrawl_linkedin_read") {
        let target: string;
        try {
          const { url } = z.object({ url: z.string().optional() }).strict().parse(request.params.arguments ?? {});
          target = normalizeLinkedInReadUrl(url ?? "https://www.linkedin.com/feed/");
        } catch { return { isError: true, content: [{ type: "text", text: "Invalid LinkedIn read arguments or unsupported URL." }] }; }
        peer.active += 1;
        try {
          const page = LinkedInReadPageSchema.parse(await readPage(target, () => extra.signal.aborted || closing || peer.closed));
          if (normalizeLinkedInReadUrl(page.url) !== target) throw new Error("Collector navigation changed");
          const safe = { url: page.url, title: page.title, text: page.text, authenticated: page.authenticated, source: page.source,
            ...linkedInPageFields({ ...page, url: target }) };
          return { content: [{ type: "text", text: JSON.stringify(safe) }], structuredContent: safe };
        } catch (error) {
          if ((error as Error).message === "linkedin_local_sign_in_required") return { isError: true, content: [{ type: "text", text: LINKEDIN_LOGIN_SETUP }] };
          return { isError: true, content: [{ type: "text", text: "LinkedIn read failed. Keep Chrome signed in and Collector connected with LinkedIn page reads enabled; cookies are never replayed." }] };
        } finally { peer.active -= 1; peer.lastActivity = now(); }
      }
      peer.active += 1;
      // Status has no session state. All other tools conservatively retain their own engine.
      if (request.params.name !== "hypercrawl_status") peer.retain = true;
      let client: RemoteClient | undefined;
      try {
        await peer.retiring;
        if (peer.lifetime.signal.aborted) throw new Error("HyperCrawl peer is closing");
        if (!peer.remote) {
        const created = createRemote(peer.lifetime.signal).then(async remote => {
          if (peer.closed || peer.remote !== created) { await remote.close(); throw new Error("HyperCrawl peer closed during startup"); }
          peer.currentClient = remote;
          remote.onclose = () => {
            if (!peer.closed && peer.currentClient === remote) {
              peer.remote = undefined; peer.currentClient = undefined; peer.retain = false; clearInterval(peer.keepalive);
              if (peer.notices) void server.notification({ method: "notifications/message", params: { level: "notice", data: "The remote HyperCrawl session closed; open a new browser session if needed." } }).catch(() => {});
            }
          };
          // Preserve long calls under the existing SSH engine's idle guard.
          peer.keepalive = setInterval(() => { if (peer.active > 0) void remote.ping({ timeout: 5_000 }).catch(() => {}); }, 60_000);
          peer.keepalive.unref();
          return remote;
        });
        peer.remote = created;
        }
        client = await peer.remote;
        if (extra.signal.aborted || closing || peer.closed) throw new Error("HyperCrawl connection is closing");
        return CallToolResultSchema.parse(await client.callTool({ ...request.params, arguments: request.params.arguments ?? {} }, undefined, {
          signal: extra.signal, timeout: 2_147_483_647,
          onprogress: progress => {
            const progressToken = request.params._meta?.progressToken;
            if (progressToken !== undefined) void extra.sendNotification({ method: "notifications/progress", params: { ...progress, progressToken } }).catch(() => {});
          },
        }));
      } catch (error) {
        if (!client || (!client.transport && peer.active === 1)) await closeRemote(peer);
        if (error instanceof McpError && [ErrorCode.InvalidParams, ErrorCode.MethodNotFound].includes(error.code)) throw new McpError(error.code, "Remote HyperCrawl rejected the tool or its arguments (sensitive values omitted).");
        return { isError: true, content: [{ type: "text", text: "HyperCrawl remote request failed or its connection is unavailable. No automatic retry was performed." }] };
      } finally {
        peer.active -= 1; peer.lastActivity = now();
        if (!peer.active && !peer.retain) await closeRemote(peer);
      }
    });
    await server.connect(transport);
    return peer;
  }
  const fail = (res: ServerResponse, status: number, body: unknown) => {
    if (!res.writableEnded && !res.destroyed) { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); }
  };
  return {
    handle: async (req: IncomingMessage, res: ServerResponse, body: unknown) => {
      if (closing) { fail(res, 503, { error: "gateway_closing" }); return; }
      const id = req.headers["mcp-session-id"];
      let peer = typeof id === "string" ? sessions.get(id) : undefined;
      if (!peer && id === undefined && req.method === "POST" && (body as { method?: string })?.method === "initialize") {
        if (peers.size >= 128) { fail(res, 503, { error: "gateway_busy" }); return; }
        peer = await createPeer();
        try { await peer.transport.handleRequest(req, res, body); }
        finally { if (!peer.id) await closePeer(peer); }
        return;
      }
      if (!peer) { fail(res, 404, { error: "mcp_session_not_found" }); return; }
      peer.lastActivity = now();
      if (req.method === "GET") {
        peer.streams += 1;
        res.once("close", () => { peer!.streams -= 1; peer!.lastActivity = now(); });
      }
      await peer.transport.handleRequest(req, res, body);
    },
    stop: async () => {
      closing = true; clearInterval(sweep);
      const result = await Promise.allSettled([...peers].map(closePeer));
      if (result.some(r => r.status === "rejected")) throw new Error("MCP gateway cleanup failed");
    },
  };
}
