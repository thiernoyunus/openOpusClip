import json
from unittest.mock import MagicMock, patch

import httpx

import mcp_server


def _call(tool, payload, *args, status=200, **kw):
    client = MagicMock()
    client.__enter__.return_value.get.return_value = (
        httpx.Response(status, text=payload) if isinstance(payload, str) else httpx.Response(status, json=payload))
    with patch.object(mcp_server, "_client", return_value=client):
        return tool(*args, **kw)


# The shape /api/source-transcript returns: the text is only in the words.
TRANSCRIPT = {"segments": [{"start": 1.0, "end": 2.0, "words": [
    {"text": "مرحبا", "start": 1.0, "end": 1.4}, {"text": "there.", "start": 1.5, "end": 2.0}]}]}


def test_transcript_sends_text_per_segment_and_word_timings_only_when_asked():
    short = _call(mcp_server.get_transcript, TRANSCRIPT, "job")
    assert json.loads(short) == {"segments": [{"start": 1.0, "end": 2.0, "text": "مرحبا there."}]}
    assert "مرحبا" in short
    assert json.loads(_call(mcp_server.get_transcript, TRANSCRIPT, "job", word_timings=True)) == TRANSCRIPT


def test_status_keeps_only_the_latest_logs():
    logs = [f"line {i}" for i in range(100)] + ["x" * 5000]
    data = json.loads(_call(mcp_server.check_status, {"status": "processing", "logs": logs}, "job"))
    assert data["status"] == "processing"
    assert len(data["logs"]) == 20
    assert data["logs"][0] == "line 81"
    assert len(data["logs"][-1]) == 300


def test_errors_still_come_through():
    for tool in (mcp_server.check_status, mcp_server.get_transcript):
        assert json.loads(_call(tool, {"detail": "Job not found"}, "job", status=404))["detail"] == "Job not found"
        assert _call(tool, "Bad gateway", "job", status=502) == "Bad gateway"
