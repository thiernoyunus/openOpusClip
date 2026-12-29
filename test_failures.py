"""The plain-language reasons at the top of the failure screen (failures.py)."""

import httpx
import pytest

import app
import failures
import llm
import main

GEMINI_BUSY = RuntimeError("503 UNAVAILABLE. {'error': {'code': 503, 'message': 'This model is currently "
                           "experiencing high demand. Please try again later.', 'status': 'UNAVAILABLE'}}")


@pytest.mark.parametrize("error, code", [
    (GEMINI_BUSY, "provider_busy"),
    (RuntimeError("529 Anthropic (Claude) error: overloaded_error"), "provider_busy"),
    (RuntimeError("500 INTERNAL. {'error': {'code': 500}}"), "provider_error"),
    (RuntimeError("400 INVALID_ARGUMENT. API key not valid. Please pass a valid API key."), "provider_bad_key"),
    (RuntimeError("401 OpenAI error: Incorrect API key provided"), "provider_bad_key"),
    (RuntimeError("404 NOT_FOUND. models/gemini-9 is not found"), "provider_model_missing"),
    (RuntimeError("404 Custom is not running at http://localhost:11434/v1. Start it first."), "provider_offline"),
    (RuntimeError("402 OpenRouter error: Payment required"), "provider_no_credits"),
    (RuntimeError("429 OpenAI error: insufficient_quota"), "provider_no_credits"),
    (RuntimeError("429 RESOURCE_EXHAUSTED. Your prepayment credits are depleted."), "provider_no_credits"),
    (RuntimeError("429 RESOURCE_EXHAUSTED. GenerateRequestsPerDayPerProjectPerModel-FreeTier"), "provider_usage_limit"),
    (RuntimeError(llm._PLAN_ERRORS["subscription_sharing_usage_limit_exceeded"]), "provider_usage_limit"),
    (RuntimeError("429 RESOURCE_EXHAUSTED. retry in 20s"), "provider_rate_limited"),
    (RuntimeError("400 The input token count (2000000) exceeds the maximum number of tokens allowed"), "provider_too_long"),
    (RuntimeError("400 INVALID_ARGUMENT. Something else"), "provider_request_error"),
    (httpx.ConnectError("[Errno 8] nodename nor servname provided"), "provider_offline"),
    (httpx.ReadTimeout("The read operation timed out"), "provider_timeout"),
])
def test_provider_errors_are_told_apart(error, code):
    assert llm.classify_provider_error(error) == code


@pytest.mark.parametrize("message, code", [
    ("ERROR: [youtube] x: Sign in to confirm you're not a bot", "youtube_auth_required"),
    ("ERROR: [youtube] x: Private video. Sign in if you've been granted access", "video_unavailable"),
    ("ERROR: [youtube] x: Video unavailable. This video has been removed by the uploader", "video_unavailable"),
    ("ERROR: unable to download webpage: Failed to resolve 'www.youtube.com'", "download_offline"),
    ("ERROR: unable to download webpage: HTTP Error 429: Too Many Requests", "download_blocked"),
    ("ERROR: Requested format is not available", "download_error"),
])
def test_download_errors_are_told_apart(message, code):
    assert main._download_failure_code(Exception(message)) == code


def test_every_code_has_words_and_both_lists_agree():
    assert main.PIPELINE_FAILURE_CODES == app.PIPELINE_FAILURE_CODES
    vague = {"unknown", "process_exit", "backend_execution_error", "metadata_missing"}
    assert main.PIPELINE_FAILURE_CODES - set(failures._MESSAGES) == vague
    for code in main.PIPELINE_FAILURE_CODES:
        for provider in [None, "custom", *llm.PROVIDERS]:
            title, text = failures._message(code, provider, None)
            assert "{" not in title + text and "None" not in title + text and "Your Your" not in title


def test_the_reported_translation_failure():
    told = failures.explain_job({"failure_code": "provider_busy", "failure_stage": "translate",
                                 "failure_provider": "gemini", "failure_model": "gemini-3.8-flash"})
    assert told["title"] == "Google's AI is too busy right now"
    assert "choose another AI model" in told["text"]
    assert told["ai"] and not told["key"] and told["ready"] == 0


def test_finished_clips_are_not_called_a_failure():
    job = {"failure_code": "disk_full", "logs": ["💾 OpenShorts ran out of disk space. Free up disk space."],
           "result": {"clips": [{"video_url": "a"}, {"pending": True}, {"deleted": True}, {"video_url": "b"}]}}
    told = failures.explain_job(job)
    assert told["title"] == "2 of 3 clips are ready" and told["ready"] == 2
    assert told["text"].startswith("One clip could not be finished. Not enough disk space.")
    assert "Free up disk space." in told["text"]


def test_a_busy_model_gets_minutes_not_seconds(monkeypatch):
    waits, replies = [], [GEMINI_BUSY] * 5
    monkeypatch.setattr(main.time, "sleep", waits.append)

    class Models:
        def generate_content(self, **_):
            if replies:
                raise replies.pop()
            return "answer"

    client = type("Client", (), {"models": Models()})()
    assert main._generate(llm.LLMSettings(), client, "?") == "answer"
    assert waits == [5, 10, 20, 40, 60]


def test_a_part_that_could_not_be_searched_is_told_above_the_clips(monkeypatch, capsys):
    clip = {"start": 10, "end": 40, "virality_score": 80}

    def ask(ai, client, prompt, parse, goal, *_):
        if "from 1200 s" in prompt:
            raise GEMINI_BUSY
        return {"shorts": [dict(clip)]}

    monkeypatch.setattr(main, "_open_ai", lambda: (llm.LLMSettings(api_key="k"), None))
    monkeypatch.setattr(main.llm, "make_client", lambda ai: None)
    monkeypatch.setattr(main, "_ask_ai_json", ask)
    words = [{"word": "a", "start": t, "end": t + 1} for t in range(0, 2400, 10)]
    main.get_viral_clips({"text": "a", "segments": [{"words": words}]}, 2400)
    assert ("📦 Minutes 20-40 could not be searched for clips (Google's AI is too busy right now). "
            "Click Generate more clips to search them again.") in capsys.readouterr().out
