export interface ApifyOptions {
  url: string;
  token: string;
  actor?: string;
  fetch?: typeof fetch;
}

interface DatasetItem {
  markdown?: string;
  text?: string;
  content?: string;
}

export async function apifyFetchMarkdown(opts: ApifyOptions): Promise<string> {
  const actor = opts.actor ?? "apify~rag-web-browser";
  const endpoint = `https://api.apify.com/v2/acts/${actor}/run-sync-get-dataset-items?token=${encodeURIComponent(opts.token)}`;
  const f = opts.fetch ?? fetch;
  const res = await f(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: opts.url, maxResults: 1 }),
  });
  if (!res.ok) {
    throw new Error(`apify_failed: ${res.status} ${res.statusText}`);
  }
  const items = (await res.json()) as DatasetItem[];
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("apify_empty: dataset returned no items");
  }
  const first = items[0]!;
  const md = first.markdown ?? first.text ?? first.content;
  if (typeof md !== "string" || md.length === 0) {
    throw new Error("apify_empty: dataset item has no markdown/text/content");
  }
  return md;
}
