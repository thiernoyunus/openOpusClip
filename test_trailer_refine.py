"""Self-checks for trailer moment refinement (script-first DOAC trailers).

Run: .venv/bin/python -m pytest test_trailer_refine.py
Covers the guards that keep trailers watchable — no sub-second cuts, no words
sliced mid-utterance, padding only into silence.
"""
import json
import os
import subprocess
from types import SimpleNamespace
from unittest.mock import patch

import cv2
import pytest

import main
from ffmpeg_utils import concat_command, same_h264_settings, video_codec_args, write_concat_list
from main import (
    _refine_trailer_moments,
    _build_sentence_transcript,
    _verbatim_align_moments,
)


def words_from(spec):
    """spec: list of (word, start, end)."""
    return [{'word': w, 'start': s, 'end': e} for w, s, e in spec]


def test_snaps_to_word_edges():
    words = words_from([
        ("Hello", 1.00, 1.40), ("there", 1.45, 1.90),
        ("this", 3.00, 3.30), ("is", 3.35, 3.55), ("real.", 3.60, 4.20),
    ])
    # AI picked slightly off boundaries (1.12 -> 4.05)
    m = [{'start': 1.12, 'end': 4.05, 'accent_word': 'real', 'emotion': 'power'}]
    out = _refine_trailer_moments(m, words, duration=10.0)
    assert len(out) == 1
    # start padded back toward silence but never before 0, end near last word end
    assert out[0]['start'] <= 1.00 and out[0]['start'] >= 0.0
    assert 4.20 <= out[0]['end'] <= 4.36  # word end 4.20 + pad, capped by duration


def test_drops_unusable_subsecond_fragments():
    words = words_from([("uh", 2.00, 2.30)])  # only a 0.3s fragment exists
    m = [
        {'start': 2.00, 'end': 2.30, 'accent_word': 'uh', 'emotion': 'neutral'},
        {'start': 2.00, 'end': 2.30, 'accent_word': 'uh', 'emotion': 'neutral'},
    ]
    out = _refine_trailer_moments(m, words, duration=5.0)
    # 0.3s is below MIN_FINAL too -> nothing usable survives
    assert len(out) == 0


def test_final_gets_lower_floor_than_nonfinal():
    # A ~1.4s clause: valid as the FINAL open-loop (floor 1.2), but as a
    # non-final it's below MIN_DUR (2.0) and (isolated) can't extend -> dropped.
    words = words_from([
        ("The", 0.0, 0.2), ("answer", 0.25, 0.9), ("is", 0.95, 1.2),
        ("really", 1.25, 1.8), ("simple.", 1.85, 2.6),
        ("But", 5.0, 5.3), ("honestly", 5.35, 6.4),  # isolated ~1.4s cliffhanger
    ])
    m = [
        {'start': 0.0, 'end': 2.6, 'accent_word': 'simple', 'emotion': 'payoff'},
        {'start': 5.0, 'end': 6.4, 'accent_word': 'honestly', 'emotion': 'curiosity'},
    ]
    out = _refine_trailer_moments(m, words, duration=7.0)
    assert len(out) == 2  # short FINAL open-loop survives

    # Same clause NOT last (add a trailing beat) -> the 1.4s one is now dropped.
    m2 = m + [{'start': 0.0, 'end': 2.6, 'accent_word': 'simple', 'emotion': 'payoff'}]
    out2 = _refine_trailer_moments(m2, words, duration=7.0)
    assert len(out2) == 1  # the mid 1.4s beat dropped, the repeated beat merged


def test_pad_never_eats_adjacent_word():
    words = words_from([
        ("one", 1.0, 1.4), ("two", 1.42, 2.45),  # 0.05s before the cut
        ("three", 2.5, 3.0), ("four", 3.02, 3.6), ("five", 3.62, 4.6),
        ("six", 4.65, 5.0),
    ])
    m = [{'start': 2.5, 'end': 4.6, 'accent_word': 'five', 'emotion': 'neutral'}]
    out = _refine_trailer_moments(m, words, duration=10.0)
    # The pad is longer than either gap, so it stops at the neighbouring word.
    assert (out[0]['start'], out[0]['end']) == (2.45, 4.65)


