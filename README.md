# Hypercrawl - Community Site Scraper

A standalone Python library for scraping **public community sites** (Luma, LinkedIn groups, Discord communities, etc.) that you do NOT own. Results are automatically saved to **shawn@teamnebula.ai's Google Drive**.

## Quick Start

### CLI Usage
```bash
cd /Users/screddy/projects/Screddyice/hypercrawl

# Set your target community site
export COMMUNITY_SITE="lumatech.com"
export GOOGLE_ACCOUNT="shawn@teamnebula.ai"
export LUMA_SITE_ENABLED="true"

# Run the scraper - auto-saves to Google Drive!
./run.sh
```

### Python API
```python
from services.hypercrawl_scraper import CommunityScraper

scraper = CommunityScraper(domain="lumatech.com")
result = scraper(max_pages=5)  # Scrapes & saves to shawn@teamnebula.ai's Drive

if result:
    emails = result.content.get("emails", [])
    print(f"Extracted {len(emails)} unique emails")
```

## Features

- **Works with ANY public community site** - Luma, LinkedIn groups, Discord, etc.
- **No API key required** - Scrapes public pages only
- **Automatic Google Drive sync** - Saves to shawn@teamnebula.ai's Drive
- **Local fallback** - If Drive fails, saves to `/tmp/hypercrawl_*.txt`
- **Smart email filtering** - Filters out asset files, junk domains, noreply addresses
- **Pagination support** - Scrapes multiple pages of member data
- **Rate limiting built-in** - 2 second delays between requests

## Installation

```bash
pip install httpx google-api-python-client google-auth-oauthlib
```

## Configuration

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `COMMUNITY_SITE` | `lumatech.com` | Target community site domain |
| `GOOGLE_ACCOUNT` | `shawn@teamnebula.ai` | Google account for Drive storage |
| `LUMA_SITE_ENABLED` | `true` | Enable community scraping |
| `LOG_LEVEL` | `INFO` | Logging verbosity |

### Example .env File

```bash
# Target community site
COMMUNITY_SITE=lumatech.com

# Enable scraping  
LUMA_SITE_ENABLED=true

# Google Drive integration
GOOGLE_ACCOUNT=shawn@teamnebula.ai

# Logging
LOG_LEVEL=INFO
```

## How It Works

1. **Fetch Members Page** - Gets public `/community/members` page from target site
2. **Extract Emails** - Uses smart regex to find valid emails (filters out assets/junk)
3. **Pagination** - Scrapes multiple pages (configurable, default: 5)
4. **Google Drive Save** - Auto-syncs to shawn@teamnebula.ai's Drive in `hypercrawl` folder
5. **Local Fallback** - If Drive fails, saves to `/tmp/hypercrawl_*.txt`

## Output Files

### Google Drive
- **Folder**: `hypercrawl/` (auto-created if doesn't exist)
- **Filename**: `hypercrawl_{domain}_{timestamp}.txt`
- **Format**: One email per line

### Local Fallback
- **Location**: `/tmp/hypercrawl_*.txt`
- **Files created when**: Drive sync fails, OAuth not configured

## Usage Examples

### Example 1: Scrape Luma for tech community members
```bash
export COMMUNITY_SITE="lumatech.com"
./run.sh
```

### Example 2: Python with custom settings
```python
from services.hypercrawl_scraper import CommunityScraper

scraper = CommunityScraper(
    domain="linkedin-group-domain.com",
    user_agent="custom-user-agent"
)

# Scrape up to 10 pages, auto-saves to Google Drive
result = scraper(max_pages=10)

if result:
    emails = result.content.get("emails", [])
    print(f"Found {len(emails)} unique emails")
```

### Example 3: Single page scrape without Drive save
```python
from services.hypercrawl_scraper import CommunityScraper

scraper = CommunityScraper(domain="example.com")
result = scraper.scrape(page=1)  # Single page only

if result:
    emails = result.content.get("emails", [])
    print(f"Found {len(emails)} emails on page 1")
```

## Google OAuth Setup

The scraper uses existing Google Workspace OAuth credentials:

**Credentials locations:**
- Token: `~/.local/share/hermes/google_token.json`
- Client Secret: `~/.local/share/hermes/google_client_secret.json`

If not set up, configure via Composio or create manually.

## API Reference

### CommunityScraper

```python
CommunityScraper(
    domain: str = "lumatech.com",      # Target site
    name: str = "hypercrawl",          # Scraper name
    user_agent: str = None,            # Custom user agent
)
```

**Methods:**
- `scrape(page=1)` - Scrape a single page (returns ScrapedItem)
- `scrape_with_drive_save(max_pages=5)` - Full scrape with Drive sync
- `__call__(max_pages=5)` - Convenience method for full scrape

### GoogleDriveStorage

```python
GoogleDriveStorage(
    account_email: str = "shawn@teamnebula.ai"  # Target email
)
```

**Methods:**
- `save_to_drive(emails, filename)` - Save emails to Drive
- `save_locally(emails, filename)` - Fallback local save

## Testing

```bash
# Test import and initialization
python3 -c "
from services.hypercrawl_scraper import CommunityScraper
scraper = CommunityScraper(domain='lumatech.com')
print(f'Initialized for: {scraper.domain}')
print(f'Drive account: {scraper.drive_storage.account_email}')
"
```

## Notes

- **Rate Limiting**: 2-second delays between requests to respect site limits
- **No Authentication Required**: Works with public pages only
- **Smart Email Filtering**: Filters out assets, junk domains, noreply addresses  
- **Pagination Safety**: Stops at first empty page to avoid infinite loops
- **Fallback Storage**: Always saves locally if Drive fails

## License

MIT - Free for personal and commercial use.
