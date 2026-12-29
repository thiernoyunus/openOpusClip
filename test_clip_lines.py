"""Clip prompt lines, and moving the model's clip times off the middle of words."""
import random

import pytest

import main
import transcription


def _words(*items):
    return [dict(zip(("word", "start", "end", "speaker"), item)) for item in items]


def _transcript(words, text="x"):
    return {"text": text, "segments": [{"words": words}]}


def _lines(words):
    return main._build_clip_lines(_transcript(words)).split("\n")


@pytest.mark.parametrize("mark", list(".?!…。？！؟۔।"))
def test_line_breaks_at_sentence_marks(mark):
    assert _lines(_words(("a" + mark, 0, 1), ("b", 1, 2))) == [f"[0.00-1.00] a{mark}", "[1.00-2.00] b"]


def test_line_breaks_after_a_closing_quote_pause_speaker_and_twelve_words():
    assert len(_lines(_words(('go."', 0, 1), ("b", 1, 2)))) == 2
    assert len(_lines(_words(("a", 0, 1), ("b", 1.5, 2)))) == 1
    assert len(_lines(_words(("a", 0, 1), ("b", 1.7, 2)))) == 2
    assert _lines(_words(("a", 0, 1, "1"), ("b", 1, 2, "2"))) == ["[0.00-1.00] S1: a", "[1.00-2.00] S2: b"]
    many = _lines(_words(*[("w", i, i + 1) for i in range(25)]))
    assert [line.count("w") for line in many] == [12, 12, 1]


def test_no_spaces_between_japanese_characters():
    assert _lines(_words(("今日", 0, 1), ("は。", 1, 2), (" ok", 2, 3))) == ["[0.00-2.00] 今日は。", "[2.00-3.00] ok"]


def test_text_without_timings_is_not_lost():
    words = _words(("one", 0, 1), ("two.", None, None), ("three", 2, 3), ("four", None, None))
    assert _lines(words) == ["[0.00-1.00] one two.", "[2.00-3.00] three four"]
    transcript = {"text": "x", "segments": [
        {"words": _words(("a", 0, 1))}, {"text": " no words ", "start": 5, "end": 7}]}
    assert main._build_clip_lines(transcript) == "[0.00-1.00] a\n[5.00-7.00] no words"


@pytest.mark.parametrize("segments", [
    [], [{"text": "hello there", "start": 0, "end": 2}], [{"words": _words(("hello", None, None))}]])
def test_no_word_timings_falls_back_to_the_text(segments):
    prompt = main.build_viral_prompt({"text": "hello there", "segments": segments}, 60)
    assert 'TRANSCRIPT_TEXT (raw):\n"hello there"' in prompt


def test_focus_and_more_clips_reach_the_prompt():
    focus = "money {tips}\n\n" + main.build_more_clips_prompt([[10, 40]])
    prompt = main.build_viral_prompt(_transcript(_words(("{a}", 0, 1))), 60, moment_prompt=focus)
    assert focus in prompt and "[0.00-1.00] {a}" in prompt


W = [(1.0, 2.0), (2.1, 3.0), (5.0, 6.0), (8.0, 9.0), (9.0, 10.0)]


def _snap(start, end, max_len=60, duration=20, words=W):
    clips = [{"start": start, "end": end, "title": "t"}]
    main.snap_clips_to_words(clips, _transcript([{"word": "w", "start": s, "end": e} for s, e in words]),
                             duration, max_len)
    assert len(clips) == 1 and clips[0]["title"] == "t"
    return clips[0]["start"], clips[0]["end"]


def test_snaps_outward_and_pads_only_into_silence():
    assert _snap(5.5, 8.5) == (4.7, 9.0)       # no room after: the next word touches
    assert _snap(2.5, 5.5) == (2.0, 6.3)       # only 0.1 s of silence before
    assert _snap(4.0, 7.0) == (4.0, 7.0)       # already in silence
    assert _snap(5.0, 6.0) == (4.7, 6.3)       # exact word edges get padding


def test_rounded_edge_does_not_pull_in_the_neighbour_word():
    assert _snap(8.99, 9.99) == (9.0, 10.3)
    assert _snap(5.5, 8.01) == (4.7, 8.0)


def test_clamps_to_the_video():
    assert _snap(-3, 99, duration=10.1) == (0.0, 10.1)
    assert _snap(0.1, 9.5, words=[(0.1, 1), (9, 12)], duration=10) == (0.0, 10.0)


def test_max_length_trims_padding_first_then_a_half_word():
    assert _snap(5.0, 9.0, max_len=4) == (5.0, 9.0)
    assert _snap(5.0, 9.0, max_len=4.1) == (4.9, 9.0)
    start, end = _snap(5.5, 9.5, max_len=4)
    assert (start, end) == (5.0, 9.0)


def test_random_clips_never_cut_a_word_or_exceed_the_limit():
    rng = random.Random(1)
    words, t = [], 0.0
    while t < 300:
        t += rng.choice([0, 0, 0.05, 0.2, 1.0])
        words.append((round(t, 3), round(t + rng.uniform(0.1, 0.8), 3)))
        t = words[-1][1]
    for _ in range(500):
        s = rng.uniform(0, 230)
        length = rng.choice([15, 40, 60, 65])
        start, end = _snap(s, s + length, duration=t, words=words)
        assert end - start <= max(60, length) + 0.002
        assert not any(a + 0.001 < x < b - 0.001 for x in (start, end) for a, b in words)


def test_unusable_or_wordless_clips_are_left_alone():
    clips = [{"start": "x", "end": 3}, {"start": 90, "end": 95}, {"title": "t"}]
    before = [dict(c) for c in clips]
    main.snap_clips_to_words(clips, _transcript(_words(("a", 0, 1))), 60, 60)
    assert clips == before
    assert _snap(3, 7, words=[]) == (3, 7)


def test_clip_edges_land_in_silence_with_exact_times_found_after_the_choice(monkeypatch):
    """The order main.py uses: the AI reads rough times, the clip follows its
    words to their exact times, and only then gets its margin."""
    words = _words(("a.", 0, 5), ("b", 5, 6), ("c.", 6, 20), ("d", 20, 21))
    transcript = {**_transcript(words), "rough_times": True}

    def refine(_video, transcript, _ranges):
        for w, (s, e) in zip(words, [(0.1, 4.2), (5.1, 6), (6, 19.5), (20.1, 21)]):
            w["start"], w["end"] = s, e
    monkeypatch.setattr(transcription, "refine_word_times", refine)
    clips = [{"start": 5.0, "end": 20.0}]
    main.refine_chosen_clips("", transcript, clips)
    main.snap_clips_to_words(clips, transcript, 21, 60)
    assert clips == [{"start": 4.8, "end": 19.8}]