def test_sentence_grouping_splits_on_punct_and_pause():
    words = words_from([
        ("This", 0.0, 0.3), ("is", 0.35, 0.5), ("one.", 0.55, 0.9),
        ("Then", 1.0, 1.3), ("two", 1.35, 1.7), ("here", 1.75, 2.1),
        # big pause before "Later" forces a split even without punctuation
        ("Later", 5.0, 5.4), ("words", 5.45, 5.9),
    ])
    tr = {'segments': [{'words': words}]}
    sents = _build_sentence_transcript(tr)
    assert sents[0]['text'] == "This is one."
    assert sents[0]['i'] == 0 and sents[0]['s'] == 0.0
    assert any(s['text'].startswith("Later") for s in sents)


def test_verbatim_snap_recovers_clipped_start():
    # Real sentence in transcript starts at "We"; the model's timestamps clipped
    # the start to "labour" but its text claims the full line -> snap start back.
    words = words_from([
        ("We", 10.0, 10.2), ("can", 10.22, 10.4), ("just", 10.42, 10.7),
        ("double", 10.72, 11.1), ("our", 11.12, 11.3),
        ("labour", 11.32, 11.7), ("force", 11.72, 12.1),
        ("and", 12.12, 12.3), ("get", 12.32, 12.5),
        ("twice", 12.52, 12.9), ("the", 12.92, 13.1), ("production.", 13.12, 13.8),
    ])
    tr = {'segments': [{'words': words}]}
    sents = _build_sentence_transcript(tr)
    m = [{
        'start': 11.32, 'end': 13.8,  # clipped: starts at "labour"
        'text': 'We can just double our labour force and get twice the production',
        'accent_word': 'production', 'emotion': 'payoff',
    }]
    out = _verbatim_align_moments(m, sents, words)
    assert abs(out[0]['start'] - 10.0) < 0.01  # snapped back to sentence start "We"


def test_verbatim_leaves_good_moment_untouched():
    words = words_from([
        ("This", 0.0, 0.3), ("is", 0.35, 0.5), ("exactly", 0.55, 1.0),
        ("right.", 1.05, 1.5),
    ])
    tr = {'segments': [{'words': words}]}
    sents = _build_sentence_transcript(tr)
    m = [{'start': 0.0, 'end': 1.5, 'text': 'This is exactly right.',
          'accent_word': 'right', 'emotion': 'power'}]
    out = _verbatim_align_moments(m, sents, words)
    assert out[0]['start'] == 0.0 and out[0]['end'] == 1.5  # verbatim -> unchanged


def test_sentence_grouping_skips_words_with_missing_timestamps():
    # Bad ASR output can yield words with start/end=None; must not crash and
    # must not corrupt sentence boundaries around the gap.
    words = [
        {'word': 'This', 'start': 0.0, 'end': 0.3},
        {'word': 'is', 'start': 0.35, 'end': 0.5},
        {'word': 'broken', 'start': None, 'end': None},
        {'word': 'one.', 'start': 0.55, 'end': 0.9},
    ]
    tr = {'segments': [{'words': words}]}
    sents = _build_sentence_transcript(tr)  # must not raise
    assert sents[0]['text'] == 'This is one.'


def test_short_moment_grows_to_a_sentence_end():
    words = words_from([
        ("I", 0.0, 0.2), ("lost", 0.25, 0.6), ("it.", 0.65, 1.2),
        ("Really.", 1.3, 1.7),  # a sentence end, but still under the 2s floor
        ("Then", 1.8, 2.0), ("they", 2.05, 2.3), ("called", 2.35, 2.8), ("me.", 2.85, 3.2),
        ("What", 5.0, 5.3), ("now?", 5.4, 7.2),
    ])
    out = _refine_trailer_moments(
        [{'start': 0.0, 'end': 1.2}, {'start': 5.0, 'end': 7.2}], words, duration=8.0)
    assert len(out) == 2
    assert 3.2 <= out[0]['end'] <= 3.35  # "...called me.", not "...Then they"


def test_sentences_split_at_arabic_and_cjk_marks():
    for mark in ('؟', '۔', '。', '？', '！'):
        words = words_from([(f"one{mark}", 0.0, 0.5), ("two", 0.6, 1.0)])
        sents = _build_sentence_transcript({'segments': [{'words': words}]})
        assert len(sents) == 2, mark


