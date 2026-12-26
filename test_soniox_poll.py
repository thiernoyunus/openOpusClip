"""Soniox status checks: a network blip must not throw away a paid transcription.
The network, clock and ffmpeg are all faked; nothing leaves this machine."""
import collections
import time

import httpx
import pytest

import transcription

STATUS = "/v1/transcriptions/t1"
TRANSCRIPT = "/v1/transcriptions/t1/transcript"


class FakeSoniox:
    """Each GET path pops scripted replies; the last one repeats forever."""

    def __init__(self, replies=None):
        self.now = 1000.0
        self.calls = collections.Counter()
        self.get_times = []
        self.replies = {
            STATUS: [{"status": "completed"}],
            TRANSCRIPT: [{"tokens": [{"text": "Hello", "start_ms": 0, "end_ms": 500}]}],
            **(replies or {}),
        }

    def sleep(self, seconds):
        self.now += seconds

    def handle(self, request):
        path = request.url.path
        self.calls[f"{request.method} {path}"] += 1
        if request.method == "DELETE":
            return httpx.Response(204)
        if request.method == "POST":
            return httpx.Response(200, json={"id": "f1" if path == "/v1/files" else "t1"})
        self.get_times.append(self.now)
        queue = self.replies[path]
        reply = queue.pop(0) if len(queue) > 1 else queue[0]
        if isinstance(reply, type):
            if issubclass(reply, httpx.TimeoutException):
                self.now += request.extensions["timeout"]["read"]
            raise reply("dropped", request=request)
        if isinstance(reply, int):
            return httpx.Response(reply)
        return httpx.Response(200, json=reply)

    @property
    def paid(self):
        return self.calls["POST /v1/files"], self.calls["POST /v1/transcriptions"]


@pytest.fixture
def run(monkeypatch):
    real_client = httpx.Client

    def _run(fake):
        monkeypatch.setenv("SONIOX_API_KEY", "test-key")
        monkeypatch.setattr(transcription.subprocess, "run", lambda *a, **k: None)
        monkeypatch.setattr(time, "time", lambda: fake.now)
        monkeypatch.setattr(time, "sleep", fake.sleep)
        monkeypatch.setattr(httpx, "Client", lambda **kw: real_client(
            transport=httpx.MockTransport(fake.handle), **kw))
        return transcription._transcribe_soniox("video.mp4")

    return _run


@pytest.mark.parametrize("path", [STATUS, TRANSCRIPT])
@pytest.mark.parametrize("blip", [httpx.ConnectError, httpx.RemoteProtocolError,
                                  httpx.ReadTimeout, 429, 503])
def test_one_blip_costs_one_upload_and_one_create(run, path, blip):
    fake = FakeSoniox()
    fake.replies[path].insert(0, blip)
    assert run(fake)["text"] == "Hello"
    assert fake.paid == (1, 1)


@pytest.mark.parametrize("path", [STATUS, TRANSCRIPT])
@pytest.mark.parametrize("fault,error", [(httpx.ConnectError, httpx.ConnectError),
                                         (httpx.ReadTimeout, httpx.ReadTimeout),
                                         (503, httpx.HTTPStatusError)])
def test_persistent_failure_gives_up_with_the_original_error(run, path, fault, error):
    fake = FakeSoniox({path: [fault]})
    with pytest.raises(error):
        run(fake)
    assert 240 <= fake.now - 1000 <= 360
    assert fake.paid == (1, 1)


@pytest.mark.parametrize("path", [STATUS, TRANSCRIPT])
def test_401_fails_at_once(run, path):
    fake = FakeSoniox({path: [401]})
    with pytest.raises(httpx.HTTPStatusError):
        run(fake)
    assert fake.calls[f"GET {path}"] == 1
    assert fake.now == 1000


def test_success_resets_the_window_but_not_the_30_minute_limit(run):
    # 200 s of failures, one good answer, repeated: never 5 minutes in a row.
    fake = FakeSoniox({STATUS: ([503] * 40 + [{"status": "processing"}]) * 50})
    with pytest.raises(httpx.HTTPStatusError):
        run(fake)
    assert 1700 < fake.get_times[-1] - 1000 <= 1800


@pytest.mark.parametrize("path", ["/v1/files", "/v1/transcriptions"])
def test_upload_and_create_are_never_retried(run, path):
    fake = FakeSoniox()
    ok = fake.handle

    def handle(request):
        reply = ok(request)
        return httpx.Response(503) if request.url.path == path else reply

    fake.handle = handle
    with pytest.raises(httpx.HTTPStatusError):
        run(fake)
    assert fake.calls[f"POST {path}"] == 1
