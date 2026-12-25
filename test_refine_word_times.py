"""Self-checks for exact word times worked out only where a clip is.

Run: .venv/bin/python -m pytest test_refine_word_times.py

The two audio passes are stubbed (they have their own tests), so this checks
which words move, how clip edges follow them, and what is left alone.
"""
import subprocess

import pytest

import main
import transcription as tr


@pytest.fixture
def video(tmp_path):
    path = tmp_path / "v.wav"
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i",
                    "anullsrc=r=16000:cl=mono", "-t", "100", str(path)], check=True)
    return str(path)


@pytest.fixture(autouse=True)
def fake_passes(monkeypatch):
    """The audio "says" every word starts and ends 0.1 s later."""
    def align(_wav, result):
        for w in result["segments"][0]["words"]:
            w["start"] += 0.1
            w["end"] += 0.1
    monkeypatch.setattr(tr, "_align_word_times", align)
    monkeypatch.setattr(tr, "_recover_silence_gaps", lambda *_: None)


def _transcript(**extra):
    words = [{"word": f"w{i}", "start": float(i), "end": i + 0.5} for i in range(100)]
    return {"language": "en", "segments": [{"words": words}], "word_times": "rough", **extra}


def _starts(t):
    return [w["start"] for w in t["segments"][0]["words"]]


def test_only_words_near_the_range_move(video):
    t = _transcript()
    tr.refine_word_times(video, t, [(40, 50)])
    moved = [i for i, s in enumerate(_starts(t)) if s != i]
    assert moved == list(range(36, 54))
    assert t["segments"][0]["words"][40] == {"word": "w40", "start": 40.1, "end": 40.6}


def test_exact_transcripts_are_left_alone(video):
    t = _transcript()
    del t["word_times"]
    tr.refine_word_times(video, t, [(40, 50)])
    assert _starts(t) == [float(i) for i in range(100)]


def test_unreadable_audio_keeps_the_transcribers_times(tmp_path):
    t = _transcript()
    tr.refine_word_times(str(tmp_path / "missing.mp4"), t, [(40, 50)])
    assert _starts(t) == [float(i) for i in range(100)]


def test_clip_edges_follow_their_words(video):
    t = _transcript()
    clips = [
        {"start": 40.0, "end": 50.5},    # exactly on its words
        {"start": 19.8, "end": 30.7},    # with a margin
        {"start": 70.2, "end": 80.2},    # already inside a word: unchanged
        {"start": None, "end": 5},       # unusable: untouched
    ]
    main.refine_chosen_clips(video, t, clips, 100.0)
    assert [(c["start"], c["end"]) for c in clips] == [(40.1, 50.6), (19.9, 30.8), (70.2, 80.2), (None, 5)]


def test_clip_end_stays_inside_the_video(video):
    t = _transcript()
    clips = [{"start": 90.0, "end": 100.0}]
    main.refine_chosen_clips(video, t, clips, 100.0)
    assert clips[0]["end"] == 100.0


def test_copy_carries_only_the_new_ranges(video):
    refined, saved = _transcript(), _transcript()
    tr.refine_word_times(video, refined, [(10, 12), (60, 62)])
    tr.copy_word_times(refined, saved, [(60, 62)])
    moved = [i for i, s in enumerate(_starts(saved)) if s != i]
    assert moved == list(range(56, 66))


def test_transcribe_marks_only_when_asked(monkeypatch):
    monkeypatch.setenv("OPENSHORTS_WORD_ALIGN", "1")
    t = _transcript()
    del t["word_times"]
    tr._align_or_mark("x", t, True)
    assert "word_times" not in t and _starts(t)[0] == 0.1
    tr._align_or_mark("x", t, False)
    assert t["word_times"] == "rough"
    german = {**_transcript(), "language": "de"}
    del german["word_times"]
    tr._align_or_mark("x", german, False)
    assert "word_times" not in german
