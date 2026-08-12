"""Hypercrawl - Community site scraper for extracting emails from public sites."""
import logging
import os
import re as regex
import time
from pathlib import Path
from datetime import datetime

import httpx

<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
from .base import ScrapedItem, BaseScraper
from .google_drive import GoogleDriveStorage
=======
from services.base import ScrapedItem, BaseScraper
from services.google_drive import GoogleDriveStorage
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
from services.base import ScrapedItem, BaseScraper
from services.google_drive import GoogleDriveStorage
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
from services.base import ScrapedItem, BaseScraper
from services.google_drive import GoogleDriveStorage
>>>>>>> c9c4f08 (chore: put the community scraper under version control)

logger = logging.getLogger(__name__)


class CommunitySite:
    """Represents a community site to scrape."""
    
    def __init__(self, domain: str):
        self.domain = domain

    def get_members_url(self) -> str:
        """Get URL for community members page."""
        return f"https://{self.domain}/community/members"


class CommunityScraper(BaseScraper):
    """Scrapes public community sites for member emails and saves to Google Drive."""

<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
    def __init__(self, domain: str, name: str = "hypercrawl", user_agent: str = None,
                 rate_limit_seconds: float = 2.0, respect_robots: bool = True):
        super().__init__(name=name, rate_limit_seconds=rate_limit_seconds,
                         respect_robots=respect_robots,
                         user_agent=user_agent or self._get_default_user_agent())
=======
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
    def __init__(self, domain: str, name: str = "hypercrawl", user_agent: str = None):
        super().__init__(name=name)
        self.domain = domain
        self.user_agent = user_agent
<<<<<<< HEAD
<<<<<<< HEAD
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
        self.site = CommunitySite(domain=domain)
        self.drive_storage = GoogleDriveStorage(
            account_email=os.environ.get("GOOGLE_ACCOUNT", 
                os.environ.get("TMN_GOOGLE_ACCOUNT", 
                    os.environ.get("TMN__GOOGLE_ACCOUNT", "shawn@teamnebula.ai"))))

    def _get_default_user_agent(self) -> str:
        """Get a user agent that won't trigger blocks."""
        return ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) "
                "Chrome/131.0.0.0 Safari/537.36")

<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
=======
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
    def _rate_limit(self):
        """Enforce delay between requests."""
        time.sleep(2)

<<<<<<< HEAD
<<<<<<< HEAD
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
    def extract_emails_from_text(self, text: str) -> list[str]:
        """Extract valid emails from text using smart filtering."""
        EMAIL_RE = regex.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
        ASSET_SUFFIXES = (".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".avif",
                          ".css", ".js", ".mjs", ".map", ".woff", ".woff2", ".ttf", ".ico")
        JUNK_DOMAINS = ("example.com", "example.org", "example.net", "sentry.io", "localhost")
        JUNK_LOCALPARTS = ("noreply", "no-reply", "donotreply", "do-not-reply")
        
        seen: dict[str, None] = {}
        for match in EMAIL_RE.findall(text or ""):
            value = match.lower()
            if value.endswith(ASSET_SUFFIXES):
                continue
            local, _, domain = value.partition("@")
            if local in JUNK_LOCALPARTS:
                continue
            if domain in JUNK_DOMAINS or any(domain.endswith("." + d) for d in JUNK_DOMAINS):
                continue
            if not local or not domain or ".." in domain or domain.startswith(("-", ".")):
                continue
            seen.setdefault(value, None)
        return list(seen)

    def scrape(self, page: int = 1) -> ScrapedItem | None:
        """Scrape a single page of public community sites for member emails."""
<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
=======
        self._rate_limit()
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
        self._rate_limit()
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
        self._rate_limit()
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
        url = f"https://{self.domain}/community/members"
        params = {"page": page} if page > 1 else None
        
        session = httpx.Client(headers={
            "Accept": "text/html,application/xhtml+xml,application/json;q=0.9,image/webp,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
            "User-Agent": self.user_agent or self._get_default_user_agent(),
            "Cache-Control": "no-cache",
        })

        try:
<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
            # polite_get checks robots.txt, honours any Crawl-delay, then throttles.
            response = self.polite_get(session, url, params=params, timeout=30,
                                       follow_redirects=True)
=======
            response = session.get(url, params=params, timeout=30, follow_redirects=True)
            self._rate_limit()
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
            response = session.get(url, params=params, timeout=30, follow_redirects=True)
            self._rate_limit()
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
            response = session.get(url, params=params, timeout=30, follow_redirects=True)
            self._rate_limit()
>>>>>>> c9c4f08 (chore: put the community scraper under version control)

            if response.status_code == 200:
                html_path = Path(f"/tmp/hypercrawl_scrape_{self.domain}_{page}.html")
                with open(html_path, "w", encoding="utf-8") as f:
                    f.write(response.text)

                logger.info("Scraped community page from: %s (page %d)", self.domain, page)
                emails = self.extract_emails_from_text(response.text)
                logger.info("Page %d: Extracted %d emails", page, len(emails))

                return ScrapedItem(
                    content={"emails": emails, "source": self.domain, "page": page},
                    source=self.domain,
                )

            else:
                logger.warning("Community site HTTP %d response on page %d - may be private", 
                              response.status_code, page)
                return None

        except Exception as e:
            logger.error("Error scraping page %d: %s", page, str(e))
            return None
    
    def scrape_with_drive_save(self, max_pages: int = 5) -> ScrapedItem | None:
        """Scrape all pages and automatically save to Google Drive."""
        items = []
        
        for page in range(1, max_pages + 1):
            item = self.scrape(page=page)
            if item:
                items.append(item)
            else:
                logger.info("Page %d returned nothing; stopping", page)
                break
        
        if not items:
            logger.warning("No pages scraped successfully")
            return None
        
        seen_emails = {}
        for item in items:
            for email in item.content.get("emails", []):
                seen_emails[email.lower()] = email
        
        all_emails = list(seen_emails.values())
        
        if all_emails:
            timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
            filename = f"hypercrawl_{self.domain}_{timestamp}.txt"
            self.drive_storage.save_to_drive(all_emails, filename)
            logger.info("Total unique emails from %s: %d", self.domain, len(all_emails))

        return ScrapedItem(
            content={"emails": all_emails, "source": self.domain, "total_pages": len(items)},
            source=self.domain,
        )

    def __call__(self, max_pages: int = 5) -> ScrapedItem | None:
        """Convenience method - scrape with Google Drive save."""
        return self.scrape_with_drive_save(max_pages=max_pages)
