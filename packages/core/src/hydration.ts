import * as cheerio from "./cheerio.js";

// The extract pipeline (markdown.ts) deletes <script> tags and scrapes the visible
// DOM. This layer does the opposite: it parses <script> blobs to recover the
// structured data BEHIND the rendered page — the same payloads frameworks ship to
// hydrate the client — with zero DOM scraping and usually zero extra network calls.

export interface EmbeddedDataRecord {
  source: string;
  data: unknown;
}

export interface ExtractEmbeddedOptions {
  // When true, RSC chunks are also reassembled and parsed into structured rows
  // and surfaced as an extra `rsc-decoded` record (the raw `rsc` record is kept).
  decodeRsc?: boolean;
  // When true, a captured `__APOLLO_STATE__` flat cache is also denormalized by
  // resolving its `{ __ref }` pointers, surfaced as an extra
  // `__APOLLO_STATE__-normalized` record (the raw flat record is kept).
  normalizeApollo?: boolean;
}

// One decoded row of a React Server Components (Flight) stream.
export interface RscRow {
  // The row id (hex string as it appears in the stream, e.g. "1", "a").
  id: string;
  // Single-letter Flight type tag when present (e.g. "I" module, "H" hint,
  // "T" text, "E" error). Absent for plain JSON model rows.
  tag?: string;
  // Parsed JSON value, the decoded text for a `T` row, or the raw payload
  // string when the row is not parseable as JSON (e.g. a `$L9` reference).
  value: unknown;
}

export function extractEmbeddedData(
  html: string,
  options: ExtractEmbeddedOptions = {},
): EmbeddedDataRecord[] {
  const $ = cheerio.load(html);
  const records: EmbeddedDataRecord[] = [];

  // 1. Next.js: <script id="__NEXT_DATA__" type="application/json">
  $("script#__NEXT_DATA__").each((_, el) => {
    pushParsed(records, "__NEXT_DATA__", $(el).text());
  });

  // 2. JSON-LD: <script type="application/ld+json"> (one record each, may repeat)
  // CMSs often write the page title into JSON-LD already HTML-escaped ("Styling &lt;audio&gt;",
  // "Phaethon&#039;s Brood"); the record carries the decoded text the page shows.
  $('script[type="application/ld+json"]').each((_, el) => {
    const data = parseLenientJson($(el).text());
    if (data !== undefined) records.push({ source: "json-ld", data: decodeJsonLdEntities(data) });
  });

  // Inline assignments + RSC chunks live inside ordinary (often untyped) scripts.
  const rscChunks: string[] = [];
  const seenWindowNames = new Set<string>();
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

    // 6b. Any other `window.<name> = {...}` state global (window.__INITIAL_STATE__,
    // window.__appData, window.<app> = { STATE_FROM_SERVER: ... }), analytics excluded.
    collectWindowState(records, body, seenWindowNames);
  });

  if (rscChunks.length > 0) {
    records.push({ source: "rsc", data: rscChunks });
    if (options.decodeRsc) {
      records.push({ source: "rsc-decoded", data: decodeRscChunks(rscChunks) });
    }
  }

  // Denormalize the Apollo flat cache on request (additive, raw record kept).
  if (options.normalizeApollo) {
    const apollo = records.find((r) => r.source === "__APOLLO_STATE__");
    if (apollo && apollo.data !== null && typeof apollo.data === "object") {
      records.push({
        source: "__APOLLO_STATE__-normalized",
        data: normalizeApolloState(apollo.data as Record<string, unknown>),
      });
    }
  }

  // 7. Generic <script type="application/json"> not already captured as __NEXT_DATA__.
  $('script[type="application/json"]').each((_, el) => {
    if ((el as { attribs?: Record<string, string> }).attribs?.id === "__NEXT_DATA__") return;
    pushParsed(records, "inline-json", $(el).text());
  });

  return records;
}

