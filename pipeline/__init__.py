"""Hypercrawl pipeline for scraping and processing data."""
from hypercrawl.pipeline.scraper_pipeline import ScraperPipeline
from hypercrawl.pipeline.processor import EmailProcessor

__all__ = [
    "ScraperPipeline",
    "EmailProcessor",
]
