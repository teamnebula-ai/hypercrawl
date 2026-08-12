# Hypercrawl - Community Site Scraper Build

## Overview

This is a complete build of Hypercrawl - a community site scraper for extracting emails from platforms like Luma, Reddit, and other community/membership sites.

## Key Features

1. **Reddit Scraping**: Extract posts, users, and comments from subreddits
2. **Luma/Community Site Scraping**: Extract email addresses from community member profiles
3. **Rate Limiting**: Respect API rate limits between requests (2 second delays)
4. **Pagination**: Scrape multiple pages of community data
5. **Data Storage**: Save scraped data to JSON/CSV files

## Quick Start

### Run the scraper:

```bash
# Run both scrapers
python3 hypercrawl/scripts/hypercrawl.py

# Or run individual scrapers
python3 hypercrawl/scripts/run_reddit.py
python3 hypercrawl/scripts/run_luma.py
```

### Configuration:

```bash
export LOG_LEVEL=INFO
export LUMA_SITE_ENABLED=true  # Enable Luma scraping
```

### Get extracted emails:

```bash
cat /tmp/luma_emails_*.txt
```

## Build Structure

```
hypercrawl/
├── __init__.py                    # Package initialization
├── README.md                       # Documentation
├── requirements.txt                # Python dependencies
├── COMPLETE_BUILD_SUMMARY.md       # This file
│
├── config/
│   └── settings.py                 # Configuration settings
│
├── services/
│   ├── __init__.py                 # Service exports
│   ├── base.py                     # Base scraper class
│   ├── community.py                # Generic community scraper
│   ├── luma.py                     # Luma-specific scraper
│   ├── reddit.py                   # Reddit scraper
│   └── reddit_scraper.py           # Reddit scraper implementation
│
├── pipeline/
│   ├── __init__.py                 # Pipeline exports
│   ├── scraper_pipeline.py         # Scraping pipeline
│   └── processor.py                # Data processor
│
├── scripts/
│   ├── hypercrawl.py               # Main runner script
│   ├── run_cycle.sh                # Run all scrapers (bash)
│   ├── run_reddit.py               # Reddit scraper
│   └── run_luma.py                 # Luma scraper
│
└── data/                           # Scraped data storage
    ├── scraped/                     # Individual scrapes
    ├── hypercrawl.log              # Main log
    └── *.json                       # Saved data files
```

## Installation

```bash
pip install httpx
```

## Usage Examples

### Python Usage

```python
import sys
from pathlib import Path
sys.path.insert(0, "/Users/screddy/projects/Screddyice")

from hypercrawl import RedditScraper, LumaScraper

# Reddit scraper
reddit = RedditScraper()
# Call get_hot, get_new, get_top, etc.
posts = reddit.get_hot("InternetIsBeautiful")

# Luma scraper
luma = LumaScraper()
result = luma.scrape()
emails = result.content.get("emails", [])
```

### Direct Usage

```python
from hypercrawl.services.reddit import RedditScraper
from hypercrawl.services.luma import LumaScraper

reddit = RedditScraper()
luma = LumaScraper()

# Run scrapers
reddit_posts = reddit.get_hot("InternetIsBeautiful")
luma_result = luma.scrape_all_pages(max_pages=5)
emails = luma_result[0].content.get("emails", [])
```

## Rate Limits

- **Reddit**: 2 second delay between requests
- **Community Sites**: 2 second delay between requests

## Testing

```bash
python3 hypercrawl/test_hypercrawl.py
```

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `LOG_LEVEL` | `INFO` | Logging level |
| `LUMA_SITE_ENABLED` | `true` | Enable Luma scraping |
| `COMMUNITY_SITE_API_KEY` | `""` | API key for community sites |

## Files Extracted

### Reddit Scrape
- Post data with content
- User information from comments
- Comment threads
- Subreddit metadata

### Luma/Community Site Scrape
- Email addresses from member profiles
- Member names and titles
- Member companies/organizations
- Member IDs for linking

## Output Files

Scraped data is saved to:
- `/Users/screddy/projects/Screddyice/hypercrawl/data/scraped/` - JSON files
- `/tmp/luma_emails_*.txt` - Email lists
- `/Users/screddy/projects/Screddyice/hypercrawl/data/hypercrawl.log` - Logs

## Notes

- The Reddit scraper uses Reddit's public JSON API (no auth required)
- Community site scraping may require API keys for authenticated data
- Rate limiting is important to avoid being blocked by sites
- Terms of Service should be respected when scraping community sites
