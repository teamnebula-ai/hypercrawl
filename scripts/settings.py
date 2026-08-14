"""Hypercrawl configuration and settings."""
import os
from pathlib import Path

# Base directories
BASE_DIR = Path(__file__).parent.parent
DATA_DIR = BASE_DIR / "data"
DATA_DIR.mkdir(exist_ok=True)

# Hypercrawl settings
HYPERCRAWL_ENABLED = True
SCRAPE_COMMUNITY_SITES = True

# Community site configuration
COMMUNITY_SITE = os.environ.get("COMMUNITY_SITE", "lumatech.com")
LUMA_SITE_ENABLED = os.environ.get("LUMA_SITE_ENABLED", "true").lower() == "true"

# Rate limiting
REQUEST_DELAY_SEC = 2
MAX_PAGES = int(os.environ.get("HYPERCRAWL_MAX_PAGES", "5"))

PAGINATION_ENABLED = True
STOP_ON_EMPTY_PAGE = True

LOG_LEVEL = os.environ.get("LOG_LEVEL", "INFO")
LOG_FILE = str(DATA_DIR / "hypercrawl.log")

REDDIT_USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
LUMA_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
HYPERCRAWL_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
