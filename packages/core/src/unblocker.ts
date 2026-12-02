/**
 * Tier-2 general "web unblocker" — a managed anti-bot service that renders a URL on
 * the provider's own infra (rotating residential/mobile IPs + fingerprinting + JS
 * challenge solving) and hands back the HTML. This sits between the residential-proxy
 * retry and the per-domain specialist: broader than a residential IP (it defeats
 * TLS/behavioral/JS-challenge fortresses, not just IP-reputation blocks) but not
 * domain-specific.
 *
 * Provider-agnostic and defaults to ScrapingBee (the recommended starting provider:
 * simplest API, lowest entry cost), so setting HYPERCRAWL_UNBLOCKER_API_KEY ALONE
 * activates the tier. Override with HYPERCRAWL_UNBLOCKER_PROVIDER (+
 * HYPERCRAWL_UNBLOCKER_ENDPOINT for the "generic" provider). With no key the tier is
 * INERT — `unblockerFetch` returns null and the escalation cascade simply skips it,
 * so nothing regresses until an account is wired.
 */

export type UnblockerProvider = "scrapingbee" | "brightdata" | "oxylabs" | "generic";

export interface UnblockerOptions {
  /** Provider id, from HYPERCRAWL_UNBLOCKER_PROVIDER. Defaults to "scrapingbee". */
  provider?: string;
  /** API key / token, from HYPERCRAWL_UNBLOCKER_API_KEY. No key -> tier inert. */
  apiKey?: string;
  /**
   * Endpoint override. Required for "generic" (a URL template with {url} and {key}
   * placeholders); optional for brightdata/oxylabs (their default REST endpoint).
   */
  endpoint?: string;
  /**
   * Provider zone name. Bright Data's `/request` API REQUIRES it (the account can
   * hold many zones); without it the brightdata tier stays inert. From
   * HYPERCRAWL_UNBLOCKER_ZONE. Ignored by scrapingbee/oxylabs/generic.
   */
  zone?: string;
  /** Render JavaScript on the provider side (most fortresses need it). Default true. */
  renderJs?: boolean;
  /**
   * Abort the provider request after this many ms. Managed unblockers can sit on a
   * hard host for minutes; without a cap the whole crawl hangs with them (#230).
   * Default 90000.
   */
  timeoutMs?: number;
  /**
   * Told why the tier returned null (HTTP status, timeout, network error). The
   * function still never throws; this only stops a failing tier from being silent.
   */
  onError?: (error: Error) => void;
  /** Injected fetch (tests). */
  fetch?: typeof fetch;
}

interface ProviderRequest {
  url: string;
  init?: RequestInit;
  /** How to turn the provider's response body into HTML. */
  unwrap?: (body: string) => string | null;
}

/**
 * Fetch a URL through the configured managed unblocker. Returns HTML on success, or
 * null when no provider/key is configured OR the request fails. NEVER throws — the
 * caller treats null as "this tier is unavailable" and falls through to the next one.
 */
/** Escape text for embedding inside an HTML text node / attribute. */
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Bright Data `data_format:markdown` returns plain markdown, not HTML. Wrap it so
 * looksBlocked / turndown / soft-404 classifiers still see a normal document.
 * Bodies that already look like HTML (other providers, or a raw fallback) pass through.
 */
