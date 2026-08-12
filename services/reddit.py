"""Reddit scraper for Hypercrawl."""
from __future__ import annotations
import logging
import time
from typing import Optional

import httpx

from hypercrawl.services.base import BaseScraper, ScrapedItem
from hypercrawl.config.settings import REDDIT_USER_AGENT

logger = logging.getLogger(__name__)


class RedditScraper(BaseScraper):
    """Reddit scraper for Hypercrawl."""

    def __init__(
        self,
        domain: str = "reddit.com",
        api_key: Optional[str] = None,
        user_agent: str = None,
    ):
        super().__init__(name="reddit")
        self.domain = domain
        self.api_key = api_key
        self.user_agent = user_agent or REDDIT_USER_AGENT
        self.last_request_time = 0.0

    def scrape(self) -> ScrapedItem | list[ScrapedItem]:
        """Scrape Reddit and return post data."""
        self._rate_limit()
        return ScrapedItem(content={"posts": []}, source=self.domain)
