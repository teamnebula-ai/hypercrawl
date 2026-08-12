#!/bin/bash
# Hypercrawl run cycle script
# Scrapes Reddit and community sites like Luma

set -e

# Configuration
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DATA_DIR="${SCRIPT_DIR}/data"
LOG_LEVEL="${LOG_LEVEL:-INFO}"

# Create directories
mkdir -p "${DATA_DIR}"

# Set Python path
export PYTHONPATH="${SCRIPT_DIR}:${PYTHONPATH}"

echo "=========================================="
echo "Hypercrawl Run Cycle"
echo "=========================================="
echo "Data directory: ${DATA_DIR}"
echo "Log level: ${LOG_LEVEL}"
echo ""

# Run Reddit scraper
echo "Scraping Reddit..."
python3 "${SCRIPT_DIR}/services/run_reddit.py" >> "${DATA_DIR}/logs/reddit.log" 2>&1

# Run Luma scraper
echo "Scraping community sites (Luma)..."
python3 "${SCRIPT_DIR}/services/run_luma.py" >> "${DATA_DIR}/logs/luma.log" 2>&1

echo "=========================================="
echo "Hypercrawl Run Complete"
echo "=========================================="
