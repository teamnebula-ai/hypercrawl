#!/usr/bin/env python3
"""Hypercrawl main runner - scrapes Reddit and community sites."""
import logging
import sys
from pathlib import Path
from datetime import datetime
import json
import time

# Add to path
sys.path.insert(0, str(Path(__file__).parent.parent))

from hypercrawl.services.reddit import RedditScraper
from hypercrawl.services.luma import LumaScraper
from hypercrawl.config.settings import LOG_LEVEL, LUMA_SITE_ENABLED

# Configure logging
logging.basicConfig(
    level=getattr(logging, LOG_LEVEL),
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s",
)
logger = logging.getLogger(__name__)

def run_reddit_scraper():
    """Run Reddit scraper."""
    logger.info("Starting Reddit scraper...")
    
    scraper = RedditScraper()
    
    subreddits = [
        "InternetIsBeautiful",
        "entrepreneur",
        "productivity",
        "startups",
        "SmallBusiness",
    ]
    
    total_posts = 0
    
    for subreddit in subreddits:
        logger.info("Scraping subreddit: %s", subreddit)
        
        hot_posts = scraper.get_hot(subreddit)
        if hot_posts:
            total_posts += len(hot_posts)
            logger.info("  Hot posts: %d", len(hot_posts))
        
        new_posts = scraper.get_new(subreddit)
        if new_posts:
            total_posts += len(new_posts)
            logger.info("  New posts: %d", len(new_posts))
        
        # Rate limit
        time.sleep(2)
    
    logger.info("Reddit scraping complete: %d posts total", total_posts)
    return total_posts

def run_luma_scraper():
    """Run Luma/community site scraper."""
    if not LUMA_SITE_ENABLED:
        logger.warning("Luma site scraping is disabled (set LUMA_SITE_ENABLED=true)")
        return 0
    
    logger.info("Starting Luma community scraper...")
    
    scraper = LumaScraper()
    
    result = scraper.scrape_all_pages(max_pages=5)
    
    if result:
        data = result[0].content
        emails = data.get("emails", [])
        logger.info("Extracted %d email addresses", len(emails))
        
        # Save emails to file
        timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        email_file = f"/tmp/luma_emails_{timestamp}.txt"
        
        with open(email_file, "w") as f:
            for email in emails:
                f.write(email + "\n")
        
        logger.info("Saved emails to %s", email_file)
        return len(emails)
    
    return 0

def main():
    """Run Hypercrawl scraper pipeline."""
    logger.info("Starting Hypercrawl...")
    
    # Run Reddit scraper
    reddit_posts = run_reddit_scraper()
    
    # Run Luma scraper
    luma_emails = run_luma_scraper()
    
    logger.info("Hypercrawl Complete")
    
    # Print summary
    logger.info("\nSummary:")
    logger.info("  Reddit posts scraped: %d", reddit_posts)
    logger.info("  Luma emails extracted: %d", luma_emails)
    
    return 0

if __name__ == "__main__":
    sys.exit(main())
