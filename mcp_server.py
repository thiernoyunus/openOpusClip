"""
MCP Server for OpenOpusClips

Lets any AI agent (Claude Desktop, Codex, etc.) control the video
processing pipeline through the standard Model Context Protocol.

Start the backend first (python app.py or docker compose up), then
run this server:

    python mcp_server.py

Or add to Claude Desktop config (~/.claude/claude_desktop_config.json):

    {
      "mcpServers": {
        "openopusclips": {
          "command": "python",
          "args": ["/path/to/OpenOpusClips/mcp_server.py"]
        }
      }
    }
"""

import os
import json
import httpx
from mcp.server.mcpserver import MCPServer

try:
    import keyring
except ImportError:
    keyring = None

mcp = MCPServer(
    name="openopusclips",
    description="Control OpenOpusClips: process videos, generate clips, add effects, post to social media.",
)

API = os.environ.get("OPENSHORTS_API", "http://127.0.0.1:8000")
KEYRING_SERVICE = os.environ.get("OPENOPUSCLIPS_KEYRING_SERVICE", "openopusclips")
KEYRING_USERNAME = "gemini"


def _url(path: str) -> str:
    return f"{API}{path}"


def _client(**kw):
    """ponytail: default timeout 120s for slow video processing, caller can override."""
    return httpx.Client(timeout=kw.pop("timeout", 120), **kw)


def _gemini_key(explicit: str = "") -> str:
    """Use an explicit key, then local env/keychain credentials."""
    if explicit:
        return explicit
    if os.environ.get("GEMINI_API_KEY"):
        return os.environ["GEMINI_API_KEY"]
    if keyring is not None:
        try:
            return keyring.get_password(KEYRING_SERVICE, KEYRING_USERNAME) or ""
        except Exception:
            pass
    return ""


def _dumps(data) -> str:
    return json.dumps(data, separators=(",", ":"), ensure_ascii=False)


def _json(r):
    """Return compact JSON if possible, else plain text. An AI reads (and pays for) every space."""
    try:
        return _dumps(r.json())
    except Exception:
        return r.text


# ── Core pipeline ──────────────────────────────────────────────────────


def process_video(
    url: str,
    acknowledged: bool = True,
    num_clips: int = 5,
    api_key: str = "",
    language: str = "",
    aspect_ratio: str = "9:16",
    caption_style: str = "",
    framing: str = "auto",
) -> str:
    """Submit a YouTube URL for processing into short clips.

    Permission is confirmed by default for this local MCP. Set acknowledged=False to refuse.
    """
    api_key = _gemini_key(api_key)
    if not api_key:
        return "Error: api_key (Gemini API key) is required"
    if not acknowledged:
        return "Error: You must set acknowledged=True to confirm you own the content or have rights to process it."

    data = {
        "url": url,
        "acknowledged": True,
        "numClips": num_clips,
        "aspect_ratio": aspect_ratio,
        "framingMode": framing,
    }
    headers = {"X-Gemini-Key": api_key}
    if language:
        data["language"] = language
    if caption_style:
        data["captionStyle"] = caption_style

    with _client(headers=headers) as c:
        r = c.post(_url("/api/process"), json=data)
        return _json(r)


def upload_and_process(
    file_path: str,
    acknowledged: bool = True,
    num_clips: int = 5,
    api_key: str = "",
    language: str = "",
) -> str:
    """Upload a local video file and process it into short clips.

    Permission is confirmed by default for this local MCP. Set acknowledged=False to refuse.
    """
    api_key = _gemini_key(api_key)
    if not api_key:
        return "Error: api_key (Gemini API key) is required"
    if not acknowledged:
        return "Error: You must set acknowledged=True to confirm you own the content or have rights to process it."
    if not os.path.isfile(file_path):
        return f"Error: file not found: {file_path}"

    data = {
        "numClips": num_clips,
        "acknowledged": "true",
    }
    if language:
        data["language"] = language

    headers = {"X-Gemini-Key": api_key}
    with _client(headers=headers) as c:
        with open(file_path, "rb") as f:
            r = c.post(
                _url("/api/process"),
                data=data,
                files={"file": (os.path.basename(file_path), f)},
            )
            return _json(r)


STATUS_LOG_LINES = 20


def check_status(job_id: str) -> str:
    """Check processing progress for a job. Returns the stage and the latest log lines."""
    with _client(timeout=10) as c:
        r = c.get(_url(f"/api/status/{job_id}"))
        try:
            data = r.json()
            data["logs"] = [line[-300:] for line in (data.get("logs") or [])[-STATUS_LOG_LINES:]]
        except (ValueError, AttributeError, TypeError):
            return _json(r)
        return _dumps(data)


def get_results(job_id: str) -> str:
    """Get finished clips for a completed job. Call after check_status shows done."""
    with _client(timeout=10) as c:
        r = c.get(_url(f"/api/status/{job_id}"))
        data = r.json()
        result = data.get("result")
        if not result:
            return f"Job not finished yet. Status: {data.get('status', 'unknown')}"
        return _dumps(result)


def list_jobs() -> str:
    """List all projects with their status and clip counts."""
    with _client(timeout=10) as c:
        r = c.get(_url("/api/status/all"))
        return _json(r)


