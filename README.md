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
<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
- **Respects robots.txt** - Checked before every request, on by default
- **Configurable rate limiting** - Default 2s between requests; a site's own `Crawl-delay` wins when it is longer

## Crawling politely

Both behaviours live on `BaseScraper`, so every scraper inherits them rather than
reimplementing them:

| Argument | Default | Effect |
|---|---|---|
| `respect_robots` | `True` | Check `robots.txt` before each fetch |
| `rate_limit_seconds` | `2.0` | Minimum gap between requests |

```python
# The defaults are the polite configuration — you get them for free.
CommunityScraper(domain="example.com")

# Slow down for a fragile site.
CommunityScraper(domain="example.com", rate_limit_seconds=10)

# Skip robots.txt. Only for sites you control; it logs a warning.
CommunityScraper(domain="example.com", respect_robots=False)
```

Two rules worth knowing before you rely on this:

**Unreadable `robots.txt` fails closed.** A 404 means the site published no rules,
so everything is allowed. A 500, a timeout, or a DNS failure means we do not *know*
the rules, and the safe reading of "I could not ask" is "do not crawl". Pausing
costs a missed run; guessing wrong means hammering a site that told you not to.

**`Crawl-delay` raises the floor, never lowers it.** If a site asks for 7s and you
configured 1s, you get 7s. If you configured 20s, you keep 20s.

A refused URL raises `RobotsDisallowed`, which is a distinct exception type so a
crawl summary can count "the site said no" separately from "the request failed".
=======
- **Rate limiting built-in** - 2 second delays between requests
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
- **Rate limiting built-in** - 2 second delays between requests
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
- **Rate limiting built-in** - 2 second delays between requests
>>>>>>> c9c4f08 (chore: put the community scraper under version control)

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

<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
1. **Check robots.txt** - Fetched once per origin and cached; a disallowed URL is never requested
2. **Fetch Members Page** - Gets public `/community/members` page from target site, throttled
3. **Extract Emails** - Uses smart regex to find valid emails (filters out assets/junk)
4. **Pagination** - Scrapes multiple pages (configurable, default: 5)
5. **Google Drive Save** - Auto-syncs to shawn@teamnebula.ai's Drive in `hypercrawl` folder
6. **Local Fallback** - If Drive fails, saves to `/tmp/hypercrawl_*.txt`
=======
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
1. **Fetch Members Page** - Gets public `/community/members` page from target site
2. **Extract Emails** - Uses smart regex to find valid emails (filters out assets/junk)
3. **Pagination** - Scrapes multiple pages (configurable, default: 5)
4. **Google Drive Save** - Auto-syncs to shawn@teamnebula.ai's Drive in `hypercrawl` folder
5. **Local Fallback** - If Drive fails, saves to `/tmp/hypercrawl_*.txt`
<<<<<<< HEAD
<<<<<<< HEAD
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)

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
<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
    domain: str = "lumatech.com",        # Target site
    name: str = "hypercrawl",            # Scraper name
    user_agent: str = None,              # Custom user agent
    rate_limit_seconds: float = 2.0,     # Minimum gap between requests
    respect_robots: bool = True,         # Check robots.txt before each fetch
)
```

Inherited from `BaseScraper`:
- `polite_get(client, url, **kwargs)` - robots check, then throttle, then fetch. Use this rather than calling `client.get` directly, or a new call site silently skips both.
- `ensure_allowed(url)` - raises `RobotsDisallowed` if robots.txt forbids the URL

=======
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
    domain: str = "lumatech.com",      # Target site
    name: str = "hypercrawl",          # Scraper name
    user_agent: str = None,            # Custom user agent
)
```

<<<<<<< HEAD
<<<<<<< HEAD
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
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
<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
pytest                      # whole suite
pytest tests/test_robots.py # robots.txt + rate limiting
```

Works from either the repo directory or its parent.

One wrinkle to know when adding modules: this repo mixes two import styles —
most files use `hypercrawl.services.*` (absolute, needs the parent on `sys.path`),
while a few use bare `services.*`. Modules inside `services/` therefore import
their siblings **relatively** (`from .base import ...`), which resolves under
either style. Adding an absolute intra-package import will work from one
directory and break from the other.

## Notes

- **Rate Limiting**: 2s default between requests, configurable per scraper; a longer `Crawl-delay` from the site overrides it
=======
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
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
<<<<<<< HEAD
<<<<<<< HEAD
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
=======
>>>>>>> c9c4f08 (chore: put the community scraper under version control)
- **No Authentication Required**: Works with public pages only
- **Smart Email Filtering**: Filters out assets, junk domains, noreply addresses  
- **Pagination Safety**: Stops at first empty page to avoid infinite loops
- **Fallback Storage**: Always saves locally if Drive fails

## License

MIT - Free for personal and commercial use.
