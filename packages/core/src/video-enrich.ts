import { detectVideos, type DetectedVideo } from "./video-detect.js";
import { fetchYouTubeCaptions } from "./youtube-captions.js";
import { fetchHtml5Captions } from "./html5-captions.js";
import { captureVideoFrames, type VideoFrame, type VideoFramePage } from "./video-frames.js";

export interface CrawlVideoEnrichment {
  kind: "youtube" | "html5";
  videoUrl?: string;
  transcript?: string;
  transcriptSource?: "youtube_captions" | "vtt" | "none";
  frames?: VideoFrame[];
  frameCount: number;
  reason?: string;
}

export interface EnrichCrawlVideoOpts {
  fetch?: typeof fetch;
  /**
   * Open a page for frame capture when transcripts are missing. `signal` is aborted when the
   * enrichment runs out of time: a page that opens after that should be closed at once.
   * `timeoutMs` is the time left when the page is asked for.
   */
  openFramePage?: (
    url: string,
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ) => Promise<{ page: VideoFramePage; close: () => Promise<void> }>;
  /** Wall clock for the whole enrichment (transcript + frames). */
  timeoutMs?: number;
  maxFrames?: number;
}

function appendTranscriptMarkdown(markdown: string, transcript: string): string {
  const block = `\n\n## Video transcript\n\n${transcript.trim()}\n`;
  return markdown.trimEnd() + block;
}

function appendFramesNote(markdown: string, count: number): string {
  if (count <= 0) return markdown;
  return (
    markdown.trimEnd() +
    `\n\n## Video frames\n\n${count} frame(s) attached as images (not embedded in this markdown).\n`
  );
}

/**
 * When a clear YouTube or HTML5 player is present, prefer captions/transcript;
 * otherwise capture up to 6 frames. Returns null when no player is detected.
 */
export async function enrichCrawlVideo(
  html: string,
  pageUrl: string,
  opts: EnrichCrawlVideoOpts = {},
): Promise<{ enrichment: CrawlVideoEnrichment; markdownSuffix: (md: string) => string } | null> {
  const detected = detectVideos(html, pageUrl);
  if (detected.length === 0) return null;

  const primary: DetectedVideo = detected[0]!;
  const deadline = Date.now() + (opts.timeoutMs ?? 15_000);
  const remaining = () => Math.max(0, deadline - Date.now());

  let transcript: string | undefined;
  let transcriptSource: CrawlVideoEnrichment["transcriptSource"] = "none";

  if (primary.kind === "youtube" && primary.youtubeId && remaining() > 500) {
    const cap = await fetchYouTubeCaptions(primary.youtubeId, {
      fetch: opts.fetch,
      timeoutMs: Math.min(8_000, remaining()),
    });
    if (cap?.transcript) {
      transcript = cap.transcript;
      transcriptSource = "youtube_captions";
    }
  } else if (primary.kind === "html5" && remaining() > 500) {
    const cap = await fetchHtml5Captions(html, pageUrl, {
      fetch: opts.fetch,
      timeoutMs: Math.min(5_000, remaining()),
    });
    if (cap?.transcript) {
      transcript = cap.transcript;
      transcriptSource = "vtt";
    }
  }

  let frames: VideoFrame[] = [];
  let reason: string | undefined;

  if (transcript && transcript.trim().length >= 20) {
    reason = "transcript";
  } else if (opts.openFramePage && remaining() > 1_000) {
    // Frames run on a page the site controls, so every await here can hang: opening the page,
    // reading the player, each screenshot. The whole step is raced against the time left and the
    // page is closed when time runs out; the frames taken by then are kept.
    const taken: VideoFrame[] = [];
    const targetUrl = primary.kind === "youtube" && primary.videoUrl ? primary.videoUrl : pageUrl;
    let opening: Promise<{ page: VideoFramePage; close: () => Promise<void> }> | undefined;
    const abort = new AbortController();
    const capture = (async () => {
      opening = opts.openFramePage!(targetUrl, { signal: abort.signal, timeoutMs: remaining() });
      const handle = await opening;
      try {
        await captureVideoFrames(handle.page, {
          maxFrames: opts.maxFrames ?? 6,
          selector: primary.kind === "html5" ? primary.selector ?? "video" : undefined,
          deadlineAt: deadline,
          onFrame: (f) => taken.push(f),
        });
      } finally {
        await handle.close().catch(() => undefined);
      }
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outOfTime = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), remaining());
    });
    try {
      const raced = await Promise.race([capture.then(() => "done" as const), outOfTime]);
      frames = [...taken];
      if (raced === "timeout") {
        // Tell the opener we have gone (it closes a page that arrives late), and close the page
        // whenever it opens, so a capture still waiting on it stops too.
        abort.abort(new Error("video enrichment out of time"));
        capture.catch(() => undefined);
        opening?.then((h) => h.close()).catch(() => undefined);
        reason = frames.length > 0 ? "frames_partial_timeout" : "frames_timeout";
      } else {
        reason = frames.length > 0 ? "frames" : "no_transcript_no_frames";
      }
    } catch (err) {
      frames = [...taken];
      reason = err instanceof Error ? `frames_failed:${err.message.slice(0, 120)}` : "frames_failed";
    } finally {
      clearTimeout(timer);
    }
  } else {
    reason = transcriptSource === "none" ? "no_transcript_no_frame_capture" : "transcript_short";
  }

  const enrichment: CrawlVideoEnrichment = {
    kind: primary.kind,
    videoUrl: primary.videoUrl,
    ...(transcript ? { transcript } : {}),
    transcriptSource,
    ...(frames.length > 0 ? { frames } : {}),
    frameCount: frames.length,
    reason,
  };

  const markdownSuffix = (md: string) => {
    let out = md;
    if (transcript && transcript.trim().length >= 20) out = appendTranscriptMarkdown(out, transcript);
    else if (frames.length > 0) out = appendFramesNote(out, frames.length);
    return out;
  };

  return { enrichment, markdownSuffix };
}

/**
 * Crawl success when normal markdown is usable OR video enrichment produced
 * a transcript or at least one frame.
 */
export function crawlHasUsableContent(markdown: string, video?: CrawlVideoEnrichment | null): boolean {
  if (markdown.trim().length > 0) return true;
  if (!video) return false;
  if (video.transcript && video.transcript.trim().length >= 20) return true;
  return (video.frameCount ?? 0) > 0;
}
