# Hypercrawl Integration - Backdoor Build

## Overview

This integration adds community site scraping capabilities to the Backdoor project. 
Hypercrawl extracts emails from public membership platforms and automatically saves them to **shawn@teamnebula.ai's Google Drive**.

## Architecture

```
backdoor/
├── src/
│    └── proxy/
│        └── agents/
│            ├── __init__.py         # Agent exports
│            ├── google_drive.py     # Google Drive storage (for shawn@teamnebula.ai)
│            ├── hypercrawl.py       # Main community scraper
│            └── scraping.py         # Base scraper classes
├── run.sh                          # CLI entry point with hypercrawl + GDrive
├── .env.example                    # Environment config
└── HYPERCRAWL_INTEGRATION.md      # This file
```

## Features

1. **Scrapes ANY public community site** - Luma, LinkedIn groups, etc.
2. **Multiple extraction strategies** - JSON, HTML attributes, email patterns
3. **Automatic Google Drive sync** - Saves to shawn@teamnebula.ai's Drive
4. **Built-in rate limiting** - 2 second delays between requests
5. **Pagination support** - Scrapes multiple pages of member data
6. **No API key required** - Works with public community pages only

## Quick Start

### Via CLI (Recommended)

```bash
# Set your community site
export COMMUNITY_SITE="lumatech.com"
export GOOGLE_ACCOUNT="shawn@teamnebula.ai"
export LUMA_SITE_ENABLED="true"

# Run the scraper - results automatically go to Google Drive
./run.sh
```

### Via Python

```python
import os
os.environ['GOOGLE_ACCOUNT'] = 'shawn@teamnebula.ai'

from src.proxy.agents.hypercrawl import CommunityScraper

# Initialize scraper with automatic Google Drive storage
scraper = CommunityScraper(domain="lumatech.com")

# Scrape and automatically save to shawn@teamnebula.ai's Google Drive
result = scraper.scrape(max_pages=5)

if result:
    emails = result.content.get('emails', [])
    print(f"Extracted {len(emails)} emails from lumatech.com")
```

## Configuration

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `COMMUNITY_SITE` | `lumatech.com` | Community site domain to scrape |
| `GOOGLE_ACCOUNT` | `shawn@teamnebula.ai` | Google account for Drive storage |
| `LUMA_SITE_ENABLED` | `true` | Enable community scraping |
| `LOG_LEVEL` | `INFO` | Logging level (DEBUG, INFO, WARNING, ERROR) |

### Google OAuth Setup

Google Drive integration requires OAuth credentials:

1. **Existing Setup**: If you're using Hermes Agent, credentials are at:
   - Token: `~/.local/share/hermes/google_token.json`
   - Client Secret: `~/.local/share/hermes/google_client_secret.json`

2. **New Setup**: Use Composio for Google OAuth:
   ```bash
   # Via Composio (already configured)
   export COMPOSIO_API_KEY=your-composio-key
   
   # Or manually set up Google OAuth credentials
   ```

### Example .env file

```bash
# Hypercrawl config
LUMA_SITE_ENABLED=true
COMMUNITY_SITE=lumatech.com
GOOGLE_ACCOUNT=shawn@teamnebula.ai
TMN_GOOGLE_ACCOUNT=shawn@teamnebula.ai

# Logging
LOG_LEVEL=INFO
```

## How It Works

### Scraping Process

1. **Fetch Members Page** - Gets public member page from community site
2. **Parse Data** - Uses multiple strategies (JSON, HTML, email patterns)
3. **Email Extraction** - Finds all visible email addresses
4. **Pagination** - Scrapes multiple pages (configurable)
5. **Save to Google Drive** - Automatically uploads to shawn@teamnebula.ai's Drive in "hypercrawl" folder
6. **Local Fallback** - If Drive fails, saves to `/tmp/hypercrawl_*.txt`

### Google Drive Integration

- **Folder**: Creates/finds `hypercrawl` folder in root of Drive
- **Filename Format**: `hypercrawl_{domain}_{timestamp}.txt`
- **File Contents**: One email per line
- **Account**: Uses shawn@teamnebula.ai (configurable)
- **Fallback**: Local file at `/tmp/hypercrawl_*.txt`

## Usage Examples

### Example 1: Scrape Luma for tech community members

```bash
export COMMUNITY_SITE="lumatech.com"
./run.sh

# Check shawn@teamnebula.ai's Google Drive for results
```

### Example 2: Scrape LinkedIn group (if public)

```bash
export COMMUNITY_SITE="linkedin-group-domain.com"
./run.sh
```

### Example 3: Python script with custom settings

```python
from src.proxy.agents.hypercrawl import CommunityScraper, GoogleDriveStorage

# Custom scraper
scraper = CommunityScraper(
    domain="your-community-site.com",
    name="custom_scraper",
)

# Scrape with more pages
result = scraper.scrape(max_pages=10)

# Access extracted data
if result:
    emails = result.content.get('emails', [])
    print(f"Found {len(emails)} emails")
```

## Files Modified/Added

### Backdoor Source Files
- `src/proxy/agents/google_drive.py` - Google Drive storage integration
- `src/proxy/agents/hypercrawl.py` - Enhanced scraper with GDrive sync
- `src/proxy/agents/__init__.py` - Updated exports

### Configuration Files  
- `run.sh` - CLI script with hypercrawl + Google Drive support
- `.env.example` - Updated with Hypercrawl config

## Testing

### Test Google Drive Connection

```python
from src.proxy.agents.google_drive import GoogleDriveStorage

storage = GoogleDriveStorage(account_email="shawn@teamnebula.ai")
result = storage.save_to_drive(["test@example.com"], "test_emails.txt")
print(f"Saved to Drive: {result}")
```

### Test Scraper

```bash
# Run full scraper
export COMMUNITY_SITE="lumatech.com"
./run.sh

# Check output
ls -la /tmp/hypercrawl_*
```

## Notes

- **Rate Limiting**: Built-in 2 second delays respect site limits
- **No Authentication Required**: Works with public pages only
- **Google Drive**: Falls back to local if OAuth credentials unavailable
- **Multiple Pages**: Configurable pagination (default: 5 pages)
- **Unique Emails**: Automatically deduplicates email list

## Related

- [README.md](./README.md) - Backdoor main documentation
- [pyproject.toml](./pyproject.toml) - Python dependencies  
- [headless-oauth-recovery](../hermes-agent/skills/productivity/google-workspace/) - Google OAuth management
