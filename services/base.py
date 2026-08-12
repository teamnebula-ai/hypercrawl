"""Base scraper class for Hypercrawl."""
from __future__ import annotations
import logging
import time
from abc import ABC, abstractmethod
from typing import Generic, TypeVar
from dataclasses import dataclass, field

T = TypeVar("T")

logger = logging.getLogger(__name__)


@dataclass
class ScrapedItem(Generic[T]):
    """Data class for scraped content."""
    content: T
    source: str
    timestamp: float = field(default_factory=time.time)


class BaseScraper(ABC):
    """Base class for all scrapers in Hypercrawl."""
    
    def __init__(self, name: str = "base"):
        self.name = name
    
    @abstractmethod
    def scrape(self) -> ScrapedItem | list[ScrapedItem]:
        """Perform scraping and return content."""
        pass
    
    def __call__(self) -> ScrapedItem | list[ScrapedItem]:
        """Convenience method to call the scrape function."""
        return self.scrape()
