/**
 * Change-tracking baseline management: list, inspect and delete the per-stream
 * baselines that `hypercrawl_crawl_site track:true` stores. Every call reads the
 * CURRENT tenant (live getter) and deletes by the exact (tenant, stream) key.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CrawlSnapshotLike } from "./site-tools.js";

export interface TrackSummaryLike {
  streamKey: string;
  intent: "markdown" | "data";
  seedUrl: string;
  pageCount: number;
  updatedAt: Date;
}

export interface TrackToolDeps {
  /** Absent when the server runs without a database; every tool then fails loudly. */
  snapshots?: {
    list: (tenantId: string) => Promise<TrackSummaryLike[]>;
    load: (tenantId: string, streamKey: string) => Promise<CrawlSnapshotLike | null>;
    delete: (tenantId: string, streamKey: string) => Promise<number>;
  };
  tenantId: () => string;
}

/** Baselines up to this many pages come back whole; larger ones are truncated. */
export const TRACK_GET_PAGE_LIMIT = 100;

const text = (body: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(body, null, 2) }] });
const fail = (msg: string) => ({ isError: true, content: [{ type: "text" as const, text: msg }] });
const NO_DB = "Change tracking requires the database; this server is running without one.";
const stream = z.string().min(1).describe("Stream key, as shown by hypercrawl_track_list (the crawl's trackAs, or its default key).");

const summary = (s: TrackSummaryLike) => ({
  stream: s.streamKey,
  intent: s.intent,
  seedUrl: s.seedUrl,
  pageCount: s.pageCount,
  updatedAt: s.updatedAt.toISOString(),
});

export function registerTrackTools(server: McpServer, deps: TrackToolDeps): void {
  server.registerTool(
    "hypercrawl_track_list",
    {
      description: "List this tenant's change-tracking streams (from crawl_site track:true): seed URL, page count and last update, newest first.",
      inputSchema: {},
    },
    async () => {
      if (!deps.snapshots) return fail(NO_DB);
      const streams = (await deps.snapshots.list(deps.tenantId())).map(summary);
      return text({ count: streams.length, streams });
    },
  );

  server.registerTool(
    "hypercrawl_track_get",
    {
      description:
        `Show one change-tracking stream's baseline: seed URL, intent, page count, last update and its {url: hash} map ` +
        `(first ${TRACK_GET_PAGE_LIMIT} URLs when larger; truncated is then true). Fails when the stream does not exist.`,
      inputSchema: { stream },
    },
    async ({ stream: key }) => {
      if (!deps.snapshots) return fail(NO_DB);
      const snap = await deps.snapshots.load(deps.tenantId(), key);
      if (!snap) return fail(`Tracking stream ${key} not found.`);
      const entries = Object.entries(snap.hashes);
      return text({
        ...summary({ ...snap, pageCount: entries.length, updatedAt: snap.updatedAt ?? new Date(0) }),
        truncated: entries.length > TRACK_GET_PAGE_LIMIT,
        pages: Object.fromEntries(entries.slice(0, TRACK_GET_PAGE_LIMIT)),
      });
    },
  );

  server.registerTool(
    "hypercrawl_track_delete",
    {
      description: "Delete one change-tracking stream's baseline. The next track:true crawl of it starts fresh. Fails when the stream does not exist.",
      inputSchema: { stream },
    },
    async ({ stream: key }) => {
      if (!deps.snapshots) return fail(NO_DB);
      const removed = await deps.snapshots.delete(deps.tenantId(), key);
      if (removed === 0) return fail(`Tracking stream ${key} not found; nothing deleted.`);
      return text({ stream: key, deleted: true });
    },
  );
}
