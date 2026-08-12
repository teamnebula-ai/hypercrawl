"""Community site scraper for platforms like Luma."""
from __future__ import annotations
import logging
import json
import re
import time
from typing import Optional
from pathlib import Path

import httpx

<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
from .base import BaseScraper, ScrapedItem
=======
from hypercrawl.services.base import BaseScraper, ScrapedItem
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
from hypercrawl.services.base import BaseScraper, ScrapedItem
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
from hypercrawl.services.base import BaseScraper, ScrapedItem
>>>>>>> c9c4f08 (chore: put the community scraper under version control)

logger = logging.getLogger(__name__)


class CommunityScraper(BaseScraper):
    """Scrapes community/membership sites like Luma.
    
    This scraper is designed to:
    1. Navigate community sites that require authentication or dynamic loading
    2. Parse member profiles to extract email addresses
    3. Handle pagination to get all available members
    4. Respect rate limits and terms of service
    """
    
    def __init__(
        self,
        domain: str = "lumatech.com",
        name: str = "community",
        api_key: Optional[str] = None,
        user_agent: str = None,
<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
        rate_limit_seconds: float = 2.0,
        respect_robots: bool = True,
    ):
        super().__init__(
            name=name,
            rate_limit_seconds=rate_limit_seconds,
            respect_robots=respect_robots,
            user_agent=user_agent or self._get_default_user_agent(),
        )
        self.domain = domain
        self.api_key = api_key
=======
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
    ):
        super().__init__(name=name)
        self.domain = domain
        self.api_key = api_key
        self.user_agent = user_agent or self._get_default_user_agent()

        # Rate limiting
        self.last_request_time = 0
        self.RATE_LIMIT_DELAY = 2  # seconds between requests
<<<<<<< HEAD
<<<<<<< HEAD
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
        
    def _get_default_user_agent(self) -> str:
        """Get a default user agent that won't trigger blocks."""
        return (
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
            "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 "
            "Safari/537.36"
        )
    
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
        elapsed = time.time() - self.last_request_time
        if elapsed < self.RATE_LIMIT_DELAY:
            time.sleep(self.RATE_LIMIT_DELAY - elapsed)
        self.last_request_time = time.time()
    
<<<<<<< HEAD
<<<<<<< HEAD
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
    def _extract_emails(self, text: str) -> list[str]:
        """Extract email addresses from text using multiple patterns."""
        emails = []
        
        # Pattern 1: standard email
        pattern1 = r'[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}'
        emails.extend(re.findall(pattern1, text))
        
        # Pattern 2: linkedin format
        pattern2 = r'[a-zA-Z0-9._%+-]+\.?[a-zA-Z0-9._%+-]+\.[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}'
        emails.extend(re.findall(pattern2, text))
        
        # Pattern 3: full name + email
        pattern3 = r'([a-zA-Z]+\.[a-zA-Z]+\.[a-zA-Z]+)\s+([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})'
        emails.extend(re.findall(pattern3, text))
        
        return list(set(emails))  # Remove duplicates
    
    def scrape(self) -> ScrapedItem | list[ScrapedItem]:
        """Scrape community members and extract emails."""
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
        session = httpx.Client(headers={"User-Agent": self.user_agent})
        
        try:
