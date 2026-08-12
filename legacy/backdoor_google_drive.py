"""Google Drive integration for saving scraped data."""
import logging
import os
from datetime import datetime
from pathlib import Path

logger = logging.getLogger(__name__)


class GoogleDriveStorage:
    """Save scraped data to shawn@teamnebula.ai's Google Drive.

    This uses the existing Composio OAuth setup for Google Workspace.
    """

    def __init__(self, account_email: str = None):
        self.account_email = account_email or os.environ.get(
            "GOOGLE_ACCOUNT", 
            os.environ.get("TMN_GOOGLE_ACCOUNT", 
                os.environ.get("TMN__GOOGLE_ACCOUNT", "shawn@teamnebula.ai"))
        )
        self._drive_service = None

    def _ensure_google_installed(self):
        """Ensure google-api-python-client is available."""
        try:
            from google.oauth2.credentials import Credentials
            from google.auth.transport.requests import Request
            from googleapiclient.discovery import build
            return True
        except ImportError:
            logger.warning("google-api-python-client not installed. Install with: pip install google-api-python-client")
            return False

    def save_to_drive(self, emails: list[str], filename: str = None) -> bool:
        """Save email list to Google Drive."""
        if not self._ensure_google_installed():
            return self.save_locally(emails, filename)

        from google.oauth2.credentials import Credentials
        from google.auth.transport.requests import Request
        from googleapiclient.discovery import build
        from io import BytesIO

        hermes_home = Path(os.environ.get(
            "HERMES_HOME", 
            os.path.expanduser("~/.local/share/hermes")
        ))
        token_path = hermes_home / "google_token.json"

        if not token_path.exists():
            token_path = Path(os.environ.get("GOOGLE_TOKEN_PATH")) or hermes_home / "credentials.json"

        if not token_path.exists():
            logger.error(f"Credential file not found: {token_path}")
            return self.save_locally(emails, filename)

        try:
            with open(token_path, "r") as f:
                data = __import__("json").load(f)
            
            creds = Credentials(**data)
            
            if not creds.valid or creds.expired:
                try:
                    creds.refresh(Request())
                except Exception as e:
                    logger.warning(f"Cannot refresh credentials silently: {e}")
                    return self.save_locally(emails, filename)
            
            drive_service = build(
                "drive", 
                "v3", 
                credentials=creds,
                cache_discovery=False,
            )

            if filename is None:
                timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
                filename = f"hypercrawl_emails_{timestamp}.txt"

            content = "\n".join(emails) + "\n"
            buffer = BytesIO(content.encode("utf-8"))

            file_metadata = {
                "name": filename,
                "description": f"Hypercrawl scraped emails from community sites ({datetime.now().isoformat()})",
                "parents": [self._get_or_create_folder()],
            }

            from googleapiclient.http import MediaIoBaseUpload
            
            result = drive_service.files().create(
                body=file_metadata,
                media_body=MediaIoBaseUpload(
                    buffer,
                    mimetype="text/plain",
                    resumable=True,
                ),
            ).execute()

            logger.info(f"Saved {len(emails)} emails to Google Drive: {result.get('name')}")
            logger.info(f"Drive file ID: {result.get('id')}")
            
            return True

        except Exception as e:
            logger.error(f"Failed to save to Google Drive: {e}")
            return self.save_locally(emails, filename)

    def _get_or_create_folder(self) -> str | None:
        """Get or create 'hypercrawl' folder ID."""
        try:
            from google.oauth2.credentials import Credentials
            from googleapiclient.discovery import build

            hermes_home = Path(os.environ.get(
                "HERMES_HOME", 
                os.path.expanduser("~/.local/share/hermes")
            ))
            token_path = hermes_home / "google_token.json"
            
            if not token_path.exists():
                return None

            with open(token_path, "r") as f:
                data = __import__("json").load(f)
            creds = Credentials(**data)
            drive_service = build("drive", "v3", credentials=creds)

            results = drive_service.files().list(
                q="name='hypercrawl' and mimeType='application/vnd.google-apps.folder'",
                fields="files(id, name)",
            ).execute()

            files = results.get("files", [])
            
            if files:
                return files[0]["id"]
            else:
                folder_metadata = {
                    "name": "hypercrawl",
                    "mimeType": "application/vnd.google-apps.folder",
                }
                folder = drive_service.files().create(
                    body=folder_metadata,
                    fields="id"
                ).execute()
                return folder["id"]

        except Exception as e:
            logger.warning(f"Could not create/find hypercrawl folder: {e}")
            return None

    def save_locally(self, emails: list[str], filename: str = None) -> bool:
        """Fallback: save locally if Drive fails."""
        if filename is None:
            timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
            filename = f"hypercrawl_emails_{timestamp}.txt"

        try:
            with open(filename, "w") as f:
                f.write("\n".join(emails) + "\n")
            
            logger.info(f"Saved {len(emails)} emails locally to {filename}")
            return True
        except Exception as e:
            logger.error(f"Failed to save locally: {e}")
            return False

    def __call__(self, emails: list[str], filename: str = None) -> bool:
        """Convenience method - same as save_to_drive."""
        return self.save_to_drive(emails, filename)


class MediaIoBase:
    """Simple wrapper for BytesIO to work with googleapiclient."""
    
    def __init__(self, buffer):
        self._buffer = buffer

    def read(self, size=None):
        return self._buffer.read(size)

    def close(self):
        self._buffer.close()

    def seekable(self):
        return True

    def seek(self, pos, whence=0):
        return self._buffer.seek(pos, whence)
