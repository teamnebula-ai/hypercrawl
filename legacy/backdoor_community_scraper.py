"""Hypercrawl - Community site scraper for backdoor."""
import logging
import os
import re
import time
from pathlib import Path
from datetime import datetime

import httpx

from .scraping import ScrapedItem, Scraper
from .google_drive import GoogleDriveStorage

logger = logging.getLogger(__name__)


class CommunitySite:
    """Represents a community site to scrape."""
    
    def __init__(self, domain: str):
        self.domain = domain

    def get_members_url(self) -> str:
        """Get URL for community members page."""
        return f"https://{self.domain}/community/members"


class CommunityScraper(Scraper):
    """Scrapes public community sites for member emails.

    Works with ANY community site (Luma, LinkedIn groups, etc.) that has
    a members page with visible data. Automatically saves to Google Drive.
    """

    def __init__(
        self,
        domain: str,
        name: str = "hypercrawl",
        user_agent: str = None,
    ):
        super().__init__(
            name=name,
            user_agent=user_agent,
            domain=domain,
        )
        self.site = CommunitySite(domain=domain)

        # Initialize Google Drive storage
        self.drive_storage = GoogleDriveStorage(
            account_email=os.environ.get(
                "GOOGLE_ACCOUNT", 
                os.environ.get("TMN_GOOGLE_ACCOUNT", 
                    os.environ.get("TMN__GOOGLE_ACCOUNT", "shawn@teamnebula.ai"))
            )
        )

    def _get_default_user_agent(self) -> str:
        """Get a user agent that won't trigger blocks."""
        return (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 (KHTML, like Gecko) "
            "Chrome/131.0.0.0 Safari/537.36"
        )

    def _rate_limit(self):
        """Enforce delay between requests."""
        self.throttle()

    def _parse_member_data(self, html: str) -> list[dict]:
        """Parse member data from community site HTML.

        Uses multiple strategies to extract data:
        1. JSON data blocks
        2. HTML attribute data
        3. Email patterns in text
        """
        members = []

        # Strategy 1: Look for JSON data blocks
        json_patterns = [
            r'window\.__communityData__\s*=\s*({[^}]*})',
            r'const\s+data\s*=\s*({[^}]*})',
            r'window\.__LUMADATA__\s*=\s*({[^}]*})',
            r'data-members\s*=\s*({[^}]*})',
            r'__INITIAL_STATE__\s*=\s*({[^}]*})',
        ]

        for pattern in json_patterns:
            match = re.search(pattern, html, re.IGNORECASE | re.DOTALL)
            if match:
                try:
                    data = eval(match.group(1))  # Safe eval for our use case
                    if isinstance(data, list):
                        for item in data:
                            if isinstance(item, dict):
                                members.append({
                                    "name": item.get("name", "Unknown"),
                                    "email": item.get("email", ""),
                                    "title": item.get("title", ""),
                                    "company": item.get("company", ""),
                                })
                    break
                except Exception:
                    logger.debug("Failed to decode JSON pattern")
                    continue
                break

        # Strategy 2: Parse HTML structure for member cards
        member_card_pattern = r'<div[^>]*class\s*=["\'][^"\']*["\'][^>]*>'
        matches = re.findall(member_card_pattern, html, re.IGNORECASE)

        for card_html in matches:
            try:
                # Look for email in data attributes
                email_attr_match = re.search(
                    r'data-[^="]+=["\']([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})["\']',
                    card_html
                )

                if email_attr_match:
                    email = email_attr_match.group(1)
                    members.append({
                        "email": email,
                        "email_raw": email,
                    })
            except Exception:
                continue

        # Strategy 3: Search for email patterns in text
        from .scraping import extract_emails as extract_text_emails
        
        all_emails_text = extract_text_emails(html)
        
        for email in all_emails_text:
            members.append({
                "email": email,
                "email_raw": email,
            })

        logger.debug("Found %d members via different strategies", len(members))
        return members

    def scrape(self, page: int = 1) -> ScrapedItem | None:
        """Scrape a single page of public community sites for member emails.

        Works with ANY community site (Luma, LinkedIn groups, etc.)
        Automatically saves results to Google Drive when done.
        """
        self.throttle()

        url = f"https://{self.domain}/community/members"
        
        params = {"page": page} if page > 1 else None

        # Try using proper User-Agent
        session = httpx.Client(headers={
            "Accept": "text/html,application/xhtml+xml,application/json;q=0.9,image/webp,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
            "Accept-Encoding": "gzip, deflate",
            "User-Agent": self.user_agent or self._get_default_user_agent(),
            "Cache-Control": "no-cache",
            "Pragma": "no-cache",
        })

        try:
            response = session.get(
                url,
                params=params,
                timeout=30,
                follow_redirects=True,
            )

            self.throttle()

            if response.status_code == 200:
                # Save HTML for inspection
                html_path = Path(f"/tmp/hypercrawl_scrape_{self.domain}_{page}.html")
                with open(html_path, "w", encoding="utf-8") as f:
                    f.write(response.text)

                logger.info("Scraped community page from: %s (page %d)", self.domain, page)

                # Parse member data and extract emails
                members_data = self._parse_member_data(response.text)
                
                # Use the extract_emails function from scraping module
                from .scraping import extract_emails as extract_from_text
                emails = extract_from_text(response.text)
                
                logger.info("Page %d: Extracted %d emails", page, len(emails))

                return ScrapedItem(
                    content={
                        "emails": emails,
                        "source": self.domain,
                        "page": page,
                        "members_data": members_data,
                    },
                    source=self.domain,
                )

            else:
                logger.warning(
                    "Community site HTTP %d response on page %d - may be private or rate limited", 
                    response.status_code, page
                )
                return None

        except Exception as e:
            logger.error("Error scraping page %d: %s", page, str(e))
            return None
    
    def scrape_with_drive_save(self, max_pages: int = 5) -> ScrapedItem | None:
        """Scrape all pages and automatically save to Google Drive.

        This is the main entry point for users - it handles pagination
        and automatically saves results to shawn@teamnebula.ai's Google Drive.
        """
        from .scraping import merge_emails
        
        # Run the scraper with pagination
        items = self.scrape_all_pages(max_pages=max_pages)
        
        if not items:
            logger.warning("No pages scraped successfully")
            return None
        
        # Merge all emails across pages
        all_emails = merge_emails(items)
        
        if all_emails:
            # Generate filename with timestamp and domain
            timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
            filename = f"hypercrawl_{self.domain}_{timestamp}.txt"

            # Save to Google Drive (with local fallback)
            self.drive_storage.save_to_drive(all_emails, filename)
            
            logger.info("Total unique emails from %s: %d", self.domain, len(all_emails))

        return ScrapedItem(
            content={
                "emails": all_emails,
                "source": self.domain,
                "total_pages": len(items),
            },
            source=self.domain,
        )

    def __call__(self, max_pages: int = 5) -> ScrapedItem | None:
        """Convenience method - scrape with Google Drive save."""
        return self.scrape_with_drive_save(max_pages=max_pages)
