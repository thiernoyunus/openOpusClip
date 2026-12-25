"""Checks for translate.py: subtitle events, line breaks, timing, files."""

import json
import os
import subprocess
import tempfile

import translate as tr


def _transcript(words):
    """words: list of (text, start, end)."""
    return {"language": "ar", "segments": [{"words": [
        {"word": w, "start": s, "end": e} for w, s, e in words]}]}


class _FakeModels:
    def __init__(self, reply_for):
        self.reply_for = reply_for
        self.prompts = []

    def generate_content(self, model, contents, config=None):
        self.prompts.append(contents)
        events = json.loads(contents.split("Events to translate (JSON):\n", 1)[1].split("\n\nReply", 1)[0])

        class R:
            text = json.dumps({"events": [{"id": e["id"], "text": self.reply_for(e)} for e in events]})
        return R()


class _FakeClient:
    def __init__(self, reply_for):
        self.models = _FakeModels(reply_for)


def test_events_break_on_sentences_and_pauses():
    t = _transcript([
        ("بسم", 0.0, 0.4), ("الله", 0.4, 0.8), ("الرحمن", 0.8, 1.3), ("الرحيم.", 1.3, 1.9),
        ("الحمد", 2.0, 2.4), ("لله", 2.4, 2.8),
        ("رب", 4.0, 4.3), ("العالمين", 4.3, 5.0),  # after a 1.2 s pause
    ])
    ev = tr.segment_events(t)
    assert [e["source"] for e in ev] == ["بسم الله الرحمن الرحيم.", "الحمد لله", "رب العالمين"]
    assert ev[0]["start"] == 0.0 and ev[0]["end"] == 1.9


def test_long_speech_is_split_to_readable_events():
    words = [(f"word{i}", i * 0.3, i * 0.3 + 0.25) for i in range(60)]
    ev = tr.segment_events(_transcript(words))
    assert len(ev) > 1
    assert all(len(e["source"]) <= 2 * tr.MAX_LINE for e in ev)
    assert all(e["end"] - e["start"] <= 6.5 for e in ev)


def test_wrap_two_lines_at_natural_points():
    text = "The Prophet said that whoever believes in Allah should speak good or stay silent"
    out = tr.wrap(text)
    lines = out.split("\n")
    assert len(lines) == 2 and all(len(l) <= tr.MAX_LINE for l in lines)
    assert not lines[0].lower().endswith((" the", " a", " in"))
    assert tr.wrap("Short line.") == "Short line."
    # Prefers breaking after punctuation.
    assert tr.wrap("He came to the masjid early, and he prayed two rak'ahs before.").split("\n")[0].endswith(",")


def test_timing_rules():
    cues = [
        {"start": 0.0, "end": 0.3, "text": "Yes."},  # too short
        {"start": 0.6, "end": 2.0, "text": "Then he said this"},  # 0.3 s gap before
        {"start": 2.2, "end": 12.0, "text": "A very long one"},  # too long, small gap before
    ]
    tr.fix_timing(cues, duration=20)
    # Too short, so it runs on until 2 frames before the next subtitle.
    assert abs(cues[0]["end"] - (cues[1]["start"] - tr.MIN_GAP)) < 1e-3
    # A gap under half a second is closed to 2 frames.
    assert abs(cues[2]["start"] - cues[1]["end"] - tr.MIN_GAP) < 1e-3
    assert cues[2]["end"] - cues[2]["start"] <= tr.MAX_DURATION + 1e-6


def test_translate_keeps_one_translation_per_event():
    t = _transcript([("قال", 0, 0.5), ("النبي.", 0.5, 1.2), ("صلى", 2.5, 3.0), ("الله", 3.0, 3.4)])
    ev = tr.segment_events(t)
    client = _FakeClient(lambda e: f"EN({e['source']})")
    tr.translate_events(ev, client, "m", source="Arabic", target="English", log=lambda *_: None)
    assert [e["text"] for e in ev] == ["EN(قال النبي.)", "EN(صلى الله)"]
    assert "Arabic" in client.models.prompts[0] and "English" in client.models.prompts[0]


def test_srt_vtt_and_range():
    cues = [{"id": 1, "start": 1.0, "end": 2.5, "source": "س", "text": "Line one\nline two"},
            {"id": 2, "start": 61.2, "end": 63.0, "source": "ص", "text": "Later"}]
    srt = tr.to_srt(cues)
    assert "1\n00:00:01,000 --> 00:00:02,500\nLine one\nline two\n" in srt
    assert "00:01:01,200 --> 00:01:03,000" in srt
    assert tr.to_vtt(cues).startswith("WEBVTT")
    assert "س\nLine one" in tr.to_srt(cues, include_source=True)
    ranged = tr.to_srt(cues, start=60, end=62)
    assert "Later" in ranged and "Line one" not in ranged and "00:00:01,200 --> 00:00:02,000" in ranged


