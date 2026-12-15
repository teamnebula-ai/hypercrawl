import { egressFetch } from "./egress.js";
import * as cheerio from "./cheerio.js";
import { parseCaptionPayload } from "./youtube-captions.js";

export interface Html5CaptionFetchOpts {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Pull WebVTT / track text referenced by <track kind="captions|subtitles"> on the page.
 * Same-document tracks with inline content are not common; we fetch http(s) src URLs.
 */
export async function fetchHtml5Captions(
  html: string,
  pageUrl: string,
  opts: Html5CaptionFetchOpts = {},
): Promise<{ transcript: string; source: "vtt" } | null> {
  const $ = cheerio.load(html);
  const srcs: string[] = [];
  $("track").each((_, el) => {
    const kind = (($(el).attr("kind") || "subtitles") + "").toLowerCase();
    if (kind !== "captions" && kind !== "subtitles") return;
    const src = ($(el).attr("src") || "").trim();
    if (!src) return;
    try {
      const abs = new URL(src, pageUrl);
      if (abs.protocol === "http:" || abs.protocol === "https:") srcs.push(abs.href);
    } catch {
      /* skip */
    }
  });
  if (srcs.length === 0) return null;

  const doFetch = opts.fetch ?? egressFetch;
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    for (const src of srcs.slice(0, 3)) {
      try {
        const res = await doFetch(src, { signal: ctrl.signal });
        if (!res.ok) continue;
        const transcript = parseCaptionPayload(await res.text());
        if (transcript.length >= 20) return { transcript, source: "vtt" };
      } catch {
        /* try next */
      }
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}