export function wrapUnblockerMarkdownAsHtml(body: string): string | null {
  const trimmed = body.trim();
  if (!trimmed) return null;
  if (/^<!doctype html/i.test(trimmed) || /^<html[\s>]/i.test(trimmed)) return trimmed;

  const firstLine =
    trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0)
      ?.replace(/^#+\s*/, "")
      .trim() ?? "";
  const title = escapeHtml((firstLine || "Untitled").slice(0, 120));
  const paras = trimmed
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${escapeHtml(p)}</p>`)
    .join("\n");
  if (!paras) return null;
  return `<!doctype html><html><head><title>${title}</title></head><body><article>${paras}</article></body></html>`;
}

export async function unblockerFetch(url: string, opts: UnblockerOptions): Promise<string | null> {
  if (!opts.apiKey) return null;
  const provider = (opts.provider || "scrapingbee").toLowerCase() as UnblockerProvider;
  const req = buildProviderRequest(provider, url, opts);
  if (!req) return null;
  const f = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 90_000;
  try {
    const res = await f(req.url, { ...req.init, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      opts.onError?.(new Error(`${provider} unblocker returned HTTP ${res.status}`));
      return null;
    }
    const body = await res.text();
    const html = req.unwrap ? req.unwrap(body) : body;
    if (!html) opts.onError?.(new Error(`${provider} unblocker returned an empty body`));
    return html && html.length > 0 ? html : null;
  } catch (err) {
    const e = err instanceof Error ? err : new Error(String(err));
    const timedOut = e.name === "TimeoutError" || e.name === "AbortError";
    opts.onError?.(timedOut ? new Error(`${provider} unblocker timeout after ${timeoutMs}ms`) : e);
    return null;
  }
}

function buildProviderRequest(
  provider: UnblockerProvider,
  url: string,
  opts: UnblockerOptions,
): ProviderRequest | null {
  const key = opts.apiKey!;
  const render = opts.renderJs !== false;

  switch (provider) {
    case "scrapingbee": {
      // ScrapingBee: GET with the target url + key as query params; body is raw HTML.
      const u = new URL("https://app.scrapingbee.com/api/v1/");
      u.searchParams.set("api_key", key);
      u.searchParams.set("url", url);
      u.searchParams.set("render_js", render ? "true" : "false");
      u.searchParams.set("premium_proxy", "true");
      return { url: u.toString() };
    }

    case "brightdata": {
      // Bright Data Web Unlocker: POST { zone, url, format:"raw", data_format:"markdown" }.
      // The zone is REQUIRED; without it the tier stays inert (null). `format:raw`
      // alone often returns SPA chrome shells (empty <title>, almost no readable
      // copy) for Akamai/AEM hosts — `data_format:markdown` waits for rendered text
      // and returns extractable copy (#230 Kennametal). We wrap that markdown into
      // a minimal HTML document so the rest of the ladder (looksBlocked, turndown)
      // keeps working unchanged.
      if (!opts.zone) return null;
      const endpoint = opts.endpoint || "https://api.brightdata.com/request";
      return {
        url: endpoint,
        init: {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
          body: JSON.stringify({
            zone: opts.zone,
            url,
            format: "raw",
            data_format: "markdown",
          }),
        },
        unwrap: (body) => wrapUnblockerMarkdownAsHtml(body),
      };
    }

    case "oxylabs": {
      // Oxylabs Web Unblocker: POST a universal query; response is JSON with the HTML
      // under results[0].content. Key is "user:pass" -> HTTP Basic.
      const endpoint = opts.endpoint || "https://realtime.oxylabs.io/v1/queries";
      const basic = Buffer.from(key).toString("base64");
      return {
        url: endpoint,
        init: {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Basic ${basic}` },
          body: JSON.stringify({ source: "universal", url, ...(render ? { render: "html" } : {}) }),
        },
        unwrap: (body) => {
          try {
            const j = JSON.parse(body) as { results?: Array<{ content?: string }> };
            const c = j.results?.[0]?.content;
            return typeof c === "string" ? c : null;
          } catch {
            return null;
          }
        },
      };
    }

    case "generic":
    default: {
      // Generic: a user-supplied endpoint template, e.g.
      // "https://unblock.example.com/get?key={key}&url={url}". Body is raw HTML.
      const tmpl = opts.endpoint;
      if (!tmpl) return null;
      const built = tmpl
        .replace("{url}", encodeURIComponent(url))
        .replace("{key}", encodeURIComponent(key));
      return { url: built };
    }
  }
}
