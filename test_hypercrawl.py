#!/usr/bin/env python3
"""Test script for Hypercrawl."""
import sys
from pathlib import Path

# Add Screddyice to path
screddyice = Path("/Users/screddy/projects/Screddyice")
sys.path.insert(0, str(screddyice))

def test_imports():
    """Test that all modules can be imported."""
    from hypercrawl.services.reddit import RedditScraper
    from hypercrawl.services.luma import LumaScraper
    from hypercrawl.services.community import CommunityScraper
    from hypercrawl.services.base import BaseScraper, ScrapedItem
    
    print("✓ All imports successful!")

def test_instantiation():
    """Test that all scrapers can be instantiated."""
    from hypercrawl.services.reddit import RedditScraper
    from hypercrawl.services.luma import LumaScraper
    from hypercrawl.services.community import CommunityScraper
    
    # Test RedditScraper
    reddit = RedditScraper()
    assert reddit.name == "reddit", f"Expected 'reddit', got {reddit.name}"
    print("✓ RedditScraper initialized successfully!")
    
    # Test LumaScraper
    luma = LumaScraper()
    assert luma.name == "luma_community", f"Expected 'luma_community', got {luma.name}"
    print("✓ LumaScraper initialized successfully!")
    
    # Test CommunityScraper
    community = CommunityScraper()
    assert community.name == "community", f"Expected 'community', got {community.name}"
    print("✓ CommunityScraper initialized successfully!")

def test_config():
    """Test configuration settings."""
    from hypercrawl.config.settings import (
        LOG_LEVEL,
        LUMA_SITE_ENABLED,
        REDDIT_USER_AGENT,
        LUMA_USER_AGENT,
        REQUEST_DELAY_SEC,
    )
    
    assert LOG_LEVEL in ("DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"), f"Invalid LOG_LEVEL: {LOG_LEVEL}"
    print("✓ LOG_LEVEL is valid!")
    
    assert LUMA_SITE_ENABLED == True, f"LUMA_SITE_ENABLED should be True, got {LUMA_SITE_ENABLED}"
    print("✓ LUMA_SITE_ENABLED is enabled!")
    
    assert "Chrome" in REDDIT_USER_AGENT, "REDDIT_USER_AGENT should contain 'Chrome'"
    print("✓ REDDIT_USER_AGENT is set correctly!")
    
    assert "Luma" in LUMA_USER_AGENT or "Chrome" in LUMA_USER_AGENT, "LUMA_USER_AGENT should be valid"
    print("✓ LUMA_USER_AGENT is set correctly!")

def test_base_scraper():
    """Test the BaseScraper class."""
    from hypercrawl.services.base import BaseScraper, ScrapedItem
    from hypercrawl.services.reddit import RedditScraper

    # Test ScrapedItem
    item = ScrapedItem(
        content={"test": "data"},
        source="test",
    )
    assert item.content == {"test": "data"}
    assert item.source == "test"
    assert item.timestamp > 0
    print("✓ ScrapedItem works correctly!")

    # Test that RedditScraper implements the scrape method
    reddit = RedditScraper()
    assert hasattr(reddit, "scrape"), "RedditScraper should have scrape method"
    assert reddit.scrape.__func__ is not None, "scrape method should exist"
    print("✓ BaseScraper works correctly!")

if __name__ == "__main__":
    print("=" * 60)
    print("Testing Hypercrawl Build")
    print("=" * 60)
    print()
    
    try:
        test_imports()
        print()
        test_instantiation()
        print()
        test_config()
        print()
        test_base_scraper()
        print()
        print("=" * 60)
        print("All tests passed! ✓")
        print("=" * 60)
    except Exception as e:
        print(f"❌ Test failed: {e}")
        import traceback
        traceback.print_exc()
        sys.exit(1)
