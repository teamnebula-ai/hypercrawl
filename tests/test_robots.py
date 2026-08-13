"""Tests for the robots.txt policy and configurable rate limiting.

These two capabilities existed in the original backdoor scrapers and were dropped
in the services/ rewrite. The tests below pin the behaviour that matters, and in
particular the fail-closed rule -- because the tempting bug is to treat "I could
not read robots.txt" as "there are no rules", which silently converts an outage
at the target site into unrestricted crawling of it.
"""
from __future__ import annotations

import sys
import time
import types
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1].parent))

from hypercrawl.services.base import BaseScraper
from hypercrawl.services.robots import RobotsDisallowed, RobotsPolicy


class FakeResponse:
    def __init__(self, status_code: int, text: str = ""):
        self.status_code = status_code
        self.text = text


class FakeClient:
    """Stands in for httpx.Client. Records calls so we can assert caching."""

    def __init__(self, response=None, raises: Exception | None = None):
        self._response = response
        self._raises = raises
        self.calls: list[str] = []

    def get(self, url, **kwargs):
        self.calls.append(url)
        if self._raises is not None:
            raise self._raises
        return self._response


ALLOW_ALL = "User-agent: *\nAllow: /\n"
DISALLOW_SCRAPE = "User-agent: *\nDisallow: /private\n"
DELAYED = "User-agent: *\nAllow: /\nCrawl-delay: 7\n"


# -- the permitted case ----------------------------------------------------

def test_allows_when_robots_permits():
    p = RobotsPolicy(client=FakeClient(FakeResponse(200, ALLOW_ALL)))
    assert p.can_fetch("https://example.com/events") is True


def test_disallows_a_blocked_path_but_allows_its_siblings():
    p = RobotsPolicy(client=FakeClient(FakeResponse(200, DISALLOW_SCRAPE)))
    assert p.can_fetch("https://example.com/private/list") is False
    assert p.can_fetch("https://example.com/public/list") is True


def test_missing_robots_means_no_restrictions():
    """404/410 is the one failure that legitimately means 'allowed'."""
    for code in (404, 410):
        p = RobotsPolicy(client=FakeClient(FakeResponse(code)))
        assert p.can_fetch("https://example.com/events") is True, code


# -- fail closed: the whole point ------------------------------------------

@pytest.mark.parametrize("code", [403, 429, 500, 502, 503])
def test_unreadable_robots_fails_closed(code):
    """A server error is NOT permission. We do not know the rules, so we stop."""
    p = RobotsPolicy(client=FakeClient(FakeResponse(code)))
    assert p.can_fetch("https://example.com/events") is False


def test_network_error_fails_closed():
    p = RobotsPolicy(client=FakeClient(raises=OSError("connection reset")))
    assert p.can_fetch("https://example.com/events") is False


# -- opting out has to be deliberate ---------------------------------------

def test_respect_false_allows_everything_without_fetching():
    """Opt-out must also skip the request; otherwise it still costs a round trip."""
    client = FakeClient(FakeResponse(200, DISALLOW_SCRAPE))
    p = RobotsPolicy(respect=False, client=client)
    assert p.can_fetch("https://example.com/private/list") is True
    assert client.calls == [], "should not fetch robots.txt when not respecting it"


def test_respect_false_reports_no_crawl_delay():
    p = RobotsPolicy(respect=False, client=FakeClient(FakeResponse(200, DELAYED)))
    assert p.crawl_delay("https://example.com/") is None


# -- crawl-delay -----------------------------------------------------------

def test_reads_crawl_delay():
    p = RobotsPolicy(client=FakeClient(FakeResponse(200, DELAYED)))
    assert p.crawl_delay("https://example.com/events") == 7.0


def test_no_crawl_delay_returns_none():
    p = RobotsPolicy(client=FakeClient(FakeResponse(200, ALLOW_ALL)))
    assert p.crawl_delay("https://example.com/events") is None


# -- caching ---------------------------------------------------------------

