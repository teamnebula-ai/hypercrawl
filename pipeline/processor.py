"""Hypercrawl data processor for handling scraped content."""
from __future__ import annotations
import logging
from typing import Callable
from pathlib import Path
import json

logger = logging.getLogger(__name__)


class EmailProcessor:
    """Processor for handling and deduplicating scraped emails."""
    
    def __init__(
        self,
        output_dir: str = str(Path(__file__).parent.parent / "data" / "scraped"),
    ):
        self.output_dir = Path(output_dir)
        self.output_dir.mkdir(exist_ok=True)
        self.logger = logging.getLogger(__name__)
    
    def process_emails(
        self,
        email_list: list[str],
        source: str = "unknown",
    ) -> list[tuple[str, str]]:
        """Process and deduplicate email list.
        
        Args:
            email_list: Raw list of emails to process
            source: Source of the emails
            
        Returns:
            List of (email, domain) tuples
        """
        self.logger.info("Processing %d emails from %s", len(email_list), source)
        
        # Deduplicate and validate emails
        unique_emails = list(set(email_list))
        
        # Simple email validation
        valid_emails = []
        domains = set()
        
        for email in unique_emails:
            email = email.strip()
            # Basic validation: must contain @ and valid domain
            if "@" in email and "." in email.split("@")[-1]:
                domain = email.split("@")[-1]
                if domain not in domains:
                    domains.add(domain)
                    valid_emails.append(email)
        
        self.logger.info("Validated %d unique emails", len(valid_emails))
        
        # Save processed emails
        output_path = Path(self.output_dir) / f"{source}_emails.txt"
        with open(output_path, "w", encoding="utf-8") as f:
            for email in valid_emails:
                f.write(email + "\n")
        
        self.logger.info("Saved emails to %s", output_path)
        
        return list(zip(valid_emails, domains))
    
    def __call__(
        self,
        email_list: list[str],
        source: str = "unknown",
    ) -> list[tuple[str, str]]:
        """Convenience method to process emails."""
        return self.process_emails(email_list, source)


class DataProcessor:
    """Base processor class for all data processing."""
    
    def __init__(
        self,
        output_dir: str = str(Path(__file__).parent.parent / "data" / "scraped"),
    ):
        self.output_dir = Path(output_dir)
        self.output_dir.mkdir(exist_ok=True)
        self.logger = logging.getLogger(__name__)
    
    def save_data(
        self,
        data: dict,
        filename: str,
        source: str = "unknown",
    ):
        """Save data to file."""
        filepath = self.output_dir / f"{source}_{filename}"
        with open(filepath, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
        self.logger.info("Saved %s to %s", filename, filepath)
