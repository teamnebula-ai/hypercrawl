/**
 * hypercrawl_crawl_snapshot: hypercrawl_read format=snapshot (HYPERCRAWL_SNAPSHOT=1,
 * experimental). Registered only with the flag on.
 *
 * Climbs the markdown read's ladder: fetch first (a plain GET that reads as a real page is
 * served, its snapshot taken from the fetched HTML: core fetchStaticSnapshot), else the
 * render rungs (direct, residential proxy, unblocker; buildServerDeps' fetchSnapshot), with
 * the winning render's own aria tree. Returns the AI-mode aria snapshot as compact text:
 * one line per node, `@eN` refs on controls, headings and body text as text lines
 * (renderSnapshot in @hypercrawl/browser). Blocked pages are refused exactly as the markdown
 * read refuses them (classifyCrawlBody): a CAPTCHA page is never returned as content.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { INTERACTIVE_MAX_LINES, renderSnapshot } from "@hypercrawl/browser";
import {
  FETCH_FIRST_MIN_TEXT_CHARS, fetchFirst, fetchFirstEnabled, fetchRenderedSnapshot, htmlToMarkdown, mainTextChars, pageDeadlineAt,
  type FetchedDoc,
} from "@hypercrawl/core";
import { egressUrl } from "./egress-url.js";

export interface SnapshotFetchResult {
  html: string;
  finalUrl: string;
  /** Raw AI-mode aria snapshot YAML. */
  aria: string;
  title?: string;
  /** HTTP status of the final document, when the render reported one. */
  status?: number;
  /** The escalation ladder's verdict that every rung it tried looked blocked, when it ran one. */
  blocked?: boolean;
}

export type SnapshotFetcher = (
  url: string,
  opts: { waitUntil?: "load" | "domcontentloaded" | "networkidle"; headless?: boolean; deadlineAt?: number | null },
) => Promise<SnapshotFetchResult>;

/** Default line cap of a snapshot read. */
export const SNAPSHOT_READ_MAX_LINES = 400;

/** The default fetcher: one render through core's capture path. */
export const defaultSnapshotFetcher: SnapshotFetcher = async (url, o) => {
  const timeLeft = o.deadlineAt ? Math.max(1000, o.deadlineAt - Date.now()) : undefined;
  let status: number | undefined;
  const snap = await fetchRenderedSnapshot(url, {
    ...(o.waitUntil ? { waitUntil: o.waitUntil } : {}),
    ...(o.headless !== undefined ? { headless: o.headless } : {}),
    ...(timeLeft !== undefined ? { timeoutMs: Math.min(30_000, timeLeft) } : {}),
    onDocumentStatus: (s) => { status = s; },
  });
  return status === undefined ? snap : { ...snap, status };
};

/** Fetch first for snapshot reads: the markdown read's plain GET, and a snapshot of its HTML. */
export interface SnapshotFetchFirst {
  fetchPlain: (url: string, opts?: { deadlineAt?: number | null }) => Promise<FetchedDoc>;
  snapshotFromHtml: SnapshotFromHtml;
  /** The markdown read's rule: no platform route, no residential-only host, no stored login. */
  eligible: (url: string) => Promise<boolean>;
}

/** An aria snapshot of HTML fetched without a browser; styles:false drops the page's CSS. */
export type SnapshotFromHtml = (url: string, html: string, opts?: { styles?: boolean }) => Promise<{ aria: string; title: string }>;

const err = (body: Record<string, unknown>) => ({ isError: true as const, content: [{ type: "text" as const, text: JSON.stringify(body) }] });

