import * as cheerio from "cheerio";

// The extract pipeline (markdown.ts) deletes <script> tags and scrapes the visible
// DOM. This layer does the opposite: it parses <script> blobs to recover the
// structured data BEHIND the rendered page — the same payloads frameworks ship to
// hydrate the client — with zero DOM scraping and usually zero extra network calls.

export interface EmbeddedDataRecord {
  source: string;
  data: unknown;
}

export function extractEmbeddedData(html: string): EmbeddedDataRecord[] {
  const $ = cheerio.load(html);
  const records: EmbeddedDataRecord[] = [];

  // 1. Next.js: <script id="__NEXT_DATA__" type="application/json">
  $("script#__NEXT_DATA__").each((_, el) => {
    pushParsed(records, "__NEXT_DATA__", $(el).text());
  });

  // 2. JSON-LD: <script type="application/ld+json"> (one record each, may repeat)
  $('script[type="application/ld+json"]').each((_, el) => {
    pushParsed(records, "json-ld", $(el).text());
  });

  // Inline assignments + RSC chunks live inside ordinary (often untyped) scripts.
  const rscChunks: string[] = [];
  $("script").each((_, el) => {
    const body = $(el).text();
    if (!body) return;

    // 3. window.__APOLLO_STATE__ = {...};
    tryAssignment(records, body, "window.__APOLLO_STATE__", "__APOLLO_STATE__");
    // 4. window.__NUXT__ = {...};  (skip IIFE / non-literal forms via JSON.parse)
    tryAssignment(records, body, "window.__NUXT__", "__NUXT__");
    // 5. __remixContext = {...};
    tryAssignment(records, body, "__remixContext", "__remixContext");

    // 6. RSC stream: self.__next_f.push([1,"...chunk..."]) — surface raw chunks.
    collectRscChunks(body, rscChunks);
  });

  if (rscChunks.length > 0) {
    records.push({ source: "rsc", data: rscChunks });
  }

  // 7. Generic <script type="application/json"> not already captured as __NEXT_DATA__.
  $('script[type="application/json"]').each((_, el) => {
    if ((el as { attribs?: Record<string, string> }).attribs?.id === "__NEXT_DATA__") return;
    pushParsed(records, "inline-json", $(el).text());
  });

  return records;
}

// Parse a raw blob and push a record only if it is clean JSON; never throw.
function pushParsed(records: EmbeddedDataRecord[], source: string, raw: string): void {
  const text = raw.trim();
  if (!text) return;
  try {
    records.push({ source, data: JSON.parse(text) });
  } catch {
    // Not parseable JSON — skip silently.
  }
}

// Find `<lhs> = <object-or-array> ;` and parse the balanced literal after the "=".
function tryAssignment(
  records: EmbeddedDataRecord[],
  body: string,
  lhs: string,
  source: string,
): void {
  const idx = body.indexOf(lhs);
  if (idx === -1) return;

  // Step over the "=" (allowing whitespace) following the LHS.
  let i = idx + lhs.length;
  while (i < body.length && /\s/.test(body[i] ?? "")) i++;
  if (body[i] !== "=") return;
  i++;
  while (i < body.length && /\s/.test(body[i] ?? "")) i++;

  const literal = sliceBalanced(body, i);
  if (literal === null) return;
  pushParsed(records, source, literal);
}

// From position `start`, return the balanced {...} / [...] literal, brace-matched
// and string-aware (so braces inside strings don't break the count). Returns null
// if the char at `start` isn't an object/array opener (e.g. an IIFE `(function...`).
function sliceBalanced(body: string, start: number): string | null {
  const open = body[start];
  if (open !== "{" && open !== "[") return null;
  const close = open === "{" ? "}" : "]";

  let depth = 0;
  let inString = false;
  let quote = "";
  for (let i = start; i < body.length; i++) {
    const ch = body[i];
    if (inString) {
      if (ch === "\\") {
        i++; // skip the escaped char
        continue;
      }
      if (ch === quote) inString = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = true;
      quote = ch;
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return body.slice(start, i + 1);
    }
  }
  return null;
}

// Collect the string chunk from each self.__next_f.push([N,"...chunk..."]) call.
// We do not decode the RSC payload — just surface the raw (still JS-escaped) chunks.
function collectRscChunks(body: string, out: string[]): void {
  const marker = "self.__next_f.push(";
  let from = 0;
  for (;;) {
    const idx = body.indexOf(marker, from);
    if (idx === -1) return;
    from = idx + marker.length;

    const arr = sliceBalanced(body, from);
    if (arr === null) continue;
    try {
      const parsed = JSON.parse(arr) as unknown;
      // RSC pushes are [type, chunkString]; only the string payloads are useful.
      if (Array.isArray(parsed) && typeof parsed[1] === "string") {
        out.push(parsed[1]);
      }
    } catch {
      // Malformed push — skip.
    }
  }
}
