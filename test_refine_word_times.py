"""Self-checks for exact word times worked out only where a clip is.

Run: .venv/bin/python -m pytest test_refine_word_times.py

The timing model is replaced by one that answers from the audio it is given,
so this checks that a part gets the same times a full pass gives it, how clip
edges follow their words, and what is left alone.
"""
import copy
import json
import subprocess

import numpy as np
import pytest

import main
import transcription as tr
import word_align


@pytest.fixture
def video(tmp_path):
    """100 s with a loud half second in every second."""
    path = tmp_path / "v.wav"
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i",
                    "aevalsrc='0.3*sin(2*PI*300*t)*between(mod(t,1),0.3,0.8)':s=16000:d=100",
                    "-c:a", "pcm_s16le", str(path)], check=True)
    return str(path)


@pytest.fixture(autouse=True)
def fake_model(monkeypatch):
    """Hears a word's first letter where the sound starts."""
    monkeypatch.setenv("OPENSHORTS_WORD_ALIGN", "1")
    monkeypatch.setattr(tr, "_rough_audio", None)

    def emissions(audio):
        n = len(audio) // word_align.FRAME_SAMPLES
        loud = np.abs(np.asarray(audio)[:n * 320].reshape(n, 320)).max(axis=1) > 0.05
        first = loud & ~np.concatenate(([False], loud[:-1]))
        logp = np.full((n, 32), -12.0)
        logp[~first, word_align.BLANK] = -0.01
        logp[first, word_align.TOKEN["A"]] = -0.01
        return logp

    monkeypatch.setattr(word_align, "emissions", emissions)
    # The voice detector doesn't hear a beep as a voice: say where it is quiet.
    gaps = [(i + 0.8, i + 1.3) for i in range(99)]
    monkeypatch.setattr(tr, "detect_speech_gaps", lambda *a, **k: (gaps, [], []))


def _raw():
    """Words the transcriber stretched 0.1 s into the quiet on both sides."""
    words = [{"word": "a", "start": i + 0.2, "end": i + 0.9} for i in range(100)]
    return {"language": "en", "text": "", "segments": [{"words": words}]}


def _times(t):
    return [(w["start"], w["end"]) for w in t["segments"][0]["words"]]


def _pair(video):
    full, rough = _raw(), _raw()
    tr._finish_word_times(video, full, True)
    tr._finish_word_times(video, rough, False)
    return full, json.loads(json.dumps(rough))


@pytest.mark.parametrize("in_memory", [True, False])
def test_a_part_gets_the_times_of_a_full_pass(video, in_memory):
    full, part = _pair(video)
    before = _times(part)
    if not in_memory:  # a retry, "more clips" or Extend reads the file again
        tr._rough_audio = None
    tr.refine_word_times(video, part, [(40, 50)])
    np.testing.assert_allclose(_times(part)[36:54], _times(full)[36:54])
    assert _times(part)[40] != before[40]
    assert _times(part)[:20] == before[:20] and _times(part)[70:] == before[70:]
    assert tr._rough_audio is None


def test_exact_transcripts_are_left_alone(video):
    full, _ = _pair(video)
    before = _times(full)
    tr.refine_word_times(video, full, [(40, 50)])
    assert "rough_times" not in full and _times(full) == before


def test_unreadable_audio_keeps_the_transcribers_times(video, tmp_path):
    _, part = _pair(video)
    before = _times(part)
    tr.refine_word_times(str(tmp_path / "missing.mp4"), part, [(40, 50)])
    assert _times(part) == before


def test_clip_edges_stay_on_their_words_and_in_their_pauses(video, monkeypatch):
    words = [{"word": "a", "start": 1.0, "end": 2.0}, {"word": "b", "start": 2.0, "end": 3.0},
             {"word": "c", "start": 4.0, "end": 5.0}]
    t = {"segments": [{"words": words}], "rough_times": True}

    def refine(_video, transcript, _ranges):
        for w, (s, e) in zip(transcript["segments"][0]["words"], [(1.1, 1.8), (2.2, 2.9), (4.3, 5.0)]):
            w["start"], w["end"] = s, e
    monkeypatch.setattr(tr, "refine_word_times", refine)
    clips = [{"start": 2.0, "end": 5.0}, {"start": 1.0, "end": 2.0},
             {"start": 3.504, "end": 9.0}, {"start": None, "end": 5}]
    main.refine_chosen_clips(video, t, clips)
    assert [(c["start"], c["end"]) for c in clips] == [(2.2, 5.0), (1.1, 1.8), (3.804, 9.0), (None, 5)]


def test_whole_sentences_are_cut_where_exact_times_would_have_cut_them(monkeypatch):
    rng = np.random.default_rng(1)
    rough = [{"word": "a." if i % 7 == 6 else "a", "start": round(i * 0.3, 2), "end": round(i * 0.3 + 0.3, 2)}
             for i in range(700)]
    exact = [{**w, "start": round(w["start"] + rng.uniform(0, 0.14), 3),
              "end": round(w["end"] - rng.uniform(0, 0.14), 3)} for w in rough]

    def refine(_video, transcript, _ranges):
        for w, x in zip(transcript["segments"][0]["words"], exact):
            w.update(x)
    monkeypatch.setattr(tr, "refine_word_times", refine)
    for lead in (0, 0.2, 0.25, 0.3, 0.37, 0.4):
        def chosen(words):
            return [(round(round(words[i]["start"], 2) - lead, 3), round(round(words[i + 69]["end"], 2) + lead, 3))
                    for i in range(7, 630, 7)]
        t = {"segments": [{"words": copy.deepcopy(rough)}], "rough_times": True}
        assert tr.refine_ranges("", t, chosen(rough)) == chosen(exact)


def test_copy_carries_only_the_new_ranges(video):
    _, refined = _pair(video)
    saved = copy.deepcopy(refined)
    before = _times(saved)
    tr.refine_word_times(video, refined, [(10, 12), (80, 82)])
    tr.copy_word_times(refined, saved, [(80, 82)])
    assert _times(saved)[78:84] == _times(refined)[78:84] != before[78:84]
    assert _times(saved)[:30] == before[:30]


def test_other_languages_get_the_usual_pass(video):
    german = {**_raw(), "language": "de"}
    tr._finish_word_times(video, german, False)
    assert "rough_times" not in german


def test_more_clips_bring_their_exact_times_along(tmp_path):
    """app.py joins the new clips and the word times around them to the project."""
    import app

    project, scratch = tmp_path / "job", tmp_path / "job" / "more_12345678"
    scratch.mkdir(parents=True)
    words = [{"word": "a", "start": float(i), "end": i + 0.9} for i in range(100)]
    saved = {"segments": [{"words": words}], "rough_times": "x"}
    refined = copy.deepcopy(saved)
    refined["segments"][0]["words"][50].update(start=50.1, end=50.8)
    old, new = {"start": 1.0, "end": 9.0}, {"start": 48.0, "end": 60.0}
    meta = project / "v_metadata.json"
    meta.write_text(json.dumps({"shorts": [old], "transcript": saved}))
    (scratch / "v_metadata.json").write_text(json.dumps({"shorts": [new], "transcript": refined}))
    for suffix in (".mp4", "_source.mp4"):
        (scratch / f"v_clip_1{suffix}").write_bytes(b"x")
    (scratch / "v_clip_1.framing.json").write_text("{}")
    app._merge_more_clips("job", str(project), str(meta), str(scratch))
    data = json.loads(meta.read_text())
    assert data["shorts"] == [old, new]
    assert _times(data["transcript"])[49:52] == [(49.0, 49.9), (50.1, 50.8), (51.0, 51.9)]
