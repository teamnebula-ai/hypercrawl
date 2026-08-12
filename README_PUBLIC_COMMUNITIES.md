# Hypercrawl - Public Community Site Scraper

## Purpose

This scraper is designed to extract email addresses from **public community sites** that you do NOT own:
- Luma community members
- LinkedIn community groups
- Public membership organizations
- Professional association websites

## How It Works

The scraper works with any public community site by:
1. **Fetching the members page** - Works with public-facing member lists
2. **Parsing visible data** - Extracts names, emails, roles from HTML/JSON
3. **Handling different site structures** - Works with various community platforms
4. **Fallback strategies** - Uses multiple methods if one fails

## Working With Any Community Site

### Quick Start

```bash
# Set your community site
export COMMUNITY_SITE="lumatech.com"

# Run the scraper
python3 hypercrawl/scripts/run_luma.py
```

### Supported Community Sites

The scraper works with any site that has:
- A public members page
- Visible member information (name, email, role)
- Either JSON or HTML data structures

Example community sites it can scrape:
- `lumatech.com/community/members`
- LinkedIn community groups
- Industry association websites
- Public membership platforms

## Output Files

- `/tmp/community_emails_*.txt` - List of extracted emails
- `/tmp/community_members_*.json` - Full member data
- `/tmp/community_scrape_*.html` - HTML page for debugging

## Rate Limiting

The scraper automatically respects rate limits:
- 2-second delay between requests
- Configurable via `REQUEST_DELAY_SEC` in settings.py

## Configuration

```bash
# Enable community scraping
export LUMA_SITE_ENABLED=true

# Set community site domain
export COMMUNITY_SITE="lumatech.com"

# Set logging level
export LOG_LEVEL=INFO
```

## Usage Example

```python
import os
os.environ["COMMUNITY_SITE"] = "lumatech.com"
os.environ["LUMA_SITE_ENABLED"] = "true"

from hypercrawl.services.luma import LumaScraper

# Create scraper for any community site
scraper = LumaScraper(domain="lumatech.com")

# Scrape all available members
result = scraper.scrape_all_pages(domain="lumatech.com", max_pages=5)

# Get extracted emails
emails = result[0].content.get("emails", [])
print(f"Extracted {len(emails)} emails")
```
