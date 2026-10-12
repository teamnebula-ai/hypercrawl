# HyperCrawl error codes

The REST and MCP surfaces return a shared envelope when a request cannot be
answered. Every failure carries a machine-readable `code` so a caller does not
have to grep a human message to decide whether to retry, try another site, or
surface the failure to a user. Structured over stringy because the audit that
prompted this catalogue could not tell "DDG served a challenge" apart from
"the site had no signal", and mishandled the first as if it were the second.

## Envelope shape

Success is unchanged — a crawl returns `{ url, markdown }`, a search returns
`{ query, provider, results }`. Failure adds the fields below and keeps the
2xx status (the request completed and the answer is honest; the answer is
"this cannot be served"). The one exception is `/v1/search`, which returns
`{ blocked: true, attempts, error, ...envelope }` per PR #231 / #276 — the
envelope shape defined here extends that shape.

```
{
  blocked: true,           // present on any failure — kept for backward compat with #276
  code: "<see below>",     // the machine-readable classification
  retryable: boolean,      // true when a caller may retry with the same input
  error: "<human msg>",    // one-line diagnosis; safe to log
  attempts?: number        // engines walked (search) or retries taken (crawl)
}
```

## Codes

| `code`         | Where               | `retryable` | Meaning |
|----------------|---------------------|-------------|---------|
| `CHALLENGE`    | search, crawl       | true        | The upstream served an interstitial, CAPTCHA, or JS-challenge instead of the content. A different exit IP often clears it. |
| `TIMEOUT`      | search, crawl       | true        | The request exceeded its per-engine or per-fetch time budget. |
| `BLOCKED_403`  | crawl               | false       | The site returned HTTP 403 (access refused). Retrying the same IP will keep getting 403. |
| `BLOCKED_429`  | crawl               | true        | The site returned HTTP 429 (rate-limited). Back off and retry from a different exit. |
| `UNREACHABLE`  | crawl               | true        | DNS failed, TCP refused, or the host has no route. Transient in some networks, terminal in others. |
| `NO_PROVIDERS` | search only         | false       | Every configured provider was blocked, unreachable, or unavailable inside the budget. `attempts` names the ones walked. |
| `EMPTY`        | crawl               | false       | The upstream answered 200 but the body had no usable content (empty page, no text, no evidence). Retrying will get the same nothing. |
| `UNKNOWN`      | crawl               | false       | The fetch failed without a signal that identifies a known category. Inspect `error` before choosing a recovery path. |
| `PROFILE_UNAVAILABLE` | instagram discover | true   | The Instagram profile read finished but returned no profile, usually a login wall or a profile that did not load. Sent as HTTP 502. |

## When each fires

`CHALLENGE` covers explicit interstitial markers, including Cloudflare's
`cf-chl` marker, DuckDuckGo's anomaly page, and Bing's "prove you're human"
wall. A page that merely discusses Cloudflare or CAPTCHA remains content.
The signal is the page body, not the HTTP status; an interstitial often has 200.

`TIMEOUT` fires when the fetch or the search budget expires. `retryable: true`
because a second attempt on a healthier route often succeeds; the caller
decides whether to burn another attempt.

`BLOCKED_403` is a firm refusal. Retrying from the same IP will not help; the
caller should treat this as terminal for the URL unless it can supply a
different exit or an authenticated session.

`BLOCKED_429` is a soft refusal. The upstream is asking for a pause. Retry
from a different exit in the rotation pool, or wait past the site's window.

`UNREACHABLE` is `ENOTFOUND`, `ECONNREFUSED`, `EAI_AGAIN`, `ENETUNREACH` and
similar — the request never reached the upstream. Marked retryable because
transient DNS glitches recover on their own.

`EMPTY` distinguishes "the page had no content" from "we could not read the
page". Both used to look identical to a caller reading `markdown === ""`,
which is the bug that this catalogue exists to name.

`/v1/instagram/discover` answers a failed profile read with HTTP 502 and
`{ error, code, retryable }`. A read that threw uses the crawl codes above
(`TIMEOUT`, `CHALLENGE`, `BLOCKED_429`, ...); a read that returned nothing is
`PROFILE_UNAVAILABLE`. It used to be a 500 `internal error`.

## Rules for adding a new code

1. It must be distinguishable from every code above. If a new failure fits
   an existing code, use the existing code.
2. `retryable` must be honest — never mark a permanent refusal retryable to
   make the caller feel better.
3. Extend the table above; do not silently add codes to responses.