/** A complete HTML character reference: `&#39;`, `&#x263A;`, `&lt;`, `&eacute;` (semicolon required). */
const ENTITY_REF = /&(?:#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/g;
const entityCache = new Map<string, string>();

/** Decode one complete character reference the way an HTML parser would; unknown names stay as written. */
function decodeEntityRef(ref: string): string {
  let out = entityCache.get(ref);
  if (out === undefined) {
    out = cheerio.load(`<p>${ref}</p>`, null, false)("p").text();
    if (entityCache.size < 4096) entityCache.set(ref, out);
  }
  return out;
}

/**
 * Every string value (and key-preserving structure) of a JSON-LD record, with complete HTML
 * character references decoded. Text without one, including a bare `&` or an unterminated
 * `&lt`, is returned exactly as written.
 */
export function decodeJsonLdEntities(v: unknown, depth = 0): unknown {
  if (typeof v === "string") return v.includes("&") ? v.replace(ENTITY_REF, decodeEntityRef) : v;
  if (depth > 64 || v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((x) => decodeJsonLdEntities(x, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    Object.defineProperty(out, k, { value: decodeJsonLdEntities(x, depth + 1), enumerable: true, writable: true, configurable: true });
  }
  return out;
}

// Parse a raw blob and push a record only if it is JSON (strict, or after the
// lenient repair below); never throw.
function pushParsed(records: EmbeddedDataRecord[], source: string, raw: string): void {
  const data = parseLenientJson(raw);
  if (data !== undefined) records.push({ source, data });
}

/**
 * JSON.parse, and when that fails, one repair pass for the malformations real
 * pages ship (CMS-written JSON-LD, hand-built state blobs): raw control
 * characters inside strings, invalid escapes (`\'`, `\R`), unquoted object keys,
 * trailing commas and `undefined`. Each repair is unambiguous; anything that
 * would need a guess (an unescaped quote inside a string) is left to fail.
 * Returns undefined when the text still is not JSON, so non-JSON never becomes
 * a record.
 */
export function parseLenientJson(raw: string): unknown {
  const text = raw.trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    // fall through to the repair pass
  }
  if (text[0] !== "{" && text[0] !== "[") return undefined;
  try {
    return JSON.parse(repairJson(text));
  } catch {
    return undefined;
  }
}

const VALID_ESCAPES = new Set(['"', "\\", "/", "b", "f", "n", "r", "t"]);

function repairJson(text: string): string {
  let out = "";
  let inString = false;
  let lastSignificant = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (inString) {
      if (ch === "\\") {
        const next = text[i + 1];
        if (next === undefined) break;
        if (VALID_ESCAPES.has(next)) { out += ch + next; i++; continue; }
        if (next === "u" && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) { out += ch; continue; }
        continue; // invalid escape: drop the backslash, keep the character
      }
      if (ch === '"') {
        // An unescaped quote inside a string is NOT repaired: which quote closes
        // the string is a guess about the record's structure, so such a blob fails.
        inString = false;
        out += ch;
        lastSignificant = ch;
        continue;
      }
      const code = ch.charCodeAt(0);
      if (code < 0x20) {
        out += ch === "\n" ? "\\n" : ch === "\r" ? "\\r" : ch === "\t" ? "\\t" : `\\u${code.toString(16).padStart(4, "0")}`;
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    if (/\s/.test(ch)) { out += ch; continue; }
    if (ch === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j] as string)) j++;
      if (text[j] === "}" || text[j] === "]") continue; // trailing comma
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const m = /^[A-Za-z_$][\w$]*/.exec(text.slice(i, i + 256));
      const word = m ? m[0] : ch;
      let k = i + word.length;
      while (k < text.length && /\s/.test(text[k] as string)) k++;
      if ((lastSignificant === "{" || lastSignificant === ",") && text[k] === ":") {
        out += JSON.stringify(word); // unquoted object key
      } else if (word === "undefined") {
        out += "null";
      } else {
        out += word;
      }
      i += word.length - 1;
      lastSignificant = "w";
      continue;
    }
    out += ch;
    lastSignificant = ch;
  }
  return out;
}

// Named framework globals handled above, and analytics / tracking globals that
// are never page data.
const NAMED_WINDOW_GLOBALS = new Set(["__APOLLO_STATE__", "__NUXT__", "__remixContext"]);
const ANALYTICS_GLOBAL = /^(datalayer|gtag|_gaq|ga|_paq|fbq|ttq|_hsq|optimizely|newrelic|nreum|sentry\w*|_sentry\w*)$|analytic|tracking|tracker|telemetry|consent|segment|amplitude|mixpanel|adobe|utag|_satellite/i;

// `window.<name> = <object/array literal | JSON.parse("...")>` for any name not
// already captured, one record per name (first assignment wins).
function collectWindowState(records: EmbeddedDataRecord[], body: string, seen: Set<string>): void {
  const re = /\bwindow\.([A-Za-z_$][\w$]*)\s*=(?!=)\s*/g;
  for (let m = re.exec(body); m !== null; m = re.exec(body)) {
    const name = m[1] as string;
    if (seen.has(name) || NAMED_WINDOW_GLOBALS.has(name) || ANALYTICS_GLOBAL.test(name)) continue;
    const start = m.index + m[0].length;
    const literal = sliceBalanced(body, start) ?? decodeJsonParseArg(body, start);
    if (literal === null) continue;
    const before = records.length;
    pushParsed(records, `window.${name}`, literal);
    if (records.length > before) seen.add(name);
  }
}

