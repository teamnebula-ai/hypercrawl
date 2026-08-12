"""Careful email extraction and request pacing.

Ported from the backdoor repo's ``src/proxy/agents/scraping.py`` on 2026-08-12,
when that copy was retired. The rewrite in this repo kept the scraper
architecture but not these helpers, and they encode findings that are expensive
to rediscover:

  * a bare email regex over a modern page returns a pile of sprite filenames,
    because ``logo@2x.png`` is a local part, an ``@`` and a "TLD" of ``png``;
  * deduping has to preserve first-seen order, or a re-run over unchanged input
    produces a different file and every diff looks like a real change.

Kept as its own module rather than folded into ``base.py`` so the scraper
classes stay about fetching and these stay about judgement.
"""
from __future__ import annotations

import re
import time
from typing import Any, Iterable

# Local part, @, domain, TLD of two or more letters. Deliberately not RFC 5322:
# that grammar admits quoted strings and comments no page actually publishes,
# and every extra branch is another way to match something that is not an
# address.
EMAIL_RE = re.compile(r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}")

# Asset filenames satisfy the pattern above. Retina suffixes are the common
# case; the rest are extensions that show up in srcset and CSS url() values.
_ASSET_SUFFIXES = (
    ".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".avif",
    ".css", ".js", ".mjs", ".map", ".woff", ".woff2", ".ttf", ".ico",
)
_RETINA_RE = re.compile(r"@[0-9]+(\.[0-9]+)?x\.", re.IGNORECASE)

# Addresses that are real but never a person: build tooling, placeholder docs,
# and the sentinel domains RFC 2606 reserves for examples.
_JUNK_DOMAINS = ("example.com", "example.org", "example.net", "sentry.io", "localhost")
_JUNK_LOCALPARTS = ("noreply", "no-reply", "donotreply", "do-not-reply")


def looks_like_email(candidate: str) -> bool:
    """True when `candidate` is plausibly a contact address rather than an asset.

    Conservative on purpose: a false positive becomes a bounced send, which is
    worse than a missed address you never knew about.
    """
    value = candidate.strip().lower()
    if not value or value.count("@") != 1:
        return False
    if value.endswith(_ASSET_SUFFIXES) or _RETINA_RE.search(value):
        return False

    local, _, domain = value.partition("@")
    if not local or not domain or ".." in domain or domain.startswith(("-", ".")):
        return False
    if local in _JUNK_LOCALPARTS:
        return False
    return not any(domain == d or domain.endswith("." + d) for d in _JUNK_DOMAINS)


def extract_emails(text: str) -> list[str]:
    """Every plausible address in `text`, lowercased, deduped, in first-seen order.

    Order is stable so a re-run over unchanged input produces an identical file
    and a diff means the source actually changed.
    """
    seen: dict[str, None] = {}
    for match in EMAIL_RE.findall(text or ""):
        value = match.lower()
        if looks_like_email(value):
            seen.setdefault(value, None)
    return list(seen)


def merge_emails(items: Iterable[Any]) -> list[str]:
    """Flatten `emails` across scraped items, deduped, preserving first-seen order.

    Accepts anything with a ``.content`` mapping, so it works with this repo's
    ``ScrapedItem`` without importing it and creating a cycle.
    """
    seen: dict[str, None] = {}
    for item in items:
        for email in (getattr(item, "content", {}) or {}).get("emails", []):
            seen.setdefault(email.lower(), None)
    return list(seen)


class RateLimiter:
    """Spaces requests by at least `rate_limit_seconds`.

    Sleeps only the remaining time rather than the full interval, so a slow page
    that already covered the gap costs nothing extra.
    """

    def __init__(self, rate_limit_seconds: float = 1.0, sleep: Any = time.sleep):
        self.rate_limit_seconds = rate_limit_seconds
        self._sleep = sleep
        self._last_request_at: float | None = None

    def throttle(self, now: Any = time.monotonic) -> None:
        current = now()
        if self._last_request_at is not None:
            remaining = self.rate_limit_seconds - (current - self._last_request_at)
            if remaining > 0:
                self._sleep(remaining)
                current = now()
        self._last_request_at = current
