#!/bin/bash
# Backdoor Run Script with Hypercrawl & Google Drive Integration

set -e

# Configuration
COMMUNITY_SITE="${COMMUNITY_SITE:-lumatech.com}"
LUMA_SITE_ENABLED="${LUMA_SITE_ENABLED:-true}"
LOG_LEVEL="${LOG_LEVEL:-INFO}"
GOOGLE_ACCOUNT="${GOOGLE_ACCOUNT:-shawn@teamnebula.ai}"

echo "=========================================="
echo "Backdoor with Hypercrawl Integration"
echo "=========================================="
echo "Community Site: $COMMUNITY_SITE"
echo "Luma Enabled: $LUMA_SITE_ENABLED"
echo "Google Account: $GOOGLE_ACCOUNT"
echo "Log Level: $LOG_LEVEL"
echo ""

# Install dependencies if needed
echo "Checking dependencies..."
if [ ! -f ".venv/bin/python" ]; then
    echo "Creating virtual environment..."
    python3 -m venv .venv
    source .venv/bin/activate
    pip install --upgrade pip
    pip install httpx fastapi uvicorn google-api-python-client google-auth-oauthlib
else
    source .venv/bin/activate
fi

# Set environment variables
export LOG_LEVEL=$LOG_LEVEL
export COMMUNITY_SITE=$COMMUNITY_SITE
export LUMA_SITE_ENABLED=$LUMA_SITE_ENABLED
export GOOGLE_ACCOUNT=$GOOGLE_ACCOUNT
export TMN_GOOGLE_ACCOUNT=$GOOGLE_ACCOUNT

# Run hypercrawl scraper with Google Drive integration
echo ""
echo "Running Hypercrawl scraper..."
echo ""

python3 - << 'PYTHON_SCRIPT'
import os
import logging
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).parent))

from src.proxy.agents.hypercrawl import CommunityScraper

logging.basicConfig(
    level=getattr(logging, os.environ.get('LOG_LEVEL', 'INFO')),
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s',
)
logger = logging.getLogger('hypercrawl')

logger.info('======================================')
logger.info('Starting Hypercrawl scraper...')
logger.info('======================================')

# Get configuration from environment
community_site = os.environ.get('COMMUNITY_SITE', 'lumatech.com')
google_account = os.environ.get('GOOGLE_ACCOUNT', 
                        os.environ.get('TMN_GOOGLE_ACCOUNT',
                        os.environ.get('TMN__GOOGLE_ACCOUNT', 
                                     'shawn@teamnebula.ai')))

logger.info(f'Target: {community_site}')
logger.info(f'Google Account: {google_account}')

# Initialize scraper (automatically configured for Google Drive)
scraper = CommunityScraper(
    domain=community_site,
    name='hypercrawl',
)

# Scrape community site with pagination
result = scraper.scrape(max_pages=5)

if result and result.content:
    emails = result.content.get('emails', [])
    logger.info(f'Extracted {len(emails)} unique emails from {community_site}')
    
    if len(emails) > 0:
        logger.info('Emails have been saved to:')
        logger.info('  - Google Drive (shawn@teamnebula.ai)')
        logger.info('  - Local fallback: check /tmp/hypercrawl_*.txt files')
else:
    logger.warning('No emails extracted or scrape failed')

logger.info('======================================')
logger.info('Hypercrawl Complete')
logger.info('======================================')
PYTHON_SCRIPT

echo ""
echo "=========================================="
echo "Run Complete"
echo "=========================================="
echo ""
echo "To view results:"
echo "  - Check shawn@teamnebula.ai's Google Drive for 'hypercrawl' folder"
echo "  - Or check local files: ls /tmp/hypercrawl_*.txt"
