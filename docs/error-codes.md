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
| `APP_SHELL`    | crawl               | false       | The page is an application shell: little or no content until its JavaScript produces it, and it still had none after rendering. Not a bot block; a different IP will not help. |
| `AUTH_WALL`    | crawl               | false       | The page is a sign-in wall (a login form, an identifier-first sign-in form asking for an email or phone, or a "sign in to view" gate) where the requested content needs an account. Not a bot block; use a saved session for the site. |
| `UNKNOWN`      | crawl               | false       | The fetch failed without a signal that identifies a known category. Inspect `error` before choosing a recovery path. |
| `UNKNOWN_ARGUMENTS` | MCP verbs | false | The call passed a key the verb does not declare. `unknown` names the keys and `valid` lists the verb's arguments; nothing ran. Returned as an `isError` tool result (no `blocked`: no page was fetched). |
| `PLATFORM_UNAVAILABLE` | MCP `hypercrawl_find action=platform` | false | The platform could not answer the search (an upstream refusal such as HTTP 403, an unknown provider, or a capability it lacks). `error` is the platform's explanation, `platform` the provider id and `status` the upstream HTTP status when known. Returned as an `isError` tool result instead of plain text, so a plan reading `records` stops with a typed error. |
| `PROFILE_UNAVAILABLE` | instagram discover | true   | The Instagram profile read finished but returned no profile, usually a login wall or a profile that did not load. Sent as HTTP 502. |

### Page class

Crawl results and body-problem envelopes also carry `pageClass`: `content`, `bot-block`, `app-shell`,
`auth-wall`, `soft-404` or `empty`. It is additive. `CHALLENGE` and `BLOCKED_403` always report `bot-block`;
`EMPTY` keeps its code and reports `app-shell`, `soft-404` or `empty`, whichever the body was.

### Page state on the read paths

Every read path (plain fetch, rendered markdown read, snapshot read and REST `/v1/crawl`) runs the
same page-state check (`classifyPageState`: `content | blocked | app_shell | empty`) on the body
together with the document's HTTP status and the escalation ladder's blocked verdict. So a 403 or
429, or a vendor challenge whose body has no marker phrase, is refused as `BLOCKED_403`,
`BLOCKED_429` or `CHALLENGE` (`pageClass: bot-block`) instead of served as content. A short
"unsupported browser" interstitial is `CHALLENGE` with `retryable: false`.

## When each fires

`CHALLENGE` covers explicit interstitial markers, including Cloudflare's
`cf-chl` marker, DuckDuckGo's anomaly page, and Bing's "prove you're human"
wall. A page that merely discusses Cloudflare or CAPTCHA remains content.
The signal is the page body, not the HTTP status; an interstitial often has 200.

`TIMEOUT` fires when the fetch or the search budget expires. `retryable: true`
because a second attempt on a healthier route often succeeds; the caller
decides whether to burn another attempt.

`TIMEOUT` also fires when a page has not answered inside the page budget. A crawl with no caller timeout
runs on `HYPERCRAWL_PAGE_BUDGET_MS` (default 30 s; 0 turns the page clock off); a caller `budgetMs`
still wins.

Fail-fast rules (no new codes): a block page that no JS challenge can clear (a captcha gate or an
access-denied page) and that has stopped changing ends after `HYPERCRAWL_STATIC_BLOCK_WAIT_MS` (default
3 s) with `CHALLENGE` or `BLOCKED_403`; a self-solving challenge (Cloudflare, AWS WAF) waits at most
`HYPERCRAWL_CHALLENGE_WAIT_MS` (default 8 s). A body that is a bot-block page is not rendered a second
time as an "empty shell". A host that does not resolve, or refuses connections, ends the escalation
ladder at the first attempt with `UNREACHABLE`. The DOM agent rung fails at once, before a browser
opens, when no model credentials are configured.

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

## Instagram account actions

`POST /v1/instagram/accounts/:id/actions` follows the design in hyperscale#497 (section 4.1).
Instagram's answer is HTTP 200 with `{ ok, status, code, retryable }`; HTTP status is kept for
transport problems.

| `code` | HTTP | Meaning |
|--------|------|---------|
| `ACTIONS_DISABLED` | 503 | `HYPERCRAWL_INSTAGRAM_ACTIONS` is not `1`. Nothing ran. |
| `ACCOUNT_BUSY` | 409 | Another call holds this account's lock. Retry after it finishes; for an action the Idempotency-Key is released, so retry with the same key. |
| `IN_PROGRESS` | 409 | The same Idempotency-Key is still running. |
| `IDEMPOTENCY_MISMATCH` | 422 | The Idempotency-Key was used with a different request. |
| `ACTION_NOT_IMPLEMENTED` | 501 | This server has no executor for that action type yet. Nothing was stored. |
| `ACCOUNT_CAP` | 200 | The per-account daily backstop is spent. The caller's own caps failed; stop for the day. |
| `UNCERTAIN` | 200 | The write may have reached Instagram but no receipt came back. Never retried for this key. |
| `ALREADY_DONE` | 200 | `ok: true, status: confirmed`: Instagram already shows the state (seen, liked, following). Nothing was sent; do not meter it. |
| `LOGIN_REQUIRED` | 200 | No session, or Instagram showed its login wall. The customer must log in again. |
| `RATE_LIMITED` | 200 | The account is cooling down; `retryAfterSec` says how long. |
| `PROXY_ERROR` | 200 | The account has no pinned exit, or it is down (or its browser crashed). Retryable. |
| `TARGET_UNAVAILABLE` | 200 | The other account is private, deleted, blocking us, or has no Story. Skip it; the account is fine. |
| `CHALLENGE`, `CHECKPOINT` | 200 | Instagram wants the customer to verify. The account is marked as needing a login. Never retry. |
| `UNREADABLE` | 200 | Instagram answered, but not in a shape we can trust (for example "more pages" with no cursor). Retryable; never an empty result. |

`RATE_LIMITED` from Instagram itself (HTTP 429, or a 400 saying "please wait" or
`feedback_required`) cools the account for 24 hours, and every call as that account
answers `RATE_LIMITED` until then. Read routes as the account (followers, Stories) use the
same codes, with the account's `health` and `cooldownUntil` alongside.

## Rules for adding a new code

1. It must be distinguishable from every code above. If a new failure fits
   an existing code, use the existing code.
2. `retryable` must be honest — never mark a permanent refusal retryable to
   make the caller feel better.
3. Extend the table above; do not silently add codes to responses.