def test_robots_fetched_once_per_origin():
    """A paginated crawl of one site must not re-request robots.txt each page."""
    client = FakeClient(FakeResponse(200, ALLOW_ALL))
    p = RobotsPolicy(client=client)
    for n in range(5):
        p.can_fetch(f"https://example.com/events?page={n}")
    p.crawl_delay("https://example.com/events")
    assert client.calls == ["https://example.com/robots.txt"]


def test_separate_origins_fetched_separately():
    client = FakeClient(FakeResponse(200, ALLOW_ALL))
    p = RobotsPolicy(client=client)
    p.can_fetch("https://a.example.com/x")
    p.can_fetch("https://b.example.com/x")
    assert client.calls == [
        "https://a.example.com/robots.txt",
        "https://b.example.com/robots.txt",
    ]


# -- integration with BaseScraper -----------------------------------------

class _Scraper(BaseScraper):
    def scrape(self):
        return []


def _scraper(robots_body="", status=200, **kw):
    s = _Scraper(name="t", **kw)
    s.robots = RobotsPolicy(
        user_agent=s.user_agent,
        respect=kw.get("respect_robots", True),
        client=FakeClient(FakeResponse(status, robots_body)),
    )
    return s


def test_defaults_respect_robots_and_rate_limit():
    """The safe configuration is what you get for free."""
    s = _Scraper(name="t")
    assert s.respect_robots is True
    assert s.rate_limit_seconds == 2.0


def test_rate_limit_is_configurable():
    """Replaces the hardcoded time.sleep(2) each scraper used to carry."""
    assert _Scraper(name="t", rate_limit_seconds=0.5).rate_limit_seconds == 0.5
    assert _Scraper(name="t", rate_limit_seconds=30).rate_limit_seconds == 30


def test_polite_get_raises_on_disallowed_url():
    s = _scraper(DISALLOW_SCRAPE)
    fetch = FakeClient(FakeResponse(200, "page"))
    with pytest.raises(RobotsDisallowed):
        s.polite_get(fetch, "https://example.com/private/list")
    assert fetch.calls == [], "must not fetch a URL robots.txt disallows"


def test_polite_get_fetches_an_allowed_url():
    s = _scraper(ALLOW_ALL, rate_limit_seconds=0)
    fetch = FakeClient(FakeResponse(200, "page"))
    r = s.polite_get(fetch, "https://example.com/events")
    assert r.status_code == 200
    assert fetch.calls == ["https://example.com/events"]


def test_site_crawl_delay_overrides_a_shorter_configured_interval():
    """The site is telling us its limit; a faster local setting must yield."""
    s = _scraper(DELAYED, rate_limit_seconds=1.0)
    s.polite_get(FakeClient(FakeResponse(200, "")), "https://example.com/events")
    assert s._limiter.rate_limit_seconds == 7.0


def test_a_longer_configured_interval_is_not_lowered_by_crawl_delay():
    """Crawl-delay raises the floor; it never speeds us up."""
    s = _scraper(DELAYED, rate_limit_seconds=20.0)
    s.polite_get(FakeClient(FakeResponse(200, "")), "https://example.com/events")
    assert s._limiter.rate_limit_seconds == 20.0


def test_throttle_waits_between_successive_requests():
    s = _scraper(ALLOW_ALL, rate_limit_seconds=0.25)
    fetch = FakeClient(FakeResponse(200, ""))
    start = time.monotonic()
    for _ in range(3):
        s.polite_get(fetch, "https://example.com/events")
    elapsed = time.monotonic() - start
    # 3 requests => at least 2 inter-request gaps.
    assert elapsed >= 0.5, f"expected >=0.5s of throttling, got {elapsed:.3f}s"


def test_unreachable_robots_blocks_the_fetch():
    """End to end: the fail-closed rule reaches the call site as a refusal."""
    s = _Scraper(name="t")
    s.robots = RobotsPolicy(client=FakeClient(raises=OSError("dns failure")))
    fetch = FakeClient(FakeResponse(200, ""))
    with pytest.raises(RobotsDisallowed):
        s.polite_get(fetch, "https://example.com/events")
    assert fetch.calls == []
