/**
 * Test-only: a page whose network IS a fake Instagram. `evaluate` runs the real
 * in-page function with `fetch` and `document.cookie` swapped for the fake, so
 * code under test is exercised exactly as in the browser, and every request it
 * would have sent is recorded in `calls`.
 */

export interface FakeCall { method: string; url: string; path: string; body: string | null; headers: Record<string, string> }
export type FakeRoute = (call: FakeCall) => { status: number; body?: unknown; text?: string };

export function fakeInstagramPage(routes: Record<string, FakeRoute>, startUrl = "https://www.instagram.com/") {
  const calls: FakeCall[] = [];
  let current = startUrl;
  const fakeFetch = async (url: string, init: { method?: string; body?: string; headers?: Record<string, string> } = {}) => {
    const u = new URL(url);
    const call: FakeCall = { method: init.method ?? "GET", url, path: u.pathname + u.search, body: init.body ?? null, headers: init.headers ?? {} };
    calls.push(call);
    const route = routes[`${call.method} ${call.path}`];
    const out = route ? route(call) : { status: 404, body: { status: "fail", message: "no fake route" } };
    const text = out.text ?? JSON.stringify(out.body ?? null);
    return { status: out.status, text: async () => text };
  };
  const navigations: string[] = [];
  const page = {
    url: () => current,
    content: async () => "<main>feed</main>",
    goto: async (url: string, _opts?: unknown) => { navigations.push(url); current = url; },
    evaluate: async <A, R>(fn: (arg: A) => Promise<R>, arg: A): Promise<R> => {
      const g = globalThis as Record<string, unknown>;
      const saved = { fetch: g.fetch, document: g.document };
      g.fetch = fakeFetch;
      g.document = { cookie: "csrftoken=csrf-1; ds_user_id=77" };
      try {
        return await fn(arg);
      } finally {
        g.fetch = saved.fetch;
        g.document = saved.document;
      }
    },
  };
  return { page, calls, navigations };
}