def test_burn_writes_video():
    with tempfile.TemporaryDirectory() as d:
        src = os.path.join(d, "in.mp4")
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=c=gray:s=640x360:d=3",
                        "-f", "lavfi", "-i", "sine=d=3", "-shortest", "-pix_fmt", "yuv420p", src], check=True)
        cues = [{"start": 0.2, "end": 2.5, "source": "بسم الله", "text": "In the name of Allah"}]
        for aspect, show in (("original", False), ("9:16", True)):
            out = os.path.join(d, f"out_{aspect.replace(':', 'x')}.mp4")
            tr.burn(src, cues, out, style="bbc", aspect=aspect, show_source=show, start=0.5, end=2.5)
            w, h = tr.probe_size(out)
            assert (w, h) == ((640, 360) if aspect == "original" else (1080, 1920))


def test_missing_translations_are_asked_again():
    t = _transcript([("قال", 0, 0.5), ("النبي.", 0.5, 1.2), ("صلى", 2.5, 3.0), ("الله", 3.0, 3.4)])
    ev = tr.segment_events(t)
    calls = []

    class Models:
        def generate_content(self, model, contents, config=None):
            ids = [e["id"] for e in json.loads(contents.split("Events to translate (JSON):\n", 1)[1].split("\n\nReply", 1)[0])]
            calls.append(ids)

            class R:
                # First reply skips the second subtitle.
                text = json.dumps({"events": [{"id": i, "text": f"T{i}"} for i in ids[:1]]})
            return R()

    class Client:
        models = Models()

    tr.translate_events(ev, Client(), "m", log=lambda *_: None)
    assert [e["text"] for e in ev] == ["T0", "T1"] and calls == [[0, 1], [1]]


def test_translation_fails_when_lines_stay_missing():
    ev = [{"start": 0, "end": 1, "source": "a"}]

    class Models:
        def generate_content(self, model, contents, config=None):
            class R:
                text = json.dumps({"events": []})
            return R()

    class Client:
        models = Models()

    try:
        tr.translate_events(ev, Client(), "m", log=lambda *_: None)
    except RuntimeError:
        return
    raise AssertionError("an empty reply must not pass as a translation")


class _BusyClient:
    """Answers every event; optionally fails the first `limited` calls with a 429."""
    def __init__(self, limited=0, base_url=None):
        import threading
        from types import SimpleNamespace
        self.lock, self.now, self.peak, self.calls, self.prompts = threading.Lock(), 0, 0, 0, []
        self.limited, self.models = limited, self
        self.settings = SimpleNamespace(base_url=base_url)

    def generate_content(self, model, contents, config=None):
        import time
        from types import SimpleNamespace
        with self.lock:
            self.calls += 1
            self.now += 1
            self.peak = max(self.peak, self.now)
            limited = self.calls <= self.limited
            self.prompts.append(contents)
        time.sleep(0.03)
        with self.lock:
            self.now -= 1
        if limited:
            raise RuntimeError("429 rate limit")
        ids = [e["id"] for e in json.loads(contents.split("Events to translate (JSON):", 1)[1].strip().split("\n")[0])]
        return SimpleNamespace(text=json.dumps({"events": [{"id": i, "text": f"T{i}"} for i in ids]}))


def _events(n):
    return [{"start": i, "end": i + 1, "source": f"s{i}"} for i in range(n)]


def test_long_translation_runs_side_by_side_and_keeps_order():
    client, ev = _BusyClient(), _events(1000)
    tr.translate_events(ev, client, "m", log=lambda *_: None)
    assert [e["text"] for e in ev] == [f"T{i}" for i in range(1000)]
    assert 1 < client.peak <= tr.PARALLEL_CALLS
    # Every later batch is shown finished translations, so terms stay the same.
    assert all('"translation": "T' in p for p in client.prompts[1:])


def test_local_model_gets_one_request_at_a_time():
    client = _BusyClient(base_url="http://localhost:11434/v1")
    tr.translate_events(_events(300), client, "m", log=lambda *_: None)
    assert client.peak == 1


def test_rate_limit_waits_instead_of_failing():
    client, ev, slept, real = _BusyClient(limited=3), _events(10), [], tr.time
    from types import SimpleNamespace
    tr.time = SimpleNamespace(sleep=slept.append)
    try:
        tr.translate_events(ev, client, "m", log=lambda *_: None)
    finally:
        tr.time = real
    assert ev[9]["text"] == "T9" and slept == list(tr.RATE_LIMIT_WAITS)