<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
            # polite_get checks robots.txt, honours any Crawl-delay, then throttles.
            response = self.polite_get(
                session,
=======
            # Attempt to fetch the page
            response = session.get(
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
            # Attempt to fetch the page
            response = session.get(
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
            # Attempt to fetch the page
            response = session.get(
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
                url,
                timeout=30,
                follow_redirects=True,
                headers={
                    "Accept": "text/html,application/xhtml+xml,application/pdf",
                    "Accept-Language": "en-US,en;q=0.9",
                    "Cache-Control": "no-cache",
                    "Pragma": "no-cache",
                }
            )
            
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
            if response.status_code == 200:
                # Save HTML for debugging/inspection
                html_path = Path("/tmp/community_scrape_" + str(time.time()) + ".html")
                with open(html_path, "w", encoding="utf-8") as f:
                    f.write(response.text)
                
                logger.info("Community page scraped successfully: %s", url)
                
                # Parse HTML for member profiles
                members_data = self._parse_member_profiles(response.text)
                
                # Extract emails from profiles
                emails = self._extract_emails(response.text)
                
                logger.info("Found %d email addresses", len(emails))
                
                # Return scraped data
                scraped_items = [
                    ScrapedItem(
                        content={"emails": emails, "members_count": len(members_data)},
                        source=self.domain,
                    )
                ]
                
                return scraped_items[0] if scraped_items else None
                
            else:
                logger.error("HTTP %d response from %s", response.status_code, url)
                return None
                
        except Exception as e:
            logger.error("Error scraping community site: %s", str(e))
            return None
    
    def _parse_member_data(self, html: str) -> list[dict]:
        """Parse member data from community site HTML.

        This method uses multiple strategies to extract member data:
        1. JSON data embedded in page
        2. Form-encoded data
        3. Attribute data
        4. Direct HTML structure

        Args:
            html: HTML content from community site

        Returns:
            List of member dictionaries with email data
        """
        members = []

        # Strategy 1: Look for JSON data blocks
        # Many community sites embed member data in JSON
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
                    data = json.loads(match.group(1))
                    # Check if it's a list or dictionary
                    if isinstance(data, list):
                        for item in data:
                            if isinstance(item, dict):
                                members.append({
                                    "name": item.get("name", item.get("displayName", item.get("fullName", "Unknown")), "Unknown"),
                                    "email": item.get("email", item.get("emailAddress", item.get("contactEmail", "")), ""),
                                    "title": item.get("title", item.get("position", item.get("role", "")), ""),
                                    "company": item.get("company", item.get("organization", item.get("affiliation", "")), ""),
                                    "id": item.get("id", item.get("userId", "")),
                                })
                    elif isinstance(data, dict) and "members" in data:
                        for item in data.get("members", []):
                            if isinstance(item, dict):
                                members.append({
                                    "name": item.get("name", "Unknown"),
                                    "email": item.get("email", ""),
                                    "title": item.get("title", ""),
                                    "company": item.get("company", ""),
                                })
                    break
                except json.JSONDecodeError:
                    logger.debug("Failed to decode JSON pattern")
                    continue

        # Strategy 2: Parse HTML structure for member cards
        # Look for common community site patterns
        member_card_pattern = r'<div[^>]*class\s*=["\'][^"\']*["\'][^>]*>'
        matches = re.findall(member_card_pattern, html, re.IGNORECASE)

        for card_html in matches:
            # Extract common attributes from the card
            try:
                # Look for email attribute directly
                email_attr_pattern = r'data-[\w-]+=["\'][a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}["\']'
                email_match = re.search(email_attr_pattern, card_html)

                if email_match:
                    email = email_match.group(1)

                    # Try to get name from various patterns
                    name_patterns = [
                        r'data-name=["\']([^"\']+)["\']',
                        r'data-full-name=["\']([^"\']+)["\']',
                        r'<span[^>]*class=["\'][^"\']*(?:name|person)[^"\']*["\'][^>]*>.*?([^<]+)</span>',
                    ]

                    name = "Unknown"
                    for p in name_patterns:
                        name_match = re.search(p, card_html, re.IGNORECASE)
                        if name_match:
                            name = name_match.group(1)
                            break

                    if name and email:
                        members.append({
                            "name": name,
                            "email": email,
                            "email_raw": email,
                        })
            except Exception as e:
                continue

        # Strategy 3: Search for email patterns in text
        # Community sites often have emails in visible text
        email_pattern = r'[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}'
        all_emails = re.findall(email_pattern, html)

        # Try to match emails to member data
        for email in all_emails:
            # Skip if email is a link pattern (e.g., mailto:)
            if "mailto:" in email.lower() or "mailto:" in email:
                continue
            members.append({
                "email": email,
                "email_raw": email,
            })

        logger.debug("Found %d members via different strategies", len(members))
        return members
    
    def scrape_all_pages(self, max_pages: int = 10) -> list[ScrapedItem]:
        """Scrape multiple pages of community members.
        
        Args:
            max_pages: Maximum number of pages to scrape
            
        Returns:
            List of scraped items from all pages
        """
        all_emails = []
        all_members_count = 0
        
        for page in range(1, max_pages + 1):
            url = f"{self.domain}/community/members?page={page}"
            scraped = self.scrape()
            
            if scraped:
                data = scraped.content
                all_emails.extend(data.get("emails", []))
                all_members_count += data.get("members_count", 0)
                
                logger.info("Page %d: %d emails extracted", page, len(data.get("emails", [])))
            else:
                logger.warning("Failed to scrape page %d", page)
                break
        
        return [
            ScrapedItem(
                content={"emails": all_emails, "members_count": all_members_count},
                source=self.domain,
            )
        ]
