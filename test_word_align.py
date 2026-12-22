"""Self-checks for exact word timing (word_align.py).

Run: .venv/bin/python test_word_align.py

The model is stubbed with made-up letter probabilities, so this runs without
downloading it; it checks spelling, the alignment search and the guards.
"""
import numpy as np

import word_align as wa

SR = wa.SAMPLE_RATE


def test_spelling():
    assert wa.spell("Hello,") == [wa.TOKEN[c] for c in "HELLO"]
    assert wa.spell("don’t") == [wa.TOKEN[c] for c in "DON'T"]
    assert wa.spell("42") == [wa.TOKEN[c] for c in "FORTYTWO"]
    assert wa.spell("1999") == [wa.TOKEN[c] for c in "NINETEENNINETYNINE"]
    assert wa.spell("1,500,") == [wa.TOKEN[c] for c in "ONETHOUSANDFIVEHUNDRED"]
    for unsure in ("3.14", "0.5", "$1.50", "$5", "20%", "1st"):
        assert wa.spell(unsure) == [], unsure
    assert wa.spell("مرحبا") == []


def _emissions(path, frames):
    """Log-probs where the letter named in `path` (None = blank) is sure."""
    logp = np.full((frames, 32), np.log(1e-4), dtype=np.float32)
    for t, tok in enumerate(path):
        logp[t, wa.BLANK if tok is None else tok] = np.log(0.99)
    return logp


def test_viterbi_finds_each_letter():
    h, i = wa.TOKEN["H"], wa.TOKEN["I"]
    path = [None, None, h, h, None, i, i, i, None, None]
    spans = wa.viterbi(_emissions(path, len(path)), [h, i])
    assert spans == [(2, 3), (5, 7)], spans


def test_viterbi_repeated_letter_needs_a_blank():
    o = wa.TOKEN["O"]
    path = [None, o, o, None, o, None]
    assert wa.viterbi(_emissions(path, len(path)), [o, o]) == [(1, 2), (4, 4)]


def test_too_many_letters_for_the_audio():
    assert wa.viterbi(_emissions([None, None], 2), [5, 6, 7]) is None


def test_words_move_to_where_they_are_heard():
    # "hi" said at 0.60-0.70 s, "yo" at 1.40-1.50 s; the transcriber said
    # 0.20-1.00 and 1.00-1.80 (touching, stretched over the pause).
    h, i, y, o = (wa.TOKEN[c] for c in "HIYO")
    frames = 100
    path = [None] * frames
    path[30:33], path[33:35] = [h] * 3, [i] * 2
    path[36] = wa.SEPARATOR
    path[70:72], path[72:75] = [y] * 2, [o] * 3
    logp = _emissions(path, frames)
    orig = wa.emissions
    wa.emissions = lambda audio: logp
    try:
        audio = np.zeros(2 * SR, np.float32)
        segs = [{"words": [{"word": " hi", "start": 0.2, "end": 1.0}, {"word": " yo", "start": 1.0, "end": 1.8}]}]
        # Window = whole clip from 0.0 (first word start 0.2 minus pad, clamped).
        moved = wa.align_segments(segs, audio)
    finally:
        wa.emissions = orig
    w = segs[0]["words"]
    assert moved == 2
    assert (w[0]["start"], w[0]["end"]) == (0.6, 0.7), w
    assert (w[1]["start"], w[1]["end"]) == (1.4, 1.5), w


def test_unsure_words_keep_their_times():
    frames = 100
    logp = np.full((frames, 32), np.log(1 / 32), dtype=np.float32)  # hears nothing in particular
    orig = wa.emissions
    wa.emissions = lambda audio: logp
    try:
        segs = [{"words": [{"word": " hi", "start": 0.5, "end": 0.9}]}]
        assert wa.align_segments(segs, np.zeros(2 * SR, np.float32)) == 0
    finally:
        wa.emissions = orig
    assert segs[0]["words"][0]["start"] == 0.5


def test_edges_follow_the_sound_past_the_letters():
    # Letters heard at 0.60-0.70 s, but the word sounds from 0.56 to 0.80 s.
    h, i = wa.TOKEN["H"], wa.TOKEN["I"]
    path = [None] * 100
    path[30:33], path[33:35] = [h] * 3, [i] * 2
    logp = _emissions(path, 100)
    t = np.arange(2 * SR) / SR
    audio = (0.0005 * np.sin(2 * np.pi * 200 * t)).astype(np.float32)
    loud = (t >= 0.56) & (t < 0.80)
    audio[loud] = 0.3 * np.sin(2 * np.pi * 200 * t[loud])
    audio[(t >= 1.2) & (t < 1.9)] = 0.3  # more speech later, so the level has a "usual"
    orig = wa.emissions
    wa.emissions = lambda a: logp
    try:
        segs = [{"words": [{"word": " hi", "start": 0.3, "end": 1.0}]}]
        wa.align_segments(segs, audio)
    finally:
        wa.emissions = orig
    w = segs[0]["words"][0]
    assert (w["start"], w["end"]) == (0.56, 0.8), w


def test_windows_cut_in_the_longest_pause():
    words = [{"start": float(k), "end": k + 0.8} for k in range(40)]
    words[14]["end"] = 14.2  # longest gap after word 14
    runs = wa._windows(words)
    assert runs[0][-1] == 14 and runs[1][0] == 15, runs
    assert sum(len(r) for r in runs) == 40


def test_english_only():
    assert wa.is_english({"language": "en", "segments": []})
    assert not wa.is_english({"language": "ar", "segments": []})
    assert not wa.is_english({"language": None, "segments": [{"words": [{"word": "مرحبا بك"}]}]})
    spanish = [{"word": x} for x in "hola buenos dias como estas amigo".split()]
    assert not wa.is_english({"language": None, "segments": [{"words": spanish}]})
    english = [{"word": x} for x in "so I think that was one of the motivating factors".split()]
    assert wa.is_english({"language": None, "segments": [{"words": english}]})


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn()
            print(f"✓ {name}")
    print("\nAll word-timing self-checks passed.")
