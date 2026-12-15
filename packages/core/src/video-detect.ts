import * as cheerio from "./cheerio.js";

export type DetectedVideoKind = "youtube" | "html5";

export interface DetectedVideo {
  kind: DetectedVideoKind;
  /** Canonical watch URL or media URL when known. */
  videoUrl?: string;
  /** YouTube video id when kind is youtube. */
  youtubeId?: string;
  /** CSS selector hint for HTML5 <video> (best-effort). */
  selector?: string;
}

const YT_HOST =
  /^(?:www\.|m\.|music\.)?(?:youtube\.com|youtube-nocookie\.com|youtu\.be)$/i;

/**
 * Extract a YouTube video id from a URL (watch, embed, shorts, youtu.be).
 * Returns null when the URL is not a YouTube video URL.
 */
export function youtubeIdFromUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (!YT_HOST.test(u.hostname)) return null;
  if (u.hostname.replace(/^www\./i, "").toLowerCase() === "youtu.be") {
    const id = u.pathname.split("/").filter(Boolean)[0];
    return id && /^[\w-]{6,}$/.test(id) ? id : null;
  }
  const v = u.searchParams.get("v");
  if (v && /^[\w-]{6,}$/.test(v)) return v;
  const parts = u.pathname.split("/").filter(Boolean);
  const embedIdx = parts.findIndex((p) => p === "embed" || p === "shorts" || p === "live" || p === "v");
  if (embedIdx >= 0 && parts[embedIdx + 1] && /^[\w-]{6,}$/.test(parts[embedIdx + 1]!)) {
    return parts[embedIdx + 1]!;
  }
  return null;
}

function youtubeWatchUrl(id: string): string {
  return `https://www.youtube.com/watch?v=${id}`;
}

/**
 * Detect clear YouTube embeds/links and HTML5 <video> players on a page.
 * Dedupes by youtube id / media URL. Does not fetch anything.
 */
export function detectVideos(html: string, pageUrl: string): DetectedVideo[] {
  const out: DetectedVideo[] = [];
  const seenYt = new Set<string>();
  const seenMedia = new Set<string>();

  const pushYt = (id: string) => {
    if (seenYt.has(id)) return;
    seenYt.add(id);
    out.push({ kind: "youtube", youtubeId: id, videoUrl: youtubeWatchUrl(id) });
  };

  const pageYt = youtubeIdFromUrl(pageUrl);
  if (pageYt) pushYt(pageYt);

  const $ = cheerio.load(html);
  $("iframe[src], iframe[data-src]").each((_, el) => {
    const src = ($(el).attr("src") || $(el).attr("data-src") || "").trim();
    if (!src) return;
    try {
      const abs = new URL(src, pageUrl).href;
      const id = youtubeIdFromUrl(abs);
      if (id) pushYt(id);
    } catch {
      /* ignore bad urls */
    }
  });

  // ytplayer config / classic embed URLs in inline scripts (bounded scan)
  const ytIdRe = /(?:youtube(?:-nocookie)?\.com\/(?:embed|shorts|watch\?v=)|youtu\.be\/)([\w-]{6,})/g;
  let m: RegExpExecArray | null;
  const scan = html.length > 500_000 ? html.slice(0, 500_000) : html;
  while ((m = ytIdRe.exec(scan)) !== null) {
    if (m[1]) pushYt(m[1]);
  }

  $("video").each((i, el) => {
    const video = $(el);
    let media: string | undefined;
    const own = (video.attr("src") || "").trim();
    if (own) {
      try {
        media = new URL(own, pageUrl).href;
      } catch {
        media = own;
      }
    }
    if (!media) {
      video.find("source[src]").each((_, srcEl) => {
        if (media) return;
        const s = ($(srcEl).attr("src") || "").trim();
        if (!s) return;
        try {
          media = new URL(s, pageUrl).href;
        } catch {
          media = s;
        }
      });
    }
    const key = media || `html5:#${i}`;
    if (seenMedia.has(key)) return;
    seenMedia.add(key);
    out.push({
      kind: "html5",
      videoUrl: media,
      selector: `video:nth-of-type(${i + 1})`,
    });
  });

  return out;
}

/** True when the page clearly presents a YouTube or HTML5 video player. */
export function hasVideoPlayer(html: string, pageUrl: string): boolean {
  return detectVideos(html, pageUrl).length > 0;
}