def delete_job(job_id: str) -> str:
    """Delete a project and its output files."""
    with _client(timeout=10) as c:
        r = c.delete(_url(f"/api/jobs/{job_id}"))
        return _json(r)


def get_transcript(job_id: str, word_timings: bool = False) -> str:
    """Get the full transcript for a processed video, with start/end seconds per segment.

    Set word_timings=True only if you need the time of every single word (about 10x longer).
    """
    with _client(timeout=10) as c:
        r = c.get(_url(f"/api/source-transcript/{job_id}"))
        try:
            data = r.json()
            if not word_timings:
                for segment in data.get("segments") or []:
                    segment["text"] = " ".join(w["text"] for w in segment.pop("words"))
        except (ValueError, AttributeError, TypeError, KeyError):
            return _json(r)
        return _dumps(data)


def extend_clip(
    job_id: str,
    clip_index: int,
    start_sec: float,
    end_sec: float,
) -> str:
    """Extend a clip to a longer time range. Use get_transcript first for timestamps."""
    with _client(timeout=10) as c:
        r = c.post(
            _url(f"/api/clips/{job_id}/{clip_index}/extend"),
            json={"start_sec": start_sec, "end_sec": end_sec},
        )
        return _json(r)


# ── AI features ────────────────────────────────────────────────────────


def _clip_words(client, job_id: str, clip_index: int) -> list:
    r = client.get(_url(f"/api/clip/{job_id}/{clip_index}/transcript"))
    r.raise_for_status()
    return r.json()["captions"]


def generate_captions(job_id: str, clip_index: int, api_key: str = "") -> str:
    """Pick emojis and highlight words for a clip's captions, by word position."""
    api_key = _gemini_key(api_key)
    with _client(timeout=120) as c:
        try:
            words = _clip_words(c, job_id, clip_index)
        except httpx.HTTPStatusError as e:
            return _json(e.response)
        r = c.post(
            _url("/api/captions/enhance"),
            json={"words": [w["text"] for w in words]},
            headers={"X-Gemini-Key": api_key} if api_key else {},
        )
        return _json(r)


def suggest_broll(job_id: str, clip_index: int, api_key: str = "") -> str:
    """Suggest B-roll footage ideas for a clip with timecodes and descriptions."""
    api_key = _gemini_key(api_key)
    with _client(timeout=120) as c:
        try:
            words = _clip_words(c, job_id, clip_index)
        except httpx.HTTPStatusError as e:
            return _json(e.response)
        r = c.post(
            _url("/api/broll/suggest"),
            json={"words": [{"text": w["text"], "startMs": w["startMs"]} for w in words]},
            headers={"X-Gemini-Key": api_key} if api_key else {},
        )
        return _json(r)


# ── Social posting ─────────────────────────────────────────────────────


def social_post(
    job_id: str,
    clip_index: int,
    platform: str,
    caption: str,
    schedule: str = "",
    zernio_key: str = "",
    account_id: str = "",
) -> str:
    """Publish or schedule a clip to one connected account.

    platform: tiktok, instagram, youtube. schedule: ISO-8601 time in UTC, empty to publish now.
    account_id: an id from social_accounts, needed only when the platform has several accounts.
    """
    if not zernio_key:
        return "Error: zernio_key is required"
    with _client(timeout=300) as c:  # the video uploads during this call
        r = c.get(_url("/api/social/accounts"), headers={"X-Zernio-Key": zernio_key})
        if r.status_code != 200:
            return _json(r)
        accounts = [{"accountId": a["id"], "platform": platform} for a in r.json()["accounts"]
                    if a["platform"] == platform and a["isActive"] and account_id in ("", a["id"])]
        if not accounts:
            return f"Error: no connected {platform} account"
        if len(accounts) > 1:
            ids = ", ".join(a["accountId"] for a in accounts)
            return f"Error: several {platform} accounts are connected, pass account_id (one of: {ids})"
        r = c.post(_url("/api/social/post"), json={
            "job_id": job_id,
            "clip_index": clip_index,
            "api_key": zernio_key,
            "accounts": accounts,
            "description": caption,
            "scheduled_date": schedule or None,
        })
        return _json(r)


def social_accounts(zernio_key: str = "") -> str:
    """List connected social media accounts."""
    headers = {}
    if zernio_key:
        headers["X-Zernio-Key"] = zernio_key
    with _client(timeout=10) as c:
        r = c.get(_url("/api/social/accounts"), headers=headers)
        return _json(r)


def social_analytics(zernio_key: str = "") -> str:
    """Get analytics for published posts (views, likes, engagement)."""
    headers = {}
    if zernio_key:
        headers["X-Zernio-Key"] = zernio_key
    with _client(timeout=10) as c:
        r = c.get(_url("/api/social/analytics"), headers=headers)
        return _json(r)


# ── Register tools and run ─────────────────────────────────────────────

mcp.add_tool(process_video)
mcp.add_tool(upload_and_process)
mcp.add_tool(check_status)
mcp.add_tool(get_results)
mcp.add_tool(list_jobs)
mcp.add_tool(delete_job)
mcp.add_tool(get_transcript)
mcp.add_tool(extend_clip)
mcp.add_tool(generate_captions)
mcp.add_tool(suggest_broll)
mcp.add_tool(social_post)
mcp.add_tool(social_accounts)
mcp.add_tool(social_analytics)

if __name__ == "__main__":
    mcp.run(transport="stdio")
