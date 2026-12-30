"""Long recordings are transcribed in parts, side by side. Put together, the parts
have to give every word once, in order and at its own time."""
import sys
import threading
import time
import types

import numpy as np
import pytest

import transcription as t

RATE = 16000


class Model:
    """Hears one word a second: the number written into that second's samples."""

    def __init__(self, fail_at=None, delay=0.0):
        self.fail_at, self.delay = fail_at, delay
        self.starts, self.languages, self.heard = [], set(), 0

    def detect_language(self, audio, vad_filter):
        return "de", 0.9, []

    def transcribe(self, audio, language=None, **options):
        if isinstance(audio, str):
            return (types.SimpleNamespace(start=0, end=1, text="whole", words=[]) for _ in "1"), \
                types.SimpleNamespace(language="en", language_probability=1.0)
        self.starts.append(round(float(audio[RATE // 2]) * 1e4))
        self.languages.add(language)

        def word(second):
            number = round(float(audio[second * RATE + RATE // 2 - RATE // 10]) * 1e4)
            return types.SimpleNamespace(word=f" {number}", start=second + 0.1, end=second + 0.8, probability=1.0)

        def segments():
            seconds = round(len(audio) / RATE)
            for a in range(0, seconds, 7):  # segments that ignore where parts meet
                time.sleep(self.delay)
                words = [word(s) for s in range(a, min(a + 7, seconds))]
                if self.fail_at in [int(w.word) for w in words]:
                    raise RuntimeError("out of memory")
                self.heard += 1
                yield types.SimpleNamespace(start=words[0].start, end=words[-1].end,
                                            text="".join(w.word for w in words), words=words)
        return segments(), None


def recording(seconds):
    audio = np.repeat(np.arange(seconds, dtype="float32") / 1e4, RATE)
    audio.reshape(seconds, RATE)[:, -RATE // 5:] = 0  # a pause after every word
    audio.reshape(seconds, RATE)[:, :RATE // 10] = 0
    return audio


@pytest.fixture
def run(monkeypatch):
    loads = []

    def start(model, seconds, workers=4, video_seconds=None, name="base", **kw):
        monkeypatch.setitem(sys.modules, "faster_whisper",
                            types.SimpleNamespace(decode_audio=lambda path: recording(seconds)))
        monkeypatch.setattr(t, "media_duration", lambda path: video_seconds or seconds)
        monkeypatch.setattr(t, "_faster_whisper_device", lambda: ("cpu", "int8"))
        monkeypatch.setattr(t, "_load_faster_whisper", lambda *a: loads.append(a[3:]) or model)
        monkeypatch.setenv("OPENSHORTS_SPEECH_WORKERS", str(workers))
        return t._transcribe_faster_whisper("x.mp4", name, **kw)
    start.loads = loads
    return start


@pytest.mark.parametrize("seconds, workers, parts", [(2000, 4, 4), (5000, 4, 8), (400, 8, 2), (725, 3, 3)])
def test_every_word_once_in_order_at_its_own_time(run, seconds, workers, parts):
    model = Model()
    result = run(model, seconds, workers)
    words = [w for s in result["segments"] for w in s["words"]]
    assert [int(w["word"]) for w in words] == list(range(seconds))
    assert all(int(w["word"]) <= w["start"] < w["end"] <= int(w["word"]) + 1 for w in words)
    assert result["text"].split() == [str(n) for n in range(seconds)]
    assert all(a["end"] <= b["start"] for a, b in zip(result["segments"], result["segments"][1:]))
    assert len(model.starts) == parts
    assert model.languages == {"de"} and result["language"] == "de"


@pytest.mark.parametrize("seconds, workers, video_seconds", [(359, 4, None), (2000, 1, None), (100, 4, 2000)])
def test_short_recordings_and_one_core_work_as_before(run, seconds, workers, video_seconds):
    result = run(Model(), seconds, workers, video_seconds)
    assert run.loads[-1] in [(), (1,)]  # the model for one stream, with all its threads
    assert result["text"] == "whole" and result["language"] == "en"


def test_large_models_work_as_before(run):
    assert run(Model(), 2000, name="large-v3-turbo")["text"] == "whole"


def test_a_sentence_made_up_where_a_part_stops_is_dropped(run, monkeypatch):
    """Large models do this: the sentence is timed in the sound's last moment."""
    model, hear = Model(), Model.transcribe

    def transcribe(self, audio, **options):
        segments, info = hear(self, audio, **options)

        def with_extra():
            yield from segments
            if len(audio) < 560 * RATE:  # not the end of the recording itself
                end = len(audio) / RATE
                word = types.SimpleNamespace(word=" 999999", start=end - 0.3, end=end, probability=0.1)
                yield types.SimpleNamespace(start=end - 0.3, end=end, text=" 999999", words=[word])
        return with_extra(), info

    monkeypatch.setattr(Model, "transcribe", transcribe)
    result = run(model, 2000)
    assert result["text"].split()[:1500] == [str(n) for n in range(1500)]


@pytest.mark.parametrize("second", [10, 1000])  # in the first and in a later part
def test_a_failing_part_fails_the_job_and_stops_the_others(run, second):
    model = Model(fail_at=second, delay=0.02)
    before = set(threading.enumerate())
    with pytest.raises(RuntimeError, match="out of memory"):
        run(model, 2000)
    assert set(threading.enumerate()) <= before  # earlier tests' threads may end meanwhile
    assert model.heard < 90  # of about 330


def test_a_cancelled_job_stops_all_parts(run):
    model = Model(delay=0.02)
    before = set(threading.enumerate())

    def hang_up(segment):
        raise ConnectionError("cancelled")

    with pytest.raises(ConnectionError):
        run(model, 2000, on_segment=hang_up)
    assert set(threading.enumerate()) <= before  # earlier tests' threads may end meanwhile
    assert model.heard < 20
