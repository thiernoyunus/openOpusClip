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


def test_transcript_of_a_trimmed_project_asks_for_the_rest():
    client = MagicMock()
    client.__enter__.return_value.get.return_value = httpx.Response(200, json={**TRANSCRIPT, "partial": {"start": 1, "end": 9}})
    with patch.object(mcp_server, "_client", return_value=client):
        assert json.loads(mcp_server.get_transcript("job"))["partial"] == {"start": 1, "end": 9}
    assert client.__enter__.return_value.post.call_args.args[0].endswith("/api/source-transcript/job/complete")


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


def test_ai_and_posting_tools_send_what_the_backend_accepts():
    """Each body goes through the backend's own request model, so a renamed field fails here."""
    import app

    client = MagicMock()
    http = client.__enter__.return_value
    http.post.return_value = httpx.Response(200, json={})
    with patch.object(mcp_server, "_client", return_value=client):
        http.get.return_value = httpx.Response(
            200, request=httpx.Request("GET", "http://test"),
            json={"captions": [{"text": "hi", "startMs": 5, "endMs": 9}]})
        mcp_server.generate_captions("job", 0)
        assert app.CaptionEnhanceRequest(**http.post.call_args.kwargs["json"]).words == ["hi"]
        mcp_server.suggest_broll("job", 0)
        assert app.BrollSuggestRequest(**http.post.call_args.kwargs["json"]).words[0].startMs == 5
        mcp_server.extend_clip("job", 0, 1.0, 2.0)
        assert app.ExtendClipRequest(**http.post.call_args.kwargs["json"]).end_sec == 2.0

        http.get.return_value = httpx.Response(200, json={"accounts": [
            {"id": "a1", "platform": "youtube", "isActive": True}, {"id": "a2", "platform": "tiktok", "isActive": True}]})
        mcp_server.social_post("job", 2, "tiktok", "caption", zernio_key="k")
        req = app.SocialPostRequest(**http.post.call_args.kwargs["json"])
        assert [a.accountId for a in req.accounts] == ["a2"]
        assert (req.clip_index, req.description, req.scheduled_date) == (2, "caption", None)
