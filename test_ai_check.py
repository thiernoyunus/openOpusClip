"""AI trouble shows before the long transcription, and a lost connection after it
does not throw the transcript away."""
import json
import threading
import types
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
import pytest

import llm
import main


def use_ai(monkeypatch, answer, **env):
    """Make every AI call run answer(); returns the list of calls."""
    calls = []

    def generate_content(**kwargs):
        calls.append(kwargs)
        return answer(len(calls))
    client = types.SimpleNamespace(models=types.SimpleNamespace(generate_content=generate_content))
    monkeypatch.setattr(llm, "make_client", lambda ai: client)
    for key, value in {"LLM_PROVIDER": "gemini", "LLM_API_KEY": "k", "LLM_MODEL": "gemini-x", **env}.items():
        monkeypatch.setenv(key, value)
    return calls


def fails(error):
    def answer(_):
        raise error
    return answer


@pytest.mark.parametrize("error", [
    "400 INVALID_ARGUMENT. {'message': 'API key not valid. Please pass a valid API key.'}",
    "401 OpenAI error: Incorrect API key",
    "402 OpenRouter error: more credits needed",
    "404 NOT_FOUND. models/gemini-x is not found",
    "429 OpenAI error: insufficient_quota",
    "429 RESOURCE_EXHAUSTED. {'quotaId': 'GenerateRequestsPerDayPerProjectPerModel-FreeTier'}",
    str(llm._plan_error({"code": "subscription_sharing_usage_limit_exceeded"}, 429)),
    llm.chatgpt_auth.NotSignedIn("ChatGPT sign-in expired."),
    str(llm._plan_error({"code": "subscription_sharing_user_not_eligible"}, 403)),
])
def test_errors_that_stay_stop_the_job_first(monkeypatch, capsys, error):
    use_ai(monkeypatch, fails(error if isinstance(error, Exception) else RuntimeError(error)))
    with pytest.raises(SystemExit):
        main.check_ai_first("analyze")
    assert "OPENSHORTS_FAILURE:analyze:provider_" in capsys.readouterr().out


@pytest.mark.parametrize("error", [
    RuntimeError("503 UNAVAILABLE. The model is overloaded"),
    RuntimeError("500 INTERNAL"),
    llm._plan_error({"code": "subscription_sharing_usage_unavailable"}, 503),
    RuntimeError("429 RESOURCE_EXHAUSTED. {'quotaId': 'GenerateRequestsPerMinutePerProject'}"),
    httpx.ConnectError("no internet"),
    KeyError("something new"),
])
def test_errors_that_may_pass_do_not_stop_it(monkeypatch, error):
    use_ai(monkeypatch, fails(error))
    main.check_ai_first("analyze")


def test_missing_key_stops_and_a_working_ai_passes(monkeypatch):
    calls = use_ai(monkeypatch, lambda n: None)
    main.check_ai_first("analyze")
    assert len(calls) == 1
    monkeypatch.setenv("LLM_API_KEY", "")
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    with pytest.raises(SystemExit):
        main.check_ai_first("translate")


def test_local_model_is_only_checked_for_running(monkeypatch):
    calls = use_ai(monkeypatch, lambda n: None, LLM_PROVIDER="custom", LLM_API_KEY="",
                   LLM_BASE_URL="http://localhost:11434/v1")
    monkeypatch.setattr(httpx, "get", lambda url, **k: httpx.Response(404))
    main.check_ai_first("analyze")
    monkeypatch.setattr(httpx, "get", lambda url, **k: fails(httpx.ConnectError("refused"))(0))
    with pytest.raises(SystemExit):
        main.check_ai_first("analyze")
    assert calls == []


@pytest.fixture
def clock(monkeypatch):
    now = [0.0]
    monkeypatch.setattr(main.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(main.time, "sleep", lambda s: now.__setitem__(0, now[0] + s))
    return now


def ask(monkeypatch, answer):
    calls = use_ai(monkeypatch, answer)
    ai, client = main._open_ai()
    return calls, lambda: main._ask_ai_json(ai, client, "p", json.loads, "find clips")


def reply():
    return types.SimpleNamespace(text='{"ok": 1}', usage_metadata=None)


def test_waits_for_the_connection_to_come_back(monkeypatch, clock):
    def answer(n):
        if clock[0] < 200:
            raise httpx.ConnectError("no internet")
        return reply()
    _, run = ask(monkeypatch, answer)
    assert run()["ok"] == 1


def test_gives_up_when_it_stays_away(monkeypatch, clock):
    _, run = ask(monkeypatch, fails(httpx.RemoteProtocolError("Server disconnected")))
    with pytest.raises(main.ClipAnalysisError):
        run()
    assert clock[0] <= main.OFFLINE_PATIENCE


def test_server_errors_get_another_try(monkeypatch, clock):
    calls, run = ask(monkeypatch, lambda n: reply() if n == 3 else fails(RuntimeError("502 OpenRouter error: bad gateway"))(n))
    assert run()["ok"] == 1 and len(calls) == 3
    calls, run = ask(monkeypatch, fails(RuntimeError("401 wrong key")))
    with pytest.raises(main.ClipAnalysisError):
        run()
    assert len(calls) == 1


@pytest.fixture
def google(monkeypatch):
    """A stand-in for Google's server, asked by Google's own client library."""
    pytest.importorskip("google.genai")
    keys = []

    class Google(BaseHTTPRequestHandler):
        def do_POST(self):
            self.rfile.read(int(self.headers["Content-Length"]))
            keys.append(self.headers["x-goog-api-key"])
            good = keys[-1] == "good"
            body = json.dumps(
                {"candidates": [{"content": {"parts": [{"text": '{"ok": true}'}]}}]} if good else
                {"error": {"code": 400, "status": "INVALID_ARGUMENT",
                           "message": "API key not valid. Please pass a valid API key."}}).encode()
            self.send_response(200 if good else 400)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Google)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    monkeypatch.setenv("GOOGLE_GEMINI_BASE_URL", f"http://127.0.0.1:{server.server_port}")
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    monkeypatch.setenv("LLM_PROVIDER", "gemini")
    monkeypatch.setenv("LLM_MODEL", "gemini-x")
    yield keys
    server.shutdown()
    server.server_close()


def test_the_question_really_reaches_google(google, monkeypatch, capsys):
    monkeypatch.setenv("LLM_API_KEY", "good")
    main.check_ai_first("analyze")
    assert google == ["good"]
    assert "did not answer" not in capsys.readouterr().out
    monkeypatch.setenv("LLM_API_KEY", "wrong")
    with pytest.raises(SystemExit):
        main.check_ai_first("analyze")
    assert google == ["good", "wrong"]


def test_a_gemini_client_works_without_keeping_it_in_a_variable(google):
    ai = llm.LLMSettings(provider="gemini", api_key="good", model="gemini-x")
    reply = llm.make_client(ai).models.generate_content(model=ai.model, contents="x")
    assert reply.text == '{"ok": true}'