// Find `<lhs> = <object-or-array> ;` and parse the balanced literal after the "=".
// The LHS may appear before its real assignment — inside a string literal, a
// comment, or a non-assignment reference like `if (window.__NUXT__)` — so we scan
// EVERY occurrence and use the first one that is actually `<lhs> = <literal>`
// instead of giving up on the first match (which silently dropped the payload).
function tryAssignment(
  records: EmbeddedDataRecord[],
  body: string,
  lhs: string,
  source: string,
): void {
  for (let from = 0; ; ) {
    const idx = body.indexOf(lhs, from);
    if (idx === -1) return;
    from = idx + lhs.length;

    // Step over the "=" (allowing whitespace) following the LHS.
    let i = idx + lhs.length;
    while (i < body.length && /\s/.test(body[i] ?? "")) i++;
    if (body[i] !== "=") continue; // not an assignment here — try the next match
    i++;
    while (i < body.length && /\s/.test(body[i] ?? "")) i++;

    // Two shapes: a bare object/array literal (`window.__X__ = {...}`) or the
    // XSS-safe `window.__X__ = JSON.parse("...")` form that React/Next and many SSR
    // frameworks emit. The latter ships the payload as a JS string literal whose
    // decoded text is the JSON — recover that and parse it like any other blob.
    const literal = sliceBalanced(body, i) ?? decodeJsonParseArg(body, i);
    if (literal === null) continue; // non-literal RHS (e.g. IIFE) — try the next match
    pushParsed(records, source, literal);
    return;
  }
}

// From position `start`, recognise a `JSON.parse("<json>")` call and return the
// DECODED string argument (the JSON text), or null when `start` isn't such a call
// or its argument isn't a single string literal (e.g. `JSON.parse(someVar)`).
// Handles single- OR double-quoted literals and the standard JS string escapes,
// so the result is the raw JSON the page passed to JSON.parse.
function decodeJsonParseArg(body: string, start: number): string | null {
  const prefix = "JSON.parse(";
  if (body.slice(start, start + prefix.length) !== prefix) return null;
  let i = start + prefix.length;
  while (i < body.length && /\s/.test(body[i] ?? "")) i++;

  const quote = body[i];
  if (quote !== '"' && quote !== "'") return null;
  i++; // step over the opening quote

  let out = "";
  for (; i < body.length; i++) {
    const ch = body[i];
    if (ch === quote) return out; // closing quote — decoded text complete
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    // Escape sequence: decode the standard set, then advance past it.
    const next = body[i + 1];
    if (next === undefined) return null; // trailing backslash — malformed
    switch (next) {
      case "n": out += "\n"; i++; break;
      case "t": out += "\t"; i++; break;
      case "r": out += "\r"; i++; break;
      case "b": out += "\b"; i++; break;
      case "f": out += "\f"; i++; break;
      case "v": out += "\v"; i++; break;
      case "0": out += "\0"; i++; break;
      case "u": {
        const hex = body.slice(i + 2, i + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 5;
        } else {
          out += next; // malformed \u — keep the literal char
          i++;
        }
        break;
      }
      case "x": {
        const hex = body.slice(i + 2, i + 4);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 3;
        } else {
          out += next; // malformed \x — keep the literal char
          i++;
        }
        break;
      }
      // \" \' \\ \/ and anything else → the escaped char itself.
      default: out += next; i++; break;
    }
  }
  return null; // unterminated string literal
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

