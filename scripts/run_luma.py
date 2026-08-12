#!/usr/bin/env python3
"""Run community site scraper for Hypercrawl.

This scraper works with ANY community site (Luma, LinkedIn groups,
Discord communities, etc.) that has a members page.
"""
import logging
import sys
import os
from pathlib import Path
from datetime import datetime
import time

# Add to path
sys.path.insert(0, str(Path(__file__).parent.parent))

from hypercrawl.services.luma import LumaScraper
from hypercrawl.config.settings import LOG_LEVEL, LUMA_SITE_ENABLED

# Configure logging
logging.basicConfig(
    level=getattr(logging, LOG_LEVEL),
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s",
)
logger = logging.getLogger(__name__)

def main():
    """Run the community scraper for member emails."""
    # Check if Luma/Community scraping is enabled
    if not LUMA_SITE_ENABLED:
        logger.warning("Community site scraping is disabled (set LUMA_SITE_ENABLED=true)")
        return

    # Get community site from environment or use default
    community_site = os.environ.get("COMMUNITY_SITE", "lumatech.com")

    logger.info(f"Starting community site scraping for: {community_site}")

    # Initialize scraper with the community site
    scraper = LumaScraper(domain=community_site)

    # Run scraper to get emails
    result = scraper.scrape_all_pages(domain=community_site, max_pages=5)

    if result:
        data = result[0].content
        emails = data.get("emails", [])
        logger.info(f"Extracted {len(emails)} email addresses from community site", domain)

        # Save emails to file
        timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        email_file = f"/tmp/community_emails_{timestamp}.txt"

        with open(email_file, "w") as f:
            for email in emails:
                f.write(email + "\n")
        logger.info(f"Saved emails to {email_file}")

        # Also save members data
        members_file = f"/tmp/community_members_{timestamp}.json"
        with open(members_file, "w") as f:
            json.dump(data.get("members", []), f, indent=2)

    logger.info("Community scraping complete")

if __name__ == "__main__":
    import json
    main()
