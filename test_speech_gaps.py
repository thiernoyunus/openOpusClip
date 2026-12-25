"""Self-checks for the voice-based silence pass (transcription.detect_speech_gaps).

Run: .venv/bin/python test_speech_gaps.py

The Silero model and audio decoding are stubbed so this runs without a real
audio file; it checks how speech spans turn into silence gaps.
"""
import sys
import types

import numpy as np

import transcription

SR = 16000


def _stub_silero(speech_spans_s, total_s):
    """Install fake faster_whisper.audio / .vad modules returning fixed spans."""
    audio_mod = types.ModuleType("faster_whisper.audio")
    audio_mod.decode_audio = lambda path, sampling_rate: np.zeros(int(total_s * SR), np.float32)
    vad_mod = types.ModuleType("faster_whisper.vad")
    vad_mod.VadOptions = lambda **kw: kw
    vad_mod.get_speech_timestamps = lambda audio, opts: [
        {"start": int(s * SR), "end": int(e * SR)} for s, e in speech_spans_s
    ]
    sys.modules["faster_whisper.audio"] = audio_mod
    sys.modules["faster_whisper.vad"] = vad_mod


def test_gaps_between_around_and_after_speech():
    _stub_silero([(0.5, 2.0), (2.1, 4.0), (4.6, 9.0)], total_s=10.0)
    gaps = transcription.detect_speech_gaps("unused.mp4")
    # lead-in 0-0.5, the 0.6s pause, the tail 9-10; the 0.1s blip is below 0.15s
    assert gaps == [(0.0, 0.5), (4.0, 4.6), (9.0, 10.0)], gaps


def test_no_speech_is_one_long_gap():
    _stub_silero([], total_s=3.0)
    assert transcription.detect_speech_gaps("unused.mp4") == [(0.0, 3.0)]


def test_falls_back_to_volume_check_when_voice_detector_fails():
    calls = []
    orig_speech, orig_volume = transcription.detect_speech_gaps, transcription.detect_silences

    def broken(path):
        raise ImportError("onnxruntime missing")

    transcription.detect_speech_gaps = broken
    transcription.detect_silences = lambda path: calls.append(path) or [(1.0, 1.5)]
    try:
        result = {"segments": [{"words": [
            {"word": "a", "start": 0.0, "end": 1.2},
            {"word": "b", "start": 1.2, "end": 2.0},
        ]}]}
        transcription._recover_silence_gaps("clip.mp4", result)
    finally:
        transcription.detect_speech_gaps, transcription.detect_silences = orig_speech, orig_volume
    assert calls == ["clip.mp4"]
    words = result["segments"][0]["words"]
    assert words[0]["end"] == 1.0 and words[1]["start"] == 1.5, words


def _gap(words, silences, sure=()):
    segs = [{"words": [{"word": w, "start": s, "end": e} for w, s, e in words]}]
    transcription._apply_silence_gaps(segs, silences, sure)
    out = segs[0]["words"]
    return round(out[0]["end"], 3), round(out[1]["start"], 3)


def test_soft_word_start_is_not_eaten():
    # Soniox says "so" starts at 1.0; the voice detector only hears it from 1.3
    # (soft onset). The old pass moved "so" to 1.3 and the pause cut removed
    # its first 220ms. The transcript's own gap must be kept as the limit.
    assert _gap([("okay", 0.0, 0.5), ("so", 1.0, 1.5)], [(0.4, 1.3)]) == (0.5, 1.0)


def test_soft_word_end_is_not_eaten():
    # Speaker trails off: detector goes quiet at 0.2, transcript says 0.5.
    assert _gap([("right", 0.0, 0.5), ("and", 1.2, 1.5)], [(0.2, 1.2)]) == (0.5, 1.2)


def test_untranscribed_speech_in_a_gap_is_kept():
    # Transcript leaves 0.5-1.5 empty, but someone talks until 1.1 (a missed
    # "yeah", laughter). Only the truly silent 1.1-1.5 may become the gap.
    assert _gap([("a", 0.0, 0.5), ("b", 1.5, 2.0)], [(1.1, 1.5)]) == (1.1, 1.5)


def test_gap_with_no_silence_is_closed():
    # Detector hears sound through the whole transcript gap: nothing to cut.
    assert _gap([("a", 0.0, 0.5), ("b", 1.5, 2.0)], [(3.0, 4.0)]) == (1.5, 1.5)


def test_touching_whisper_words_still_get_their_pause():
    # Whisper made the words touch; the real pause 1.0-1.6 is recovered.
    assert _gap([("a", 0.0, 1.3), ("b", 1.3, 2.0)], [(1.0, 1.6)]) == (1.0, 1.6)


def test_filler_is_not_grown_over_speech():
    # "um" then untranscribed speech until 1.1. Growing "um" would make
    # "remove fillers" delete that speech, so "hello" covers it instead.
    assert _gap([("um", 0.0, 0.5), ("hello", 1.5, 2.0)], [(1.1, 1.5)]) == (0.5, 0.5)
    # Speech before a filler "um,": "hello" grows up to it, "um," keeps its span.
    assert _gap([("hello", 0.0, 0.5), ("um,", 1.5, 2.0)], [(0.5, 0.9)]) == (1.5, 1.5)


def test_padded_whisper_edges_are_trimmed_where_surely_silent():
    # Whisper says "now" lasts until 1.0, but it's silent from 0.4. Where even
    # the sensitive pass hears nothing, the edge comes back (to the midpoint).
    assert _gap([("now", 0.0, 1.0), ("give", 1.5, 2.0)], [(0.4, 1.5)], [(0.45, 1.5)]) == (0.5, 1.5)


