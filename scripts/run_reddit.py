#!/usr/bin/env python3
"""Run Reddit scraper for Hypercrawl."""
import logging
import sys
from pathlib import Path
import time

# Add to path
sys.path.insert(0, str(Path(__file__).parent.parent))

from hypercrawl.services.reddit import RedditScraper
from hypercrawl.config.settings import LOG_LEVEL, REQUEST_DELAY_SEC

# Configure logging
logging.basicConfig(
    level=getattr(logging, LOG_LEVEL),
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s",
)
logger = logging.getLogger(__name__)

def main():
    """Run the Reddit scraper."""
    # Initialize scraper
    scraper = RedditScraper()
    
    # Define subreddits to scrape
    subreddits = [
        "InternetIsBeautiful",
        "entrepreneur", 
        "productivity",
        "startups",
        "SmallBusiness",
    ]
    
    # Run scraper for each subreddit
    for subreddit in subreddits:
        logger.info("Scraping subreddit: %s", subreddit)
        
        # Get hot posts
        hot_posts = scraper.get_hot(subreddit)
        if hot_posts:
            logger.info("Found %d hot posts", len(hot_posts))
        
        # Get new posts  
        new_posts = scraper.get_new(subreddit)
        if new_posts:
            logger.info("Found %d new posts", len(new_posts))
        
        # Rate limit between subs
        time.sleep(REQUEST_DELAY_SEC)
    
    logger.info("Reddit scraping complete")

if __name__ == "__main__":
    main()
