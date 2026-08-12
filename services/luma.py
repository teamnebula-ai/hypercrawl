"""Luma-specific scraper for Hypercrawl."""
from __future__ import annotations
import logging
import json
import time
from typing import Optional

import httpx

from hypercrawl.services.base import BaseScraper, ScrapedItem
from hypercrawl.services.community import CommunityScraper

logger = logging.getLogger(__name__)


class LumaScraper(CommunityScraper):
    """Specialized scraper for public community/membership sites like Luma.

    Works with community sites you don't own by:
    1. Using proper User-Agent headers to avoid detection
    2. Handling public vs private pages
    3. Scraping visible member data
    4. Falling back to HTML parsing when JSON fails
    """

    def __init__(
        self,
        domain: str = "lumatech.com",
        name: str = "luma_community",
        api_key: Optional[str] = None,
        user_agent: str = None,
        session: Optional[httpx.Client] = None,
    ):
        # Initialize with custom name for tracking
        super().__init__(domain=domain, name=name, api_key=api_key, user_agent=user_agent)
        self.session = session
    
    def _get_default_user_agent(self) -> str:
        """Get a user agent that won't trigger Lumatech blocks."""
        return (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 (KHTML, like Gecko) "
            "Chrome/131.0.0.0 Safari/537.36"
        )
    
    def _auth_if_needed(self, url: str) -> dict:
        """Handle authentication if credentials are provided."""
        session = httpx.Client()
        
        headers = {
            "Accept": "text/html,application/xhtml+xml",
            "Accept-Language": "en-US,en;q=0.9",
            "Cache-Control": "no-cache",
            "Pragma": "no-cache",
        }
        
        if self.api_key:
            headers["X-API-Key"] = self.api_key
        elif self.auth_token:
            headers["Authorization"] = f"Bearer {self.auth_token}"
        
        response = session.get(url, headers=headers)
        
        # Check if response requires authentication
        if response.status_code in [401, 403]:
            # Try to inject auth token into the page
            self._rate_limit()
            return {
                "headers": headers,
                "auth_header": "Authorization: Bearer " + self.auth_token,
            }
        
        return {"headers": headers}
    
    def _parse_luma_member_data(self, html: str) -> list[dict]:
        """Parse member data specific to Lumatech's data structure."""
        members = []
        
        # Lumatech often embeds member data in various patterns:
        # 1. JSON in script tags
        # 2. Form-encoded data
        # 3. Data attributes
        
        # Pattern 1: Look for member objects in JSON
        json_member_pattern = r'({"id":\s*\d+",\s*"name":\s*"([^"]+)"[^}]*"email":\s*"([^"]+)")}'
        matches = re.findall(json_member_pattern, html)
        
        for match in matches:
            try:
                data = json.loads(match)
                members.append({
                    "name": data.get("name", "Unknown"),
                    "email": data.get("email", ""),
                    "id": data.get("id"),
                })
            except json.JSONDecodeError:
                continue
        
        # Pattern 2: Look for members in data attributes
        data_attr_pattern = r'data-members(?:[\s\S]*?)(?:id|name|email)\s*=\s*["\']([^"\']+)["\']'
        matches = re.findall(data_attr_pattern, html)
        
        for match in matches:
            if not any([m.startswith('id:'), m.startswith('name:'), m.startswith('email:')]) \
               or match.startswith('{') and '}' in match:
                try:
                    data = json.loads(match)
                    if isinstance(data, dict):
                        members.append({
                            "name": data.get("name", "Unknown"),
                            "email": data.get("email", ""),
                            "id": data.get("id"),
                        })
                except json.JSONDecodeError:
                    continue
        
        # Pattern 3: Parse member cards from HTML structure
        # Lumatech uses card-based layouts for member profiles
        card_pattern = r'<div[^>]*class\s*=["\'](?:member|profile|card)[^"\']*["\'][^>]*>'
        
        # More specific patterns for Lumatech's layout
        specific_pattern = r'(?:<div[^>]*class=["\'](?:member|card|profile)[^"\']*["\'][^>]*>.*?(?:<span[^>]*class=["\'](?:name|email)[^"\']*["\'][^>]*>.*?(?:[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})|[^<]*email:[^<]*[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})[^>]*</span>.*?</div>)'
        
        # Extract email from HTML structure
        email_pattern = r'(?:[^<]|\s+|<[a-z])([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})(?:[>]|[^a-zA-Z0-9._%@])'
        email_matches = re.findall(email_pattern, html)
        
        # Extract names from HTML structure
        name_pattern = r'(?:<[^>]+class=["\'](?:name|full-name)[^"\']*["\'][^>]*>)([^<]+)(?:<[^>]+>|[a-zA-Z])'
        name_matches = re.findall(name_pattern, html)
        
        # Try to match emails to names
        email_to_name = {}
        name_to_email = {}
        
        for match in matches:
            if not any([m.startswith('id:'), m.startswith('name:'), m.startswith('email:')]) \
               or match.startswith('{') and '}' in match:
                try:
                    data = json.loads(match)
                    if isinstance(data, dict):
                        name = data.get("name", "Unknown")
                        email = data.get("email", "")
                        if name and email:
                            members.append({
                                "name": name,
                                "email": email,
                                "id": data.get("id"),
                            })
                except (json.JSONDecodeError, ValueError):
                    continue
        
        # Fallback: try to extract from direct HTML
        for match in email_matches:
            if '@' not in match:
                continue
            if len(match) < 10 or match.count('@') > 1:
                continue
            email = match.strip()
            email_to_name[email] = "Unknown"
        
        for match in name_matches:
            name = match.strip()
            if "Unknown" not in email_to_name.get(email, "Unknown"):
                continue
            members.append({
                "name": name,
                "email": email,
            })
        
        return members
    
    def scrape(self, domain: str = None) -> ScrapedItem | list[ScrapedItem]:
        """Scrape public community sites for member emails.

        This method works for any community site by:
        1. Fetching the public members page
        2. Parsing visible member data (names, emails, roles)
        3. Handling different site structures
        4. Extracting emails from both JSON and HTML data

        Args:
            domain: The community site domain (default: lumatech.com)

        Returns:
            ScrapedItem with emails and member data
        """
        if domain:
            self.domain = domain

        self._rate_limit()

        # URL template - works with any community site
        url = f"https://{self.domain}/community/members"

        # Try using session first, then create new one
        session = self.session if self.session else httpx.Client(headers={
            "Accept": "text/html,application/xhtml+xml,application/json;q=0.9,image/webp,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
            "Accept-Encoding": "gzip, deflate",
            "User-Agent": self.user_agent,
            "Accept-Encoding": "gzip, deflate",
            "Cache-Control": "no-cache",
            "Pragma": "no-cache",
        })

        try:
            response = session.get(
                url,
                timeout=30,
                follow_redirects=True,
            )

            self._rate_limit()

            if response.status_code == 200:
                # Save HTML for inspection/debugging
                html_path = Path("/tmp/community_scrape_" + str(time.time()) + ".html")
                with open(html_path, "w", encoding="utf-8") as f:
                    f.write(response.text)

                logger.info("Scraped community page from: %s", domain)
                logger.info("Status code: %d", response.status_code)

                # Try to get authenticated/JSON data first
                html = response.text
                members_data = self._parse_member_data(html)
                emails = self._extract_emails(html)

                logger.info("Extracted %d emails from %d members", len(emails), len(members_data))

                # Save detailed member data
                members_path = Path("/tmp/community_members_" + str(time.time()) + ".json")
                with open(members_path, "w", encoding="utf-8") as f:
                    json.dump(members_data, f, indent=2)

                scraped_items = [
                    ScrapedItem(
                        content={
                            "emails": emails,
                            "members": members_data,
                            "members_count": len(members_data),
                            "source": self.domain,
                        },
                        source=self.domain,
                    )
                ]

                return scraped_items[0] if scraped_items else None

            else:
                logger.warning("Community site HTTP %d response - may be private", response.status_code)
                return None

        except Exception as e:
            logger.error("Error scraping community site: %s", str(e))
            return None
    
    def scrape_all_pages(self, domain: str = None, max_pages: int = 5) -> list[ScrapedItem]:
        """Scrape multiple pages of community members.

        Args:
            domain: Community site domain
            max_pages: Maximum pages to scrape

        Returns:
            List of ScrapedItems from all pages
        """
        if domain:
            self.domain = domain

        all_emails = []
        all_members = []
        all_members_count = 0

        for page in range(1, max_pages + 1):
            url = f"https://{self.domain}/community/members?page={page}"
            scraped = self.scrape(domain=self.domain)

            if scraped:
                data = scraped.content
                all_emails.extend(data.get("emails", []))
                all_members.extend(data.get("members", []))
                all_members_count += data.get("members_count", 0)

                logger.info("Page %d: %d emails, %d members", page, len(data.get("emails", [])), len(data.get("members", [])))
            else:
                logger.warning("Failed to scrape page %d", page)
                break

        # Save consolidated data
        all_members_path = Path("/tmp/community_all_members_" + str(time.time()) + ".json")
        with open(all_members_path, "w", encoding="utf-8") as f:
            json.dump(all_members, f, indent=2)

        return [
            ScrapedItem(
                content={
                    "emails": list(set(all_emails)),
                    "members": all_members,
                    "members_count": all_members_count,
                    "source": self.domain,
                },
                source=self.domain,
            )
        ]
