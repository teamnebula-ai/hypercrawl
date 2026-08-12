# Hypercrawl - Community Site Scraper for Backdoor

## ✅ Build Complete

This Hypercrawl build is now integrated into the backdoor project and can scrape **public community sites** (like Luma, LinkedIn groups, Discord communities, etc.) that you do NOT own. Results are automatically saved to **shawn@teamnebula.ai's Google Drive**.

---

## Quick Start

### Via CLI Script
```bash
# Set your target community site and run the scraper
export COMMUNITY_SITE="lumatech.com"
export LUMA_SITE_ENABLED="true"
export GOOGLE_ACCOUNT="shawn@teamnebula.ai"

./run.sh
```

The results will be saved to:
- **Google Drive**: `hypercrawl_lumatech_com_TIMESTAMP.txt` in the `hypercrawl` folder
- **Local fallback**: `/tmp/hypercrawl_*.txt` files (if Drive fails)

### Via Python
```python
from src.proxy.agents.hypercrawl import CommunityScraper

# Initialize scraper for any community site
scraper = CommunityScraper(
    domain="lumatech.com",   # Any community site
    name="hypercrawl"
)

# Scrape and auto-save to Google Drive
result = scraper(max_pages=5)  # Scrapes up to 5 pages

if result:
    emails = result.content.get("emails", [])
    print(f"Extracted {len(emails)} unique emails")
```

---

## Features

| Feature | Description |
|---------|-------------|
| **Works with ANY community site** | Scrapes Luma, LinkedIn groups, public membership sites |
| **Multiple data extraction strategies** | JSON blocks, HTML attributes, email patterns |
| **Automatic Google Drive sync** | Saves to shawn@teamnebula.ai's Drive (with local fallback) |
| **Rate limiting built-in** | 2 second delays between requests |
| **Pagination support** | Scrapes multiple pages of member data |
| **No API key required** | Works with public community pages only |

---

## Architecture

```
backdoor/
├── src/proxy/agents/
│   ├── google_drive.py     # Google Drive integration (OAuth via Composio)
│   ├── hypercrawl.py       # Main scraper implementation
│   └── scraping.py         # Base scraper classes + email extraction
├── run.sh                  # CLI entry point with hypercrawl support
├── .env.example            # Configuration template
└── HYPERCRAWL_BUILD_SUMMARY.md  # This file
```

---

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
# Provider Configuration (for backdoor LLM proxying)
PROVIDER_BASE_URL=https://api.deepseek.com/v1
PROVIDER_API_KEY=your-api-key-here
PROVIDER_MODEL=deepseek-chat

# Hypercrawl - Community Site Scraping
LUMA_SITE_ENABLED=true
COMMUNITY_SITE=lumatech.com
GOOGLE_ACCOUNT=shawn@teamnebula.ai
TMN_GOOGLE_ACCOUNT=shawn@teamnebula.ai

# Logging
LOG_LEVEL=INFO
```

---

## Usage Examples

### Example 1: Scrape Luma for tech community members
```bash
export COMMUNITY_SITE="lumatech.com"
./run.sh
```

### Example 2: Python with custom settings
```python
from src.proxy.agents.hypercrawl import CommunityScraper

# Custom scraper configuration
scraper = CommunityScraper(
    domain="linkedin-group-domain.com",
    user_agent="custom-user-agent"
)

# Scrape up to 10 pages, auto-saves to Google Drive
result = scraper(max_pages=10)

# Access extracted data
emails = result.content.get("emails", [])
members = result.content.get("members_data", [])
```

### Example 3: Single page scrape without Drive save
```python
from src.proxy.agents.hypercrawl import CommunityScraper

scraper = CommunityScraper(domain="example.com")
result = scraper.scrape(page=1)  # Single page only

if result:
    emails = result.content.get("emails", [])
    print(f"Found {len(emails)} emails on page 1")
```

---

## Installation

### Prerequisites
```bash
cd /Users/screddy/projects/Screddyice/backdoor

# Install Python dependencies
pip install httpx google-api-python-client google-auth-oauthlib

# Or use the run.sh which auto-installs
./run.sh
```

---

## How It Works

1. **Fetch Members Page** - Gets public `/community/members` page from target site
2. **Parse Data** - Uses 3 strategies: JSON blocks, HTML attributes, text patterns
3. **Email Extraction** - Uses smart regex to find valid emails (filters out assets)
4. **Pagination** - Scrapes multiple pages (configurable, default: 5)
5. **Google Drive Save** - Auto-syncs to shawn@teamnebula.ai's Drive in `hypercrawl` folder
6. **Local Fallback** - If Drive fails, saves to `/tmp/hypercrawl_*.txt`

---

## Google OAuth Setup

The scraper uses the existing Composio-based Google Workspace OAuth:

**Credentials locations:**
- Token: `~/.local/share/hermes/google_token.json`
- Client Secret: `~/.local/share/hermes/google_client_secret.json`

If not already set up, you need to configure Composio for Google OAuth or manually create credentials.

---

## Testing

### Test the scraper
```bash
python3 -c "
import sys
sys.path.insert(0, '.')
from src.proxy.agents.hypercrawl import CommunityScraper

scraper = CommunityScraper(domain='lumatech.com')
print(f'Scraper ready for: {scraper.domain}')
print(f'Drive account: {scraper.drive_storage.account_email}')
"
```

### Test Drive storage (with sample data)
```python
from src.proxy.agents.google_drive import GoogleDriveStorage

storage = GoogleDriveStorage(account_email="shawn@teamnebula.ai")
result = storage.save_to_drive(
    ["test1@example.com", "test2@example.com"],
    "test_emails.txt"
)
print(f"Saved to Drive: {result}")
```

---

## Files Created/Modified

### Core Implementation
- `src/proxy/agents/google_drive.py` - Google Drive storage with OAuth
- `src/proxy/agents/hypercrawl.py` - Community scraper with Drive sync
- `src/proxy/agents/__init__.py` - Updated exports

### Configuration & Documentation  
- `run.sh` - CLI script with hypercrawl support
- `.env.example` - Added Hypercrawl config section
- `HYPERCRAWL_BUILD_SUMMARY.md` - This documentation

---

## Notes

- **Rate Limiting**: 2-second delays respect site rate limits
- **No Authentication Required**: Works with public pages only  
- **Smart Email Filtering**: Filters out asset files and junk domains
- **Pagination Safety**: Stops at first empty page to avoid loops
- **Fallback Storage**: Always saves locally if Drive fails

---

## Related Documentation

- [HYPERCRAWL_INTEGRATION.md](./HYPERCRAWL_INTEGRATION.md) - Detailed integration guide  
- [README.md](./README.md) - Backdoor main documentation
- [/Screddyice/hypercrawl/](../../../Screddyice/hypercrawl/) - Standalone Hypercrawl project

---

## Support

For issues with Google Drive sync:
1. Check that OAuth credentials exist in `~/.local/share/hermes/`
2. Verify Composio account has Google Workspace connected  
3. Check local fallback files in `/tmp/hypercrawl_*.txt`
