import { egressFetch } from "./egress.js";

export interface YoutubeCaptionFetchOpts {
  fetch?: typeof fetch;
  /** Preferred language codes, first match wins. Default: en variants then any. */
  langs?: string[];
  /** Overall deadline for the watch-page + timedtext fetches. */
  timeoutMs?: number;
}

export interface YoutubeCaptionResult {
  transcript: string;
  language?: string;
  source: "youtube_captions";
}

function stripTags(s: string): string {
  return s
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

/** Parse YouTube timedtext XML (srv3/xml) or VTT into plain transcript text. */
export function parseCaptionPayload(body: string): string {
  const trimmed = body.trim();
  if (!trimmed) return "";
  if (trimmed.includes("WEBVTT") || /^\d{2}:\d{2}/.test(trimmed)) {
    return trimmed
      .split(/\r?\n/)
      .filter((line) => {
        const t = line.trim();
        if (!t || t === "WEBVTT" || t.startsWith("NOTE")) return false;
        if (/^\d+$/.test(t)) return false;
        if (/-->/.test(t)) return false;
        return true;
      })
      .map(stripTags)
      .filter(Boolean)
      .join("\n");
  }
  // XML: <text start="…" dur="…">…</text>
  const texts: string[] = [];
  const re = /<text\b[^>]*>([\s\S]*?)<\/text>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(trimmed)) !== null) {
    const piece = stripTags(m[1] ?? "");
    if (piece) texts.push(piece);
  }
  return texts.join("\n");
}

function extractPlayerCaptions(html: string): Array<{ baseUrl: string; lang: string; kind?: string }> {
  const marker = "ytInitialPlayerResponse";
  const idx = html.indexOf(marker);
  if (idx < 0) return [];
  // Find the first `{` after the marker and brace-match a JSON object.
  const braceStart = html.indexOf("{", idx);
  if (braceStart < 0) return [];
  let depth = 0;
  let end = -1;
  for (let i = braceStart; i < html.length && i < braceStart + 2_000_000; i++) {
    const ch = html[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end < 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(html.slice(braceStart, end));
  } catch {
    return [];
  }
  const tracks =
    (parsed as {
      captions?: {
        playerCaptionsTracklistRenderer?: {
          captionTracks?: Array<{ baseUrl?: string; languageCode?: string; kind?: string }>;
        };
      };
    })?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
  return tracks
    .filter((t): t is { baseUrl: string; languageCode?: string; kind?: string } => Boolean(t.baseUrl))
    .map((t) => ({ baseUrl: t.baseUrl, lang: t.languageCode ?? "", kind: t.kind }));
}

/**
 * Fetch a YouTube video's captions when exposed on the watch page.
 * Prefers human tracks over ASR (`kind=asr`) and preferred languages.
 */
export async function fetchYouTubeCaptions(
  videoId: string,
  opts: YoutubeCaptionFetchOpts = {},
): Promise<YoutubeCaptionResult | null> {
  if (!/^[\w-]{6,}$/.test(videoId)) return null;
  const doFetch = opts.fetch ?? egressFetch;
  const timeoutMs = opts.timeoutMs ?? 8_000;
  const langs = opts.langs ?? ["en", "en-US", "en-GB"];
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
    const res = await doFetch(watchUrl, {
      signal: ctrl.signal,
      headers: {
        "user-agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "accept-language": "en-US,en;q=0.9",
      },
    });
    if (!res.ok) return null;
    const html = await res.text();
    const tracks = extractPlayerCaptions(html);
    if (tracks.length === 0) return null;

    const ranked = [...tracks].sort((a, b) => {
      const aAsr = a.kind === "asr" ? 1 : 0;
      const bAsr = b.kind === "asr" ? 1 : 0;
      if (aAsr !== bAsr) return aAsr - bAsr;
      const aLang = langs.findIndex((l) => a.lang.toLowerCase().startsWith(l.toLowerCase()));
      const bLang = langs.findIndex((l) => b.lang.toLowerCase().startsWith(l.toLowerCase()));
      const aRank = aLang === -1 ? 99 : aLang;
      const bRank = bLang === -1 ? 99 : bLang;
      return aRank - bRank;
    });

    for (const track of ranked.slice(0, 3)) {
      const capRes = await doFetch(track.baseUrl, { signal: ctrl.signal });
      if (!capRes.ok) continue;
      const body = await capRes.text();
      const transcript = parseCaptionPayload(body);
      if (transcript.length >= 20) {
        return { transcript, language: track.lang || undefined, source: "youtube_captions" };
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