export function registerSnapshotRead(
  server: McpServer,
  deps: {
    fetchSnapshot?: SnapshotFetcher;
    fetchFirst?: SnapshotFetchFirst;
    /** Retries an empty tree over real HTML without the page's CSS (content hidden until scripts run). */
    snapshotFromHtml?: SnapshotFromHtml;
    recordOk?: (host: string) => Promise<unknown>;
  },
): void {
  const fetchSnapshot = deps.fetchSnapshot ?? defaultSnapshotFetcher;
  server.registerTool(
    "hypercrawl_crawl_snapshot",
    {
      description:
        "Experimental (HYPERCRAWL_SNAPSHOT): render a URL and return a compact accessibility tree: one line per " +
        "node, @eN refs on interactive elements, headings and body text as text lines, wrappers collapsed. " +
        "Returns a snapshotId. Challenge and blocked pages are refused like the markdown read.",
      inputSchema: {
        url: egressUrl(),
        waitUntil: z.enum(["load", "domcontentloaded", "networkidle"]).optional(),
        headless: z.boolean().optional(),
        maxLines: z.number().int().min(1).max(5000).optional(),
        fetchFirst: z.boolean().optional(),
        interactive: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ url, waitUntil, headless, maxLines, fetchFirst: fetchFirstArg, interactive }) => {
      const { classifyCrawlBody, classifyCrawlError, fetchCrawlPage } = await import("./site-tools.js");
      const deadlineAt = pageDeadlineAt(undefined);
      // Fetch first, as the markdown read does: only without a wait strategy or a headless
      // choice (those drive a render), and only for pages the markdown read would fetch.
      let fetchFirstReason = "skipped";
      const ff = deps.fetchFirst;
      if (ff && !waitUntil && headless === undefined && await ff.eligible(url)) {
        const r = await fetchFirst(url, { fetch: (u) => ff.fetchPlain(u, { deadlineAt }) }, {
          enabled: fetchFirstArg !== false && fetchFirstEnabled(process.env),
          reject: (h, status) => classifyCrawlBody(h, { rendered: false, url, status })?.code ?? null,
        });
        if (r.via === "fetch") {
          try {
            const s = await ff.snapshotFromHtml(url, r.html);
            const out = await respond({ html: r.html, finalUrl: url, aria: s.aria, title: s.title }, "fetch") ??
              await unstyled({ html: r.html, finalUrl: url, aria: s.aria, title: s.title }, "fetch");
            if (out) return out;
            fetchFirstReason = "snapshot-empty";
          } catch {
            fetchFirstReason = "snapshot-error";
          }
        } else {
          fetchFirstReason = r.reason;
        }
      }
      // Same empty-shell retry as the markdown read (one `load` re-render of a bare shell).
      let page: SnapshotFetchResult;
      try {
        page = await fetchCrawlPage(
          (u, o) => fetchSnapshot(u, { ...(o?.waitUntil ? { waitUntil: o.waitUntil } : {}), ...(headless !== undefined ? { headless } : {}), deadlineAt: o?.deadlineAt ?? deadlineAt }),
          url,
          { ...(waitUntil ? { waitUntil } : {}), deadlineAt },
        );
      } catch (e) {
        return err({ url, blocked: true, ...classifyCrawlError(e) });
      }
      const html = page.html;
      // Same page-state check as the markdown read, with the document's HTTP status.
      const problem = classifyCrawlBody(html, {
        url,
        rendered: true,
        ...(page.status !== undefined ? { status: page.status } : {}),
        ...(page.blocked !== undefined ? { blocked: page.blocked } : {}),
      });
      if (problem) return err({ url, blocked: true, ...problem });
      return (await respond(page, "render")) ??
        (mainTextChars(htmlToMarkdown(html)) >= FETCH_FIRST_MIN_TEXT_CHARS ? await unstyled(page, "render") : undefined) ??
        err({ url, blocked: true, code: "EMPTY", retryable: false, error: "the rendered page has no accessible content" });

      /**
       * An empty tree over HTML that reads as a real page: the content is there but the page's
       * CSS hides it until its scripts run. Snapshot that HTML without its styles.
       */
      async function unstyled(page: SnapshotFetchResult, via: "fetch" | "render") {
        const from = deps.snapshotFromHtml ?? deps.fetchFirst?.snapshotFromHtml;
        if (!from) return undefined;
        try {
          const s = await from(url, page.html, { styles: false });
          return await respond({ ...page, aria: s.aria, title: page.title || s.title }, via, "ignored");
        } catch {
          return undefined;
        }
      }

      /** The snapshot result, or undefined when the page has no accessible content. */
      async function respond(page: SnapshotFetchResult, via: "fetch" | "render", styles?: "ignored") {
        const snap = renderSnapshot(page.aria, {
          maxLines: maxLines ?? (interactive ? INTERACTIVE_MAX_LINES : SNAPSHOT_READ_MAX_LINES),
          ...(interactive ? { interactive: true } : {}),
        });
        if (!snap.text.trim()) return undefined;
        try {
          await deps.recordOk?.(new URL(url).hostname);
        } catch {
          /* stats never fail a read */
        }
        const snapshotId = `r${createHash("sha1").update(`${page.finalUrl}\n${snap.text}`).digest("hex").slice(0, 10)}`;
        const header = `snapshotId: ${snapshotId} · ${page.finalUrl} · ${snap.lines} lines${snap.truncated ? ` of ${snap.totalLines}` : ""} · ${snap.elements.length} refs`;
        const title = page.title ? `title: ${page.title}\n` : "";
        return {
          content: [{ type: "text" as const, text: `${header}\n${title}${snap.text}` }],
          _meta: {
            via, snapshotId, ...(interactive ? { interactive: true } : {}), lines: snap.lines, totalLines: snap.totalLines, truncated: snap.truncated, refs: snap.elements.length,
            ...(via === "render" ? { fetchFirst: fetchFirstReason } : {}),
            ...(styles ? { styles } : {}),
          },
        };
      }
    },
  );
}
