"""robots.txt policy for the scrapers.

Restores a capability the rewrite dropped. The original backdoor implementation
took a ``respect_robots`` flag defaulting to True; the services/ rewrite checked
robots.txt nowhere at all, which for a crawler hitting other people's community
sites is a compliance and IP-reputation problem rather than a missing feature.

Two decisions worth stating, because they are the ones that matter:

**Default is to respect.** Ignoring robots.txt has to be a deliberate, explicit
act, not something you get by forgetting a keyword argument.

**Fetch failures fail CLOSED.** A 404 means the site published no rules, so
everything is allowed. But a 500, a timeout, or a connection error means we do
not *know* the rules — and the safe reading of "I could not ask" is "do not
crawl", not "crawl freely". That asymmetry is deliberate: the cost of pausing is
a missed run, and the cost of guessing wrong is hammering a site that told you
not to.

Also reads ``Crawl-delay``. A site that asks for slower traffic is telling you
its rate limit, and honouring it is both polite and the cheapest way to avoid
getting blocked.
"""
from __future__ import annotations

import logging
import urllib.robotparser
from urllib.parse import urlparse

import httpx

logger = logging.getLogger(__name__)

DEFAULT_TIMEOUT = 10.0


class RobotsPolicy:
    """Decides whether a URL may be fetched, per the origin's robots.txt.

    One instance per scraper. Results are cached per origin, so a paginated
    crawl of one site costs a single robots.txt request.
    """

    def __init__(
        self,
        user_agent: str = "*",
        respect: bool = True,
        timeout: float = DEFAULT_TIMEOUT,
        client: httpx.Client | None = None,
    ):
        self.user_agent = user_agent
        self.respect = respect
        self.timeout = timeout
        self._client = client
        self._cache: dict[str, urllib.robotparser.RobotFileParser | None] = {}
        # None as a cached value means "fetch failed" -> deny, distinct from a
        # parser that fetched fine and happens to allow everything.
        if not respect:
            logger.warning(
                "robots.txt checking is DISABLED for this run — every URL will be "
                "treated as allowed. Only do this against sites you control.")

    # -- internals ---------------------------------------------------------

    def _origin(self, url: str) -> str:
        p = urlparse(url)
        return f"{p.scheme}://{p.netloc}"

    def _fetch(self, origin: str) -> urllib.robotparser.RobotFileParser | None:
        url = f"{origin}/robots.txt"
        try:
            if self._client is not None:
                r = self._client.get(url, timeout=self.timeout)
            else:
                r = httpx.get(url, timeout=self.timeout,
                              headers={"User-Agent": self.user_agent},
                              follow_redirects=True)
        except Exception as e:
            logger.warning("robots.txt unreachable at %s (%s: %s) — treating as "
                           "disallowed", url, type(e).__name__, e)
            return None

        if r.status_code in (404, 410):
            # No robots.txt published means no restrictions. This is the one
            # error class that legitimately means "allowed".
            logger.info("no robots.txt at %s (HTTP %d) — no restrictions",
                        url, r.status_code)
            rp = urllib.robotparser.RobotFileParser()
            rp.parse([])
            return rp

        if r.status_code >= 400:
            logger.warning("robots.txt at %s returned HTTP %d — treating as "
                           "disallowed", url, r.status_code)
            return None

        rp = urllib.robotparser.RobotFileParser()
        rp.parse(r.text.splitlines())
        return rp

    def _parser_for(self, url: str):
        origin = self._origin(url)
        if origin not in self._cache:
            self._cache[origin] = self._fetch(origin)
        return self._cache[origin]

    # -- public ------------------------------------------------------------

    def can_fetch(self, url: str) -> bool:
        if not self.respect:
            return True
        rp = self._parser_for(url)
        if rp is None:
            return False                      # fail closed
        allowed = rp.can_fetch(self.user_agent, url)
        if not allowed:
            logger.info("robots.txt disallows %s for %r", url, self.user_agent)
        return allowed

    def crawl_delay(self, url: str) -> float | None:
        """The site's requested delay, if it published one."""
        if not self.respect:
            return None
        rp = self._parser_for(url)
        if rp is None:
            return None
        try:
            d = rp.crawl_delay(self.user_agent)
        except Exception:
            return None
        return float(d) if d is not None else None


class RobotsDisallowed(RuntimeError):
    """Raised when a fetch is refused by robots.txt.

    A distinct type so callers can tell "the site said no" apart from "the
    request failed", and count them separately in a crawl summary.
    """