// Reassemble the raw RSC chunks (each from one self.__next_f.push) into the full
// Flight stream and parse it into structured rows. The chunks are concatenated
// FIRST because a single row's payload can be split mid-string across pushes.
//
// Each row has the form `<id>:<payload>`. The payload is either a plain JSON
// model, or carries a single-letter Flight type tag (I module, H hint, T text,
// E error, …) before the JSON. Most rows are newline-terminated (newlines inside
// JSON strings are escaped as "\n", so a literal newline always ends the row).
//
// `T` rows are the exception: they are LENGTH-PREFIXED text (`T<hexlen>,<text>`)
// precisely because the text can itself contain literal newlines. We therefore
// parse the stream sequentially — newline-terminating ordinary rows, but reading
// a T row's text by its declared UTF-8 byte length — instead of blindly splitting
// the whole stream on "\n" (which truncates any multi-line T payload).
export function decodeRscChunks(chunks: string[]): RscRow[] {
  const stream = chunks.join("");
  const rows: RscRow[] = [];
  const end = stream.length;
  let pos = 0;

  while (pos < end) {
    // Skip blank lines between rows.
    if (stream[pos] === "\n") {
      pos++;
      continue;
    }

    const colon = stream.indexOf(":", pos);
    if (colon === -1) break; // no further complete row header

    // A newline before the colon means this line has no colon at all (garbage) —
    // drop it and resume at the next line, mirroring the old per-line skip.
    const lineEnd = stream.indexOf("\n", pos);
    if (lineEnd !== -1 && lineEnd < colon) {
      pos = lineEnd + 1;
      continue;
    }

    const id = stream.slice(pos, colon);
    let i = colon + 1;
    let tag: string | undefined;

    // A leading uppercase ASCII letter is a Flight type tag, never a JSON opener
    // (JSON values begin with { [ " digit - or lowercase true/false/null).
    const first = stream[i];
    if (first !== undefined && first >= "A" && first <= "Z") {
      tag = first;
      i++;
    }

    // `T` rows are length-prefixed text: `<hexlen>,<text>`, where <hexlen> is the
    // UTF-8 byte length of the text that follows the comma. Read exactly that many
    // bytes so a newline inside the text no longer ends the row prematurely.
    if (tag === "T") {
      const comma = stream.indexOf(",", i);
      const byteLen = comma === -1 ? NaN : parseInt(stream.slice(i, comma), 16);
      if (comma === -1 || Number.isNaN(byteLen)) {
        // Malformed length — fall back to newline-terminated text.
        const textEnd = lineEnd === -1 ? end : lineEnd;
        rows.push({ id, tag, value: stream.slice(comma === -1 ? i : comma + 1, textEnd) });
        pos = textEnd + 1;
        continue;
      }
      const textStart = comma + 1;
      const textEnd = advanceByBytes(stream, textStart, byteLen);
      rows.push({ id, tag, value: stream.slice(textStart, textEnd) });
      pos = textEnd;
      if (stream[pos] === "\n") pos++; // step over the row's trailing newline
      continue;
    }

    // Ordinary row: payload runs to the next literal newline (or end of stream).
    const payloadEnd = lineEnd === -1 ? end : lineEnd;
    const payload = stream.slice(i, payloadEnd);
    try {
      rows.push({ id, tag, value: JSON.parse(payload) });
    } catch {
      // References ($L9, $Sreact.suspense, …) and partial tails aren't JSON —
      // keep the raw payload string so nothing is lost.
      rows.push({ id, tag, value: payload });
    }
    pos = payloadEnd + 1;
  }

  return rows;
}

// Advance from `start` over exactly `byteLen` UTF-8 bytes of `s`, returning the
// resulting string index. Flight length prefixes count bytes, but JS strings are
// indexed in UTF-16 units, so a multi-byte codepoint advances the index by less
// than its byte cost. Stops at the string end if `byteLen` overruns.
function advanceByBytes(s: string, start: number, byteLen: number): number {
  let bytes = 0;
  let i = start;
  while (i < s.length && bytes < byteLen) {
    const code = s.codePointAt(i) as number;
    bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    i += code > 0xffff ? 2 : 1; // astral codepoints occupy two UTF-16 units
  }
  return i;
}

// Apollo's InMemoryCache ships a NORMALIZED store: a flat map keyed by
// `Typename:id`, where one entity references another with a `{ __ref: "Typename:id" }`
// pointer. This denormalizes it back into nested objects by resolving those
// pointers, so a consumer reads the data the way it was queried instead of having
// to chase keys manually.
//
// Resolution starts from `ROOT_QUERY` when present (the query result the page was
// rendered from), otherwise every entity is denormalized in place. Three edge
// cases are handled explicitly:
//   - dangling refs (target key absent) are left as the raw `{ __ref }` pointer;
//   - true cycles (a ref already on the current resolution path) are cut, leaving
//     the back-edge as a raw `{ __ref }` so the output stays a finite, JSON-safe
//     tree — a shared/diamond ref reached via two DIFFERENT paths still resolves
//     fully on both (the path guard is per-branch, not global);
//   - an object carrying `__ref` ALONGSIDE other keys is NOT a pointer (Apollo
//     refs are solely `{ __ref }`) and is passed through untouched.
const APOLLO_REF_KEY = "__ref";

export function normalizeApolloState(state: Record<string, unknown>): unknown {
  const cache = state;

  const refTarget = (value: unknown): string | null => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    const obj = value as Record<string, unknown>;
    const ref = obj[APOLLO_REF_KEY];
    // A reference is exactly `{ __ref: "<key>" }` — sole key, string value.
    if (typeof ref === "string" && Object.keys(obj).length === 1) return ref;
    return null;
  };

  const resolve = (value: unknown, path: ReadonlySet<string>): unknown => {
    if (Array.isArray(value)) return value.map((v) => resolve(v, path));

    const ref = refTarget(value);
    if (ref !== null) {
      if (!(ref in cache)) return value; // dangling — keep the raw pointer
      if (path.has(ref)) return { [APOLLO_REF_KEY]: ref }; // cycle — cut the back-edge
      return resolve(cache[ref], new Set(path).add(ref));
    }

    if (value !== null && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = resolve(v, path);
      }
      return out;
    }

    return value;
  };

  const root = cache.ROOT_QUERY;
  if (root !== undefined) return resolve(root, new Set());

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(cache)) out[k] = resolve(v, new Set());
  return out;
}