def test_unusable_trailer_reply_is_asked_again_and_the_cost_kept():
    words = [{'word': f"word{i}.", 'start': i * 3.0, 'end': i * 3.0 + 2.8} for i in range(6)]
    # The last end is past the 18s video: cut off there instead of failing.
    moments = [{'start': i * 3.0, 'end': i * 3.0 + 2.8 + i * 0.3, 'text': f"word{i}."} for i in range(6)]
    replies = iter(['{"moments_ordered": [', '{"moments_ordered": []}',
                    json.dumps({'script': 's', 'moments_ordered': moments})])

    class FakeModels:
        def generate_content(self, **_kwargs):
            return SimpleNamespace(text=next(replies), usage_metadata=SimpleNamespace(
                prompt_token_count=10, candidates_token_count=5, thoughts_token_count=0))

    ai = SimpleNamespace(provider='gemini', model=main.DEFAULT_GEMINI_MODEL, label='Gemini')
    with patch.object(main, '_open_ai', return_value=(ai, SimpleNamespace(models=FakeModels()))):
        out = main.get_trailer_moments({'segments': [{'words': words}]}, 18.0)
    assert len(out['moments_ordered']) == 6
    assert out['moments_ordered'][-1]['end'] <= 18.0
    assert out['cost_analysis']['input_tokens'] == 10
    assert out['cost_analysis']['attempts_used'] == 3


def test_odd_sized_segments_join_in_a_folder_with_an_apostrophe(tmp_path):
    folder = tmp_path / "O'Brien é"
    folder.mkdir()
    source = str(folder / "in.mkv")
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=321x181:d=2:r=10',
                    '-c:v', 'ffv1', '-pix_fmt', 'yuv444p', source], check=True)
    parts = [str(folder / f"seg_{k}.mp4") for k in range(2)]
    for k, part in enumerate(parts):
        subprocess.run(main._cut_command(source, k, k + 1, part), check=True, capture_output=True)
    listing, joined = str(folder / "list.txt"), str(folder / "out.mp4")
    write_concat_list(listing, parts)
    subprocess.run(concat_command(listing, joined), check=True, capture_output=True)
    cap = cv2.VideoCapture(joined)
    assert int(cap.get(cv2.CAP_PROP_FRAME_COUNT)) == 20
    assert os.path.getsize(joined) > 0


def test_clips_cut_by_an_older_version_are_not_joined_by_copying(tmp_path, monkeypatch):
    """Extend adds a new cut to a clip that an older version may have made."""
    monkeypatch.setenv('OPENSHORTS_HWACCEL', '0')
    old_way = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-pix_fmt', 'yuv420p']
    new_way = video_codec_args('intermediate')
    paths = {}
    for name, args in {'old': old_way, 'new': new_way, 'new2': new_way}.items():
        paths[name] = str(tmp_path / f"{name}.mp4")
        subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=320x180:d=1:r=10',
                        *args, paths[name]], check=True)
    assert same_h264_settings(paths['new'], paths['new2'])
    assert not same_h264_settings(paths['old'], paths['new'])
    assert not same_h264_settings(str(tmp_path / 'missing.mp4'), paths['new'])


@pytest.mark.parametrize('reencode', [False, True])
def test_joining_keeps_every_frame(tmp_path, monkeypatch, reencode):
    """Saved framing counts frames, so one extra at the start shifts it all."""
    monkeypatch.setenv('OPENSHORTS_HWACCEL', '0')
    source = str(tmp_path / 'in.mp4')
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=320x180:d=4:r=30000/1001',
                    '-f', 'lavfi', '-i', 'sine=d=4', '-pix_fmt', 'yuv420p', source], check=True)

    def frames(path):
        return int(subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-count_frames',
                                   '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', path],
                                  check=True, capture_output=True, text=True).stdout)

    parts = [str(tmp_path / f"part_{k}.mp4") for k in range(2)]
    for k, part in enumerate(parts):
        subprocess.run(main._cut_command(source, k + 0.5, k + 1.5, part), check=True, capture_output=True)
    listing, joined = str(tmp_path / 'list.txt'), str(tmp_path / 'out.mp4')
    write_concat_list(listing, parts)
    subprocess.run(concat_command(listing, joined, reencode), check=True, capture_output=True)
    assert frames(joined) == sum(map(frames, parts))