def test_soft_onset_still_protected_with_sure_silences():
    # Soft "so" starts at 1.0; the sensitive pass still hears it, so its start stays.
    assert _gap([("okay", 0.0, 0.5), ("so", 1.0, 1.5)], [(0.4, 1.3)], [(0.45, 1.0)]) == (0.45, 1.0)


def test_breath_inside_a_pause_counts_as_pause():
    # Silero hears a breath at 1.0-1.3 as voice, splitting the 0.5-1.6 pause.
    # The level pass says it's far under the voice, so the pause stays whole.
    segs = [{"words": [{"word": "a", "start": 0.0, "end": 0.5}, {"word": "b", "start": 1.6, "end": 2.0}]}]
    transcription._apply_silence_gaps(segs, [(0.5, 1.0), (1.3, 1.6)], (), [(0.5, 1.6)])
    w = segs[0]["words"]
    assert (w[0]["end"], w[1]["start"]) == (0.5, 1.6), w


def test_soft_quiet_is_not_used_between_touching_words():
    # Two words said in one breath dip in level between them; that's not a pause.
    assert _gap([("a", 0.0, 1.3), ("b", 1.3, 2.0)], [], ) == (1.3, 1.3)
    segs = [{"words": [{"word": "a", "start": 0.0, "end": 1.3}, {"word": "b", "start": 1.3, "end": 2.0}]}]
    transcription._apply_silence_gaps(segs, [(5.0, 6.0)], (), [(1.0, 1.6)])
    w = segs[0]["words"]
    assert w[0]["end"] == w[1]["start"] == 1.3, w


def _tone(db, seconds):
    amp = (10 ** (db / 20)) * np.sqrt(2)
    t = np.arange(int(seconds * SR)) / SR
    return (amp * np.sin(2 * np.pi * 220 * t)).astype(np.float32)


def test_level_pass_finds_breath_and_room_tone():
    rng = np.random.default_rng(0)
    room = lambda s: (rng.standard_normal(int(s * SR)) * 10 ** (-65 / 20)).astype(np.float32)
    audio = np.concatenate([
        _tone(-20, 2.0), room(0.3), _tone(-48, 0.3), room(0.3),  # pause with a breath
        _tone(-20, 2.0), room(0.2), _tone(-20, 0.02), room(0.2),  # lip tick inside room tone
        _tone(-20, 2.0),
    ])
    soft, quiet = transcription.detect_quiet_levels(audio, SR)
    assert any(s <= 2.02 and e >= 2.88 for s, e in soft), soft  # breath bridged into one pause
    assert not any(s < 2.6 < e for s, e in quiet), quiet  # the breath itself isn't room tone
    assert any(s <= 4.92 and e >= 5.3 for s, e in soft), soft  # tick bridged
    # No speech-level audio is ever called quiet.
    assert not any(s < 1.0 < e or s < 3.5 < e for s, e in soft), soft


def test_level_pass_gives_up_on_a_noisy_room():
    rng = np.random.default_rng(1)
    noise = (rng.standard_normal(5 * SR) * 10 ** (-28 / 20)).astype(np.float32)
    audio = noise + np.concatenate([_tone(-20, 2.0), np.zeros(SR, np.float32), _tone(-20, 2.0)])
    assert transcription.detect_quiet_levels(audio, SR) == ([], [])


def test_pull_back_never_passes_the_transcribed_middle():
    # "a" 0-2 touches "b"; the pause recovered is 1.6-1.9 and it's surely
    # silent from 0.2. The edge may come back only to a's real middle (1.0).
    assert _gap([("a", 0.0, 2.0), ("b", 2.0, 3.0)], [(1.6, 1.9)], [(0.2, 1.8)]) == (1.0, 1.9)


def test_level_pauses_apply_when_silero_finds_none():
    orig = transcription.detect_speech_gaps
    transcription.detect_speech_gaps = lambda path, with_sure=False, audio=None: ([], [], [(1.2, 1.6)])
    try:
        result = {"segments": [{"words": [
            {"word": "a", "start": 0.0, "end": 1.0}, {"word": "b", "start": 1.5, "end": 2.5}]}]}
        transcription._recover_silence_gaps("clip.mp4", result)
    finally:
        transcription.detect_speech_gaps = orig
    w = result["segments"][0]["words"]
    assert (w[0]["end"], w[1]["start"]) == (1.2, 1.5), w


if __name__ == "__main__":
    for t in (test_pull_back_never_passes_the_transcribed_middle, test_level_pauses_apply_when_silero_finds_none,
              test_breath_inside_a_pause_counts_as_pause, test_soft_quiet_is_not_used_between_touching_words,
              test_level_pass_finds_breath_and_room_tone, test_level_pass_gives_up_on_a_noisy_room):
        t()
        print(f"✓ {t.__name__}")
    for t in (test_padded_whisper_edges_are_trimmed_where_surely_silent,
              test_soft_onset_still_protected_with_sure_silences, test_filler_is_not_grown_over_speech, test_soft_word_start_is_not_eaten, test_soft_word_end_is_not_eaten,
              test_untranscribed_speech_in_a_gap_is_kept, test_gap_with_no_silence_is_closed,
              test_touching_whisper_words_still_get_their_pause):
        t()
        print(f"✓ {t.__name__}")
    test_gaps_between_around_and_after_speech()
    print("✓ speech spans become lead-in, pause and tail gaps")
    test_no_speech_is_one_long_gap()
    print("✓ no speech is one long gap")
    test_falls_back_to_volume_check_when_voice_detector_fails()
    print("✓ falls back to the volume check when Silero can't load")
    print("\nAll speech-gap self-checks passed.")
