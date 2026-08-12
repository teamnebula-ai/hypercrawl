"""Hypercrawl configuration and settings."""
import os
from pathlib import Path

# Base directories
BASE_DIR = Path(__file__).parent.parent
DATA_DIR = BASE_DIR / "data"
DATA_DIR.mkdir(exist_ok=True)

# Output directories
OUTPUT_DIR = DATA_DIR / "scraped"
OUTPUT_DIR.mkdir(exist_ok=True)

# Hypercrawl settings
HYPERCRAWL_ENABLED = True
SCRAPE_COMMUNITY_SITES = True   # Enable community scraping

# Community site configuration
COMMUNITY_SITE = os.environ.get("COMMUNITY_SITE", "lumatech.com")
LUMA_SITE_ENABLED = os.environ.get("LUMA_SITE_ENABLED", "true").lower() == "true"

# Google Drive integration
GOOGLE_ACCOUNT = os.environ.get(
    "GOOGLE_ACCOUNT", 
    os.environ.get("TMN_GOOGLE_ACCOUNT", 
        os.environ.get("TMN__GOOGLE_ACCOUNT", "shawn@teamnebula.ai"))
)

# Rate limiting
REQUEST_DELAY_SEC = 2   # seconds between requests
MAX_PAGES = int(os.environ.get("HYPERCRAWL_MAX_PAGES", "5"))

# Pagination settings
PAGINATION_ENABLED = True
STOP_ON_EMPTY_PAGE = True

# Logging
LOG_LEVEL = os.environ.get("LOG_LEVEL", "INFO")
LOG_FILE = str(DATA_DIR / "hypercrawl.log")

# User agents
REDDIT_USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

LUMA_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

HYPERCRAWL_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
