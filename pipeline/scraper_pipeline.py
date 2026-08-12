"""Hypercrawl scraper pipeline for processing scraped data."""
from __future__ import annotations
import logging
from typing import Callable
from pathlib import Path
import json

from hypercrawl.services.base import BaseScraper, ScrapedItem

logger = logging.getLogger(__name__)


class ScraperPipeline:
    """Pipeline for scraping, processing, and storing data."""
    
    def __init__(
        self,
        output_dir: str = str(Path(__file__).parent.parent / "data" / "scraped"),
    ):
        self.output_dir = Path(output_dir)
        self.output_dir.mkdir(exist_ok=True)
        
        # Configure logging
        self.logger = logging.getLogger(__name__)
        
        # Scrapers
        self.reddit_scraper = self._init_reddit_scraper()
        self.luma_scraper = self._init_luma_scraper()
    
    def _init_reddit_scraper(self) -> RedditScraper:
        """Initialize Reddit scraper."""
        from hypercrawl.services.reddit import RedditScraper
        return RedditScraper()
    
    def _init_luma_scraper(self) -> LumaScraper:
        """Initialize Luma scraper."""
        from hypercrawl.services.luma import LumaScraper
        return LumaScraper()
    
    def _init_reddit_scraper(self) -> RedditScraper:
        """Initialize Reddit scraper."""
        from hypercrawl.services.reddit import RedditScraper
        return RedditScraper()
    
    def _init_luma_scraper(self) -> LumaScraper:
        """Initialize Luma scraper."""
        from hypercrawl.services.luma import LumaScraper
        return LumaScraper()
    
    def run(self, scraper: BaseScraper, site: str, max_pages: int = 5) -> list[ScrapedItem]:
        """Run the scraping pipeline.
        
        Args:
            scraper: The scraper to run
            site: The site being scraped
            max_pages: Maximum pages to scrape
            
        Returns:
            List of scraped items
        """
        self.logger.info("Starting pipeline for site: %s", site)
        
        try:
            # Run scraper
            result = scraper.scrape_all_pages(max_pages=max_pages)
            
            if result:
                # Save to output
                output_path = Path(self.output_dir) / f"{site}_data.json"
                data = result[0].content if isinstance(result[0], ScrapedItem) else result[0]
                
                with open(output_path, "w", encoding="utf-8") as f:
                    json.dump(data, f, indent=2)
                
                self.logger.info("Saved scraped data to %s", output_path)
                return result
            else:
                self.logger.error("No data scraped from %s", site)
                return []
                
        except Exception as e:
            self.logger.error("Error running pipeline for %s: %s", site, str(e))
            return []
    
    def __call__(
        self,
        scraper: BaseScraper,
        site: str,
        max_pages: int = 5,
    ) -> list[ScrapedItem]:
        """Convenience method to run the pipeline."""
        return self.run(scraper, site, max_pages)
