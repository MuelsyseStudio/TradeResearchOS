"""Evaluate deployment and runtime restrictions before opening any network session."""
import json
import os
from pathlib import Path


def require_community_scrapers():
    path = Path(__file__).resolve().parents[4] / "release-config.json"
    config = json.loads(path.read_text(encoding="utf-8-sig")) if path.is_file() else {}
    feature = config.get("features", {}).get("allowCommunityScrapers")
    override = os.getenv("SRW_ALLOW_COMMUNITY_SCRAPERS", "").lower()
    if (config.get("edition", "personal") != "personal" or os.getenv("SRW_EDITION", "personal") != "personal"
            or feature is False or (override not in ("1","true") if override else feature is not True)):
        raise PermissionError("COMMUNITY_SCRAPER_DISABLED")
