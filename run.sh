#!/bin/bash
# Hypercrawl Run Script - Scrapes community sites and saves to Google Drive

set -e

# Configuration from environment
COMMUNITY_SITE="${COMMUNITY_SITE:-lumatech.com}"
GOOGLE_ACCOUNT="${GOOGLE_ACCOUNT:-shawn@teamnebula.ai}"
LUMA_SITE_ENABLED="${LUMA_SITE_ENABLED:-true}"
LOG_LEVEL="${LOG_LEVEL:-INFO}"

echo "=========================================="
echo "Hypercrawl - Community Site Scraper"
echo "=========================================="
echo "Target: $COMMUNITY_SITE"
echo "Google Account: $GOOGLE_ACCOUNT"
echo "Enabled: $LUMA_SITE_ENABLED"
echo "Log Level: $LOG_LEVEL"
echo ""

# Create virtual environment if needed
if [ ! -f ".venv/bin/python" ]; then
    echo "Creating virtual environment..."
    python3 -m venv .venv
    source .venv/bin/activate
    pip install --upgrade pip
    pip install httpx google-api-python-client google-auth-oauthlib
    echo "Dependencies installed!"
else
    source .venv/bin/activate
fi

# Set environment variables
export LOG_LEVEL=$LOG_LEVEL
export COMMUNITY_SITE=$COMMUNITY_SITE
export GOOGLE_ACCOUNT=$GOOGLE_ACCOUNT

echo ""
echo "Running Hypercrawl scraper..."
echo ""

# Run the scraper with Python
python3 << 'PYTHON_SCRIPT'
import os
import logging
from pathlib import Path

# Add hypercrawl to path
sys_path = str(Path(__file__).parent) if '__file__' in dir() else '/Users/screddy/projects/Screddyice/hypercrawl'
import sys
if sys_path not in sys.path:
    sys.path.insert(0, sys_path)

from services.hypercrawl_scraper import CommunityScraper

logging.basicConfig(
    level=getattr(logging, os.environ.get('LOG_LEVEL', 'INFO')),
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s',
)
logger = logging.getLogger('hypercrawl')

logger.info('======================================')
logger.info('Starting Hypercrawl...')
logger.info('======================================')

# Get configuration
community_site = os.environ.get('COMMUNITY_SITE', 'lumatech.com')
google_account = os.environ.get('GOOGLE_ACCOUNT', 'shawn@teamnebula.ai')

logger.info(f'Target: {community_site}')
logger.info(f'Google Account: {google_account}')

# Initialize scraper
scraper = CommunityScraper(
    domain=community_site,
    name='hypercrawl',
)

logger.info(f'Scraper initialized for: {scraper.domain}')
logger.info(f'Drive storage configured for: {scraper.drive_storage.account_email}')

# Run scrape with pagination and auto-save to Drive
result = scraper(max_pages=5)

if result:
    emails = result.content.get('emails', [])
    logger.info(f'\n======================================')
    logger.info(f'SUCCESS: Extracted {len(emails)} unique emails from {community_site}')
    logger.info(f'======================================')
    logger.info(f'Results saved to:')
    logger.info(f'  - Google Drive (hypercrawl folder)')
    logger.info(f'  - Local fallback: /tmp/hypercrawl_*.txt')
else:
    logger.warning('No emails extracted or scrape failed')

logger.info('\n======================================')
logger.info('Hypercrawl Complete')
logger.info('======================================')
PYTHON_SCRIPT

echo ""
echo "=========================================="
echo "Run Complete"
echo "=========================================="
echo ""
echo "To check results:"
echo "  - Check shawn@teamnebula.ai's Google Drive for 'hypercrawl' folder"
echo "  - Or view local files: ls /tmp/hypercrawl_*.txt"
