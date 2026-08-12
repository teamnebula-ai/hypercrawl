# legacy/ — the backdoor originals, kept verbatim

These four files are the community-scraper implementation as it existed in the
`Screddyice/backdoor` repo on 2026-08-12, immediately before it was deleted from
there. They are the **working-tree** versions, which included roughly 500 lines
that had never been committed anywhere.

They are here so nothing is lost. They are **not wired in** — imports still point
at `src.proxy.agents.*`, which does not exist in this repo.

## Why they are kept rather than merged

The code in `services/` is a rewrite, not a port, and the two are not
interface-compatible. `legacy/backdoor_cli.py` constructs the scraper with
`rate_limit_seconds=` and `respect_robots=`, neither of which the current
`services/community.py` accepts.

Comparing the two surfaced two real gaps, both worth a decision before this
directory is deleted:

**robots.txt handling does not exist in the rewrite.** The backdoor version took
`respect_robots` (defaulting to respecting it) and exposed `--ignore-robots` to
override. Nothing in `services/` checks robots.txt at all. For a scraper that is
a compliance and IP-reputation exposure, not just a missing flag.

**Rate limiting is hardcoded.** `services/` uses a fixed `time.sleep(2)`. The
backdoor version took a configurable `rate_limit_seconds` and slept only the
*remaining* gap, so a slow page that already covered the interval cost nothing
extra. That logic is ported and tested in `services/email_utils.py:RateLimiter`
but is not yet used by the scrapers.

**The CLI lost its parameterization.** `legacy/backdoor_cli.py` accepted
`--domain --max-pages --rate-limit --output --log-level --ignore-robots` plus the
`HYPERCRAWL_IGNORE_ROBOTS` env flag. The current `scripts/` are hardcoded runners
with no options.

## What was already salvaged

The email helpers are ported and under test in `services/email_utils.py`:
`looks_like_email`, `extract_emails`, `merge_emails`, and `RateLimiter`. That
logic encodes findings worth keeping, notably that a naive email regex over a
modern page returns sprite filenames, because `logo@2x.png` parses as a local
part, an `@`, and a "TLD" of `png`.

## Deleting this directory

Safe once someone has decided about robots.txt and the CLI options above. Until
then this is the only copy.
