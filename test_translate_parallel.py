"""Checks for main.translate_chosen_clips: clips translated three at a time."""

import json
import threading
import time
from types import SimpleNamespace

import pytest

import main

ARGS = SimpleNamespace(target_language="English", source_language="ar", translate_notes="")


class _Provider:
    """Fake AI provider. reply(clip, call_number) may sleep or raise."""

    def __init__(self, reply):
        self.reply = reply
        self.lock = threading.Lock()
        self.calls, self.clients, self.active, self.peak = [], 0, 0, 0

    def make_client(self, ai):
        self.clients += 1
        return SimpleNamespace(models=SimpleNamespace(generate_content=self.generate))

    def generate(self, model, contents, config=None):
        events = json.loads(contents.split("Events to translate (JSON):\n", 1)[1].split("\n\nReply", 1)[0])
        clip = int(events[0]["source"].strip("w."))
        with self.lock:
            self.calls.append(clip)
            number = len(self.calls)
            self.active += 1
            self.peak = max(self.peak, self.active)
        try:
            self.reply(clip, number)
        finally:
            with self.lock:
                self.active -= 1
        return SimpleNamespace(text=json.dumps(
            {"events": [{"id": e["id"], "text": "T" + e["source"]} for e in events]}))


def _run(monkeypatch, reply, clips=12, wait=0.05):
    """Translate `clips` one-line clips. Returns (provider, clips_data, exit code)."""
    provider = _Provider(reply)
    ai = SimpleNamespace(provider="gemini", model="m", label="Fake")
    monkeypatch.setattr(main.llm, "settings_from_env", lambda: ai)
    monkeypatch.setattr(main.llm, "has_credentials", lambda _: True)
    monkeypatch.setattr(main.llm, "make_client", provider.make_client)
    monkeypatch.setattr(main.llm, "get_gemini_retry_delay", lambda e, fallback: wait)
    words = [{"word": f"w{i}.", "start": i * 10 + 1, "end": i * 10 + 3} for i in range(clips)]
    data = {"shorts": [{"start": i * 10, "end": i * 10 + 10} for i in range(clips)]}
    code = None
    try:
        main.translate_chosen_clips(data, {"language": "ar", "segments": [{"words": words}]}, ARGS)
    except SystemExit as e:
        code = e.code
    return provider, data, code


def _texts(data):
    return [c["translation"]["cues"][0]["text"] for c in data["shorts"]]


def _expected(n):
    return [f"Tw{i}." for i in range(n)]


def test_three_at_a_time_and_results_stay_on_their_clip(monkeypatch, capsys):
    # Earlier clips answer later, so they finish out of order.
    provider, data, code = _run(monkeypatch, lambda clip, n: time.sleep(0.03 * (3 - clip % 3)))
    assert code is None and _texts(data) == _expected(12)
    assert provider.peak == 3 and provider.clients <= 3 and len(provider.calls) == 12
    assert data["translate_clips"] == {"target_language": "English", "source_language": "ar", "notes": ""}
    out = capsys.readouterr().out
    done = [line for line in out.splitlines() if "✅" in line]
    assert [int(line.split()[2].rstrip(":")) for line in done] == list(range(1, 13))
    assert "   Clip 12: 🌐 Translated 1/1 subtitles" in out.splitlines()


def test_failure_is_reported_once_and_stops_new_calls(monkeypatch, capsys):
    both_failing = threading.Barrier(2)

    def reply(clip, n):
        if clip == 0:
            time.sleep(0.2)  # already running when the others fail: allowed to finish
        else:
            both_failing.wait(5)
            raise RuntimeError("401 bad key")

    provider, data, code = _run(monkeypatch, reply)
    assert code == 2 and sorted(provider.calls) == [0, 1, 2]
    out = capsys.readouterr().out
    assert out.count("OPENSHORTS_FAILURE") == 1 and out.count("❌") == 1
    assert "translate_clips" not in data


def test_failure_ends_another_clips_wait_without_a_new_call(monkeypatch):
    def reply(clip, n):
        if clip == 0:
            raise RuntimeError("503 overloaded")  # would wait 30 s, then call again
        time.sleep(0.1)
        raise RuntimeError("401 bad key")

    started = time.monotonic()
    provider, _, code = _run(monkeypatch, reply, wait=30)
    assert code == 2 and sorted(provider.calls) == [0, 1, 2]
    assert time.monotonic() - started < 5


@pytest.mark.parametrize("workers", [1, 3])
def test_five_calls_per_window_succeeds(monkeypatch, workers):
    monkeypatch.setattr(main, "TRANSLATE_WORKERS", workers)
    window, lock = [], threading.Lock()

    def reply(clip, n):
        with lock:
            now = time.monotonic()
            window[:] = [t for t in window if now - t < 0.3]
            if len(window) >= 5:
                raise RuntimeError("429 RESOURCE_EXHAUSTED")
            window.append(now)

    provider, data, code = _run(monkeypatch, reply, wait=0.35)
    assert code is None and _texts(data) == _expected(12)
    # 12 good calls; each worker is refused at most once per full window.
    assert len(provider.calls) <= 12 + 3 * workers


def test_rate_limit_in_parallel_falls_back_to_one_at_a_time(monkeypatch):
    # A provider that allows one call at a time: clip 0 holds the slot until
    # the two clips beside it have used up their tries.
    slot, refused = threading.Lock(), []

    def reply(clip, n):
        if not slot.acquire(blocking=False):
            refused.append(clip)
            raise RuntimeError("429 rate limit")
        try:
            deadline = time.monotonic() + 5
            while clip == 0 and len(refused) < 6 and time.monotonic() < deadline:
                time.sleep(0.01)
        finally:
            slot.release()

    provider, data, code = _run(monkeypatch, reply, clips=6)
    assert code is None and _texts(data) == _expected(6)
    assert sorted(refused) == [1, 1, 1, 2, 2, 2]
    assert provider.calls[-5:] == [1, 2, 3, 4, 5]


def test_lasting_rate_limit_fails_after_one_more_round(monkeypatch, capsys):
    def reply(clip, n):
        raise RuntimeError("429 rate limit")

    provider, _, code = _run(monkeypatch, reply)
    assert code == 2 and len(provider.calls) <= 12  # 3 clips x 3 tries, then 1 x 3
    assert capsys.readouterr().out.count("OPENSHORTS_FAILURE") == 1
