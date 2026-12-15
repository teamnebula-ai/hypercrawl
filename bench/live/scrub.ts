/**
 * PII / secret scrubbing for everything the capture tool stores. Applied to the
 * HTML body, the final URL and the kept response headers BEFORE anything touches
 * disk, so raw snapshots never hold e-mail addresses, phone numbers, cookies,
 * CSRF tokens, JWTs or signed-URL credentials.
 *
 * Deliberately conservative about what counts as a phone number (separators or a
 * leading "+" are required) so prices, ids and dates survive.
 */

export const REDACTED = "REDACTED";

// The optional leading group keeps a JS/JSON escape (\u003c, \n, ...) glued to the
// address intact, so redacting inside a JSON string never leaves an invalid escape.
const EMAIL_RE = /(?:(\\u[0-9a-fA-F]{4}|\\[nrtbf"/]|\\)|(?<![\w.+\\-]))[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.)+(?!(?:png|jpe?g|gif|webp|svg|avif|ico|js|mjs|css|json|woff2?)(?![\w-]))[A-Za-z]{2,24}(?![\w-])/g;
/** Percent- or entity-encoded "@" in mailto links. */
/** Stops at a backslash too, so the escape before a closing quote in JSON-escaped HTML survives. */
const MAILTO_RE = /mailto:[^"'\s<>)\\]+/gi;
/**
 * Phone numbers: +CC followed by grouped digits, or a North-American (xxx) xxx-xxxx /
 * xxx-xxx-xxxx / xxx.xxx.xxxx form. Requires separators so "20261212" or "$1,299.00" are not hit.
 */
const PHONE_RES: RegExp[] = [
  /(?<![\w.-])1[-. ]\(?\d{3}\)?[-. ]\d{3}[-. ]\d{4}(?!\d)/g,
  /(?<![\w+])\+\d{1,3}[ .-]?(?:\(\d{1,4}\)[ .-]?)?\d{2,4}(?:[ .-]\d{2,4}){1,4}(?!\w)/g,
  /(?<![\w(])\(\d{3}\)[ .-]?\d{3}[ .-]\d{4}(?!\d)/g,
  /(?<![\w.-])\d{3}[-.]\d{3}[-.]\d{4}(?![\w.-]*\d)/g,
];
const TEL_RE = /tel:[^"'\s<>]+/gi;
/** JSON Web Tokens (header.payload.signature, base64url, header starts with eyJ). */
const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
/** Well-known credential shapes (AWS access key ids, GitHub / Slack / Stripe / Google keys). */
const KEY_RES: RegExp[] = [
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
];
/** Query / fragment parameters whose values are credentials or session handles. */
const SECRET_PARAM =
  "(?:access_?token|id_?token|refresh_?token|auth(?:_?token)?|token|api_?key|apikey|key|secret|sig|signature|session(?:_?id)?|sessid|sid|jsessionid|phpsessid|password|passwd|pwd|code|state|nonce|csrf(?:_?token)?|xsrf(?:_?token)?|authenticity_token|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature|x-goog-credential|googleaccessid|policy|ticket|hash|email|e-mail|phone|tel)";
// The value stops at a backslash so the escape before a closing quote in JSON survives.
const PARAM_RE = new RegExp(`([?&;#]|&amp;)(${SECRET_PARAM})=([^&#"'\\s<>\\\\]*)`, "gi");
/** HTML attributes / meta tags that carry per-request secrets. */
const META_TOKEN_RE = /(<meta\b[^>]*\bname\s*=\s*["'](?:csrf-token|csrf-param|_csrf|xsrf-token|request-id|authenticity_token)["'][^>]*\bcontent\s*=\s*["'])([^"']*)(["'])/gi;
const META_TOKEN_RE2 = /(<meta\b[^>]*\bcontent\s*=\s*["'])([^"']*)(["'][^>]*\bname\s*=\s*["'](?:csrf-token|_csrf|xsrf-token|authenticity_token)["'])/gi;
const HIDDEN_TOKEN_RE = /(<input\b[^>]*\bname\s*=\s*["'][^"']*(?:token|csrf|xsrf|nonce|session)[^"']*["'][^>]*\bvalue\s*=\s*["'])([^"']*)(["'])/gi;
const NONCE_ATTR_RE = /(\bnonce\s*=\s*["'])([^"']+)(["'])/gi;
/** JSON key/value pairs whose key names a credential: "csrfToken":"...", "sessionId": "...". */
const JSON_SECRET_RE = /("(?:[A-Za-z_]*?(?:csrf|xsrf|Csrf|Xsrf)[A-Za-z_]*|[A-Za-z_]*(?:[Tt]oken|[Ss]ession[Ii]d|[Aa]pi[Kk]ey|[Ss]ecret|[Pp]assword))"\s*:\s*")([^"\\]{6,})(")/g;

export function scrubText(input: string): string {
  let s = input;
  s = s.replace(MAILTO_RE, `mailto:${REDACTED}`);
  s = s.replace(TEL_RE, `tel:${REDACTED}`);
  s = s.replace(JWT_RE, REDACTED);
  for (const re of KEY_RES) s = s.replace(re, REDACTED);
  s = s.replace(PARAM_RE, (_m, sep: string, name: string, value: string) => (value ? `${sep}${name}=${REDACTED}` : `${sep}${name}=`));
  s = s.replace(META_TOKEN_RE, `$1${REDACTED}$3`);
  s = s.replace(META_TOKEN_RE2, `$1${REDACTED}$3`);
  s = s.replace(HIDDEN_TOKEN_RE, `$1${REDACTED}$3`);
  s = s.replace(NONCE_ATTR_RE, `$1${REDACTED}$3`);
  s = s.replace(JSON_SECRET_RE, `$1${REDACTED}$3`);
  s = s.replace(EMAIL_RE, (_m, esc: string | undefined) => `${esc ?? ""}${REDACTED}@example.invalid`);
  for (const re of PHONE_RES) s = s.replace(re, `[phone ${REDACTED}]`);
  return s;
}

/** Strip userinfo and credential parameters from a URL; everything else is kept. */
export function scrubUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.username = "";
    u.password = "";
    const re = new RegExp(`^${SECRET_PARAM}$`, "i");
    for (const key of [...u.searchParams.keys()]) if (re.test(key)) u.searchParams.set(key, REDACTED);
    if (u.hash && /[=&]/.test(u.hash)) u.hash = scrubText(u.hash).replace(/^#?/, "#");
    return u.href;
  } catch {
    return scrubText(raw);
  }
}

/**
 * Response headers worth keeping for block research. Everything else (including
 * cookies, auth and per-request ids) is dropped. Values are scrubbed and long
 * opaque tokens redacted.
 */
const KEEP_HEADERS = new Set([
  "content-type", "content-language", "content-length", "server", "cache-control", "location", "retry-after",
  "vary", "x-frame-options", "x-powered-by", "via", "age", "x-cache", "cf-mitigated", "cf-cache-status",
  "x-datadome", "x-amzn-waf-action", "x-served-by", "x-robots-tag", "www-authenticate", "x-vercel-cache",
  "x-nextjs-cache", "x-shopify-stage", "akamai-grn",
]);
const OPAQUE_RE = /[A-Za-z0-9_\-+/=.]{24,}/g;

export function scrubHeaders(headers: Array<[string, string]>): Record<string, string> {
  const out: Record<string, string> = {};
  const cookieNames: string[] = [];
  for (const [rawName, value] of headers) {
    const name = rawName.toLowerCase();
    if (name === "set-cookie") {
      // Keep only cookie NAMES (a vendor cookie such as datadome / __cf_bm / _px is block
      // evidence); never values.
      for (const part of value.split(/,(?=\s*[^;,=\s]+=)/)) {
        const n = part.split("=")[0]?.trim();
        if (n && /^[\w.$-]{1,64}$/.test(n) && !cookieNames.includes(n)) cookieNames.push(n);
      }
      continue;
    }
    if (!KEEP_HEADERS.has(name)) continue;
    let v = name === "location" ? scrubUrl(value) : scrubText(value);
    if (name !== "location" && name !== "content-type") v = v.replace(OPAQUE_RE, REDACTED);
    out[name] = out[name] ? `${out[name]}, ${v}` : v;
  }
  if (cookieNames.length > 0) out["set-cookie-names"] = cookieNames.join(", ");
  return out;
}
