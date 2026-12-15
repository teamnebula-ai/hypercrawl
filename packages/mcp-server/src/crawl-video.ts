import {
  enrichCrawlVideo,
  hasVideoPlayer,
  crawlHasUsableContent,
  htmlToMarkdown,
  withDrivablePage,
  playwrightVideoFramePage,
  type CrawlVideoEnrichment,
  type EnrichCrawlVideoOpts,
} from "@hypercrawl/core";

export type CrawlVideoContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: "image/png" };

export interface CrawlWithVideoResult {
  markdown: string;
  html: string;
  video?: CrawlVideoEnrichment;
  /** True when markdown or video enrichment yields usable content. */
  usable: boolean;
}

/**
 * Open a short-lived browser page for video frame capture.
 * Navigates to `url` then adapts Playwright to VideoFramePage.
 *
 * `signal`: the caller has stopped waiting. A browser that comes up after it is aborted is closed
 * at once (nobody else would close it) and the call rejects. `timeoutMs` caps the navigation.
 */
export async function openVideoFramePage(
  url: string,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<{ page: ReturnType<typeof playwrightVideoFramePage>; close: () => Promise<void> }> {
  const drivable = await withDrivablePage({});
  if (opts.signal?.aborted) {
    await drivable.close().catch(() => undefined);
    throw new Error("video frame page aborted: the caller stopped waiting");
  }
  try {
    const timeout = Math.max(1, Math.min(15_000, opts.timeoutMs ?? 15_000));
    await drivable.page.goto(url, { waitUntil: "domcontentloaded", timeout });
  } catch {
    // Still try frames on whatever landed (player may be partially up).
  }
  return {
    page: playwrightVideoFramePage(drivable.page as Parameters<typeof playwrightVideoFramePage>[0]),
    close: () => drivable.close(),
  };
}

/**
 * Enrich a fetched crawl HTML document when a YouTube / HTML5 player is present.
 */
export async function crawlWithVideoEnrichment(
  html: string,
  url: string,
  opts: Omit<EnrichCrawlVideoOpts, "openFramePage"> & {
    openFramePage?: EnrichCrawlVideoOpts["openFramePage"];
    /** When false, skip opening a browser for frames (tests / constrained hosts). */
    allowFrames?: boolean;
    /**
     * The page deadline (epoch ms). Enrichment gets only the time left before it, so a slow or
     * hanging player cannot hold the crawl past its page budget. Null or absent: no page clock.
     */
    deadlineAt?: number | null;
  } = {},
): Promise<CrawlWithVideoResult> {
  const markdown = htmlToMarkdown(html);
  if (!hasVideoPlayer(html, url)) {
    return { markdown, html, usable: crawlHasUsableContent(markdown, null) };
  }

  const allowFrames = opts.allowFrames !== false;
  const timeoutMs = opts.deadlineAt == null
    ? opts.timeoutMs
    : Math.max(0, Math.min(opts.timeoutMs ?? 15_000, opts.deadlineAt - Date.now()));
  const pack = await enrichCrawlVideo(html, url, {
    fetch: opts.fetch,
    timeoutMs,
    maxFrames: opts.maxFrames,
    openFramePage: allowFrames ? (opts.openFramePage ?? openVideoFramePage) : undefined,
  });

  if (!pack) {
    return { markdown, html, usable: crawlHasUsableContent(markdown, null) };
  }

  // Strip bulky base64 from the structured field when returning over REST? Keep
  // frames — design asks for frames[] on the crawl response. MCP uses image blocks.
  const enrichedMd = pack.markdownSuffix(markdown);
  return {
    markdown: enrichedMd,
    html,
    video: pack.enrichment,
    usable: crawlHasUsableContent(markdown, pack.enrichment) || crawlHasUsableContent(enrichedMd, pack.enrichment),
  };
}

/** Build MCP content blocks: markdown text + optional frame images. */
export function videoCrawlContentBlocks(result: CrawlWithVideoResult): CrawlVideoContentBlock[] {
  const blocks: CrawlVideoContentBlock[] = [{ type: "text", text: result.markdown }];
  for (const frame of result.video?.frames ?? []) {
    blocks.push({ type: "image", data: frame.base64, mimeType: "image/png" });
  }
  return blocks;
}
