"""Base scraper class for Hypercrawl."""
from __future__ import annotations
import logging
import time
from abc import ABC, abstractmethod
from typing import Generic, TypeVar
from dataclasses import dataclass, field

<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
from .email_utils import RateLimiter
from .robots import RobotsDisallowed, RobotsPolicy

=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
T = TypeVar("T")

logger = logging.getLogger(__name__)

<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
DEFAULT_USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
DEFAULT_RATE_LIMIT_SECONDS = 2.0

=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)

@dataclass
class ScrapedItem(Generic[T]):
    """Data class for scraped content."""
    content: T
    source: str
    timestamp: float = field(default_factory=time.time)


class BaseScraper(ABC):
<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
    """Base class for all scrapers in Hypercrawl.

    Carries the two politeness capabilities every scraper needs, so a new site
    adapter gets them by inheriting rather than by remembering:

    ``respect_robots`` -- check robots.txt before each fetch, defaulting to
    respecting it. Ignoring it must be an explicit act.

    ``rate_limit_seconds`` -- configurable spacing between requests, replacing
    the hardcoded ``time.sleep(2)`` each scraper used to carry its own copy of.
    It sleeps only the *remaining* gap, so a slow page that already covered the
    interval costs nothing extra.

    A site's own ``Crawl-delay`` wins when it is longer than the configured
    value: the site is telling you its limit, and honouring it is both polite
    and the cheapest way to avoid being blocked.
    """

    def __init__(
        self,
        name: str = "base",
        rate_limit_seconds: float = DEFAULT_RATE_LIMIT_SECONDS,
        respect_robots: bool = True,
        user_agent: str | None = None,
    ):
        self.name = name
        self.user_agent = user_agent or DEFAULT_USER_AGENT
        self.rate_limit_seconds = rate_limit_seconds
        self.respect_robots = respect_robots
        self.robots = RobotsPolicy(user_agent=self.user_agent, respect=respect_robots)
        self._limiter = RateLimiter(rate_limit_seconds)

    # -- politeness --------------------------------------------------------

    def _rate_limit(self) -> None:
        """Space this request from the last one. Safe to call before every fetch."""
        self._limiter.throttle()

    def ensure_allowed(self, url: str) -> None:
        """Raise RobotsDisallowed unless robots.txt permits this URL.

        Call before fetching. Raising rather than returning False keeps the
        refusal impossible to ignore by accident at a call site.
        """
        if not self.robots.can_fetch(url):
            raise RobotsDisallowed(f"robots.txt disallows {url}")

    def polite_get(self, client, url: str, **kwargs):
        """robots check, then throttle, then fetch. The one call sites should use.

        Ordering matters: check first so a disallowed URL costs no sleep, and
        throttle second so the pause sits immediately before the request it
        is actually pacing.
        """
        self.ensure_allowed(url)
        delay = self.robots.crawl_delay(url)
        if delay and delay > self._limiter.rate_limit_seconds:
            logger.info("honouring site Crawl-delay of %ss for %s (configured %ss)",
                        delay, url, self._limiter.rate_limit_seconds)
            self._limiter.rate_limit_seconds = delay
        self._rate_limit()
        return client.get(url, **kwargs)

    # -- contract ----------------------------------------------------------

=======
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
    """Base class for all scrapers in Hypercrawl."""
    
    def __init__(self, name: str = "base"):
        self.name = name
    
<<<<<<< HEAD
<<<<<<< HEAD
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
    @abstractmethod
    def scrape(self) -> ScrapedItem | list[ScrapedItem]:
        """Perform scraping and return content."""
        pass
<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD

=======
    
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
    
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
    
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
    def __call__(self) -> ScrapedItem | list[ScrapedItem]:
        """Convenience method to call the scrape function."""
        return self.scrape()
