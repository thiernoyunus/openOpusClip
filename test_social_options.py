"""Checks for posting a clip and rescheduling a post (Zernio).

Run: .venv/bin/python -m pytest test_social_options.py
"""
import asyncio
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

import app


def _posted(tmp_path, accounts=(("youtube", {}),), **fields):
    """The payload Zernio gets for a clip whose own caption is "AI caption"."""
    (tmp_path / "job").mkdir()
    (tmp_path / "job" / "a.mp4").write_bytes(b"video")
    clip = {"video_url": "/videos/job/a.mp4", "title": "AI title", "video_description_for_instagram": "AI caption"}
    zernio = AsyncMock(return_value={})
    req = app.SocialPostRequest(job_id="job", clip_index=0, api_key="k", accounts=[
        {"accountId": "a", "platform": platform, **options} for platform, options in accounts], **fields)
    with patch.object(app, "OUTPUT_DIR", str(tmp_path)), \
            patch.dict(app.jobs, {"job": {"result": {"clips": [clip]}}}), \
            patch.object(app, "_zernio_upload_media", return_value="https://media"), \
            patch.object(app, "_zernio_request", zernio):
        asyncio.run(app.post_to_socials(req))
    return zernio.call_args.kwargs["json_body"]


def test_a_cleared_caption_stays_empty(tmp_path):
    assert not _posted(tmp_path, description="").get("content")


def test_a_missing_caption_uses_the_clips_own(tmp_path):
    assert _posted(tmp_path)["content"] == "AI caption"


def test_account_options(tmp_path):
    platforms = _posted(tmp_path, accounts=[
        ("youtube", {}), ("youtube", {"visibility": "unlisted"}),
        ("instagram", {"thumbOffset": 2500}), ("instagram", {"thumbOffset": -5})])["platforms"]
    assert [p.get("platformSpecificData") for p in platforms] == [
        {"title": "AI title", "visibility": "public"}, {"title": "AI title", "visibility": "unlisted"},
        {"thumbOffset": 2500}, None]


def test_unknown_visibility_is_refused():
    with pytest.raises(ValidationError):
        app.SocialAccountTarget(accountId="a", platform="youtube", visibility="hidden")


def test_reschedule_counts_the_week_from_the_upload():
    now = datetime.now(timezone.utc)
    zernio = AsyncMock(return_value={"post": {"createdAt": (now - timedelta(days=5)).isoformat()}})
    with patch.object(app, "_zernio_request", zernio):
        with pytest.raises(HTTPException) as error:
            asyncio.run(app.update_social_post("p", {"scheduledFor": (now + timedelta(days=4)).isoformat()}, "k"))
        assert error.value.status_code == 400
        asyncio.run(app.update_social_post("p", {"scheduledFor": (now + timedelta(days=1)).isoformat()}, "k"))
    assert zernio.call_args.args[0] == "PUT"
