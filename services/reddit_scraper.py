"""Reddit scraper for Hypercrawl - re-implementing Reddit scraper with proper imports."""
from __future__ import annotations
import logging
import time
from typing import Optional

import httpx

from hypercrawl.services.base import BaseScraper, ScrapedItem
from hypercrawl.config.settings import (
    REDDIT_USER_AGENT,
    REQUEST_DELAY_SEC,
    MAX_RETRIES,
)

logger = logging.getLogger(__name__)


class RedditScraper(BaseScraper):
    """Reddit scraper for Hypercrawl.
    
    Scrapes Reddit to extract:
    - Post URLs with content
    - User information from comments
    - Comment threads
    - Community metadata
    """
    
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
    
    def _rate_limit(self):
        """Enforce delay between requests."""
        elapsed = time.time() - self.last_request_time
        if elapsed < REQUEST_DELAY_SEC:
            time.sleep(REQUEST_DELAY_SEC - elapsed)
        self.last_request_time = time.time()
    
    def _get(self, url: str, params: dict | None = None) -> dict | None:
        """Make a GET request to Reddit's JSON API with retries."""
        session = httpx.Client(headers={"User-Agent": self.user_agent})
        
        for attempt in range(1, MAX_RETRIES + 1):
            self._rate_limit()
            try:
                response = session.get(url, params=params, timeout=15, follow_redirects=True)
                if response.status_code == 429:
                    wait = int(response.headers.get("Retry-After", 60))
                    logger.warning("Rate limited, waiting %ds", wait)
                    time.sleep(wait)
                    continue
                if response.status_code == 403:
                    logger.warning("403 Forbidden for %s", url)
                    return None
                response.raise_for_status()
                return response.json()
            except httpx.HTTPStatusError as e:
                logger.warning("HTTP %d on attempt %d for %s", e.response.status_code, attempt, url)
            except Exception:
                logger.warning("Request failed attempt %d for %s", attempt, url)
            if attempt < MAX_RETRIES:
                time.sleep(2 ** attempt)
        return None
    
    def scrape_post(
        self,
        post_id: str,
        subreddit: str,
    ) -> ScrapedItem | None:
        """Scrape a single Reddit post and its comments."""
        self._rate_limit()
        
        url = f"https://www.reddit.com/r/{subreddit}/comments/{post_id}.json"
        session = httpx.Client(headers={"User-Agent": self.user_agent})
        
        try:
            response = session.get(url, timeout=30, follow_redirects=True)
            self._rate_limit()
            
            if response.status_code == 200:
                # Save post data
                post_path = Path(f"{DATA_DIR}/scraped_post_{post_id}.json")
                
                data = response.json()
                
                # Parse post
                if data.get("data", {}).get("children") and len(data["data"]["children"]) >= 2:
                    children = data["data"]["children"][1]
                    post_data = children["data"]
                    
                    post_info = {
                        "id": post_data.get("id", ""),
                        "title": post_data.get("title", ""),
                        "subreddit": post_data.get("subreddit", subreddit),
                        "author": post_data.get("author", ""),
                        "score": post_data.get("score", 0),
                        "upvote_ratio": post_data.get("upvote_ratio", 0),
                        "num_comments": post_data.get("num_comments", 0),
                        "url": post_data.get("url", ""),
                        "permalink": post_data.get("permalink", ""),
                        "age_hours": (time.time() - post_data.get("created_utc", 0)) / 3600,
                    }
                    
                    # Extract emails from comments
                    comments = []
                    for child in data["data"]["children"][1:]:
                        if child.get("kind") != "t1":
                            continue
                        c = child["data"]
                        comments.append({
                            "id": c.get("id", ""),
                            "author": c.get("author", "[deleted]"),
                            "body": c.get("body", ""),
                            "score": c.get("score", 0),
                            "email": None,  # Would need to extract from body if present
                            "permalink": f"https://reddit.com{c.get('permalink', '')}",
                            "age_hours": (time.time() - c.get("created_utc", 0)) / 3600,
                        })
                    
                    post_data["comments"] = comments
                    
                    # Save post with comments
                    with open(post_path, "w", encoding="utf-8") as f:
                        import json
                        json.dump(post_info, f, indent=2)
                    
                    logger.info("Scraped post %d: %s", post_id, post_info["title"][:50])
                    
                    return ScrapedItem(
                        content=post_info,
                        source=self.domain,
                    )
            
            else:
                logger.error("HTTP %d response from %s", response.status_code, url)
                return None
                
        except Exception as e:
            logger.error("Error scraping post %s: %s", post_id, str(e))
            return None
