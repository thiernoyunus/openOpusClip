"""Podcast trailer: tight cuts, honest words, story rules, and pieces that stay in sync.

Run: .venv/bin/python -m pytest test_trailer_story.py
"""
import json
import os
import subprocess
from types import SimpleNamespace
from unittest.mock import patch

import cv2
import numpy as np
import pytest

import main
import trailer_story as ts
from ffmpeg_utils import concat_command, write_concat_list

# A small interview with no speaker labels. "/" is a one-second pause.
LINES = [
    "Welcome back to the show.",                                      # 0
    "Today I have Sara who sold her bakery chain for 9 million.",     # 1
    "This episode is brought to you by Shoply.",                      # 2
    "Most bakeries um are / dead within a year.",                     # 3
    "Is that really true?",                                           # 4
    "I have watched forty of them close.",                            # 5
    "So why do people still open them?",                              # 6
    "They fall in love with with the bread, not the numbers.",        # 7
    "You should not open one if you hate mornings.",                  # 8
    "What is the one number that saves a bakery?",                    # 9
    "Well, the first thing everybody gets wrong is rent.",            # 10
    "It is eight percent.",                                           # 11
    "That is a great question.",                                      # 12
]


def transcript(lines=LINES):
    words, clock = [], 0.0
    for line in lines:
        for token in line.split():
            if token == '/':
                clock += 1.0
                continue
            words.append({'word': token, 'start': round(clock, 3), 'end': round(clock + 0.3, 3)})
            clock += 0.35
        clock += 0.5
    return words, clock


NOTES = {
    'people': [{'id': 'host', 'name': None, 'role': 'host', 'labels': []},
               {'id': 'guest', 'name': 'Sara', 'role': 'guest', 'why_listen': 'sold her bakeries', 'labels': []}],
    'kind': 'guest', 'guest': 'guest', 'topic': 'opening a bakery', 'central_question': 'Should you open one?',
    'skip': [[0, 0], [2, 2]], 'fixes': [],
    'candidates': [{'from': i, 'to': i, 'who': 'guest', 'job': 'hook', 'why': 'x'} for i in (1, 3, 5, 7, 8, 9)],
}


def moment(i, who, job='proof', words=None, **more):
    return {'from': i, 'to': i, 'who': who, 'job': job, 'words': words or LINES[i], **more}


GOOD = [moment(3, 'guest', 'hook', accent_word='dead', emotion='danger'), moment(4, 'host', 'challenge'),
        moment(5, 'guest'), moment(1, 'host', 'who'), moment(8, 'guest', 'value'),
        moment(6, 'host', 'question'), moment(7, 'guest'), moment(9, 'host', 'question'),
        moment(10, 'guest', 'cliffhanger')]


def cut(moments, lines=LINES):
    words, duration = transcript(lines)
    words = ts.mark_fillers(words, 'en')
    sentences = ts.build_sentences(words)
    return ts.parse_cut({'moments': moments}, sentences, words, duration), sentences, words


def problems(moments, target=25):
    got, sentences, words = cut(moments)
    return ' '.join(ts.find_problems(got, ts.parse_notes(NOTES, sentences), sentences, words, target))


def test_pauses_fillers_and_stutters_are_cut():
    (hook, _, bread), _, words = cut([GOOD[0], GOOD[1], GOOD[6]])
    assert hook['text'] == "Most bakeries are dead within a year."
    assert len(hook['pieces']) == 3  # split at "um" and again at the pause
    assert "love with the bread" in bread['text']
    said = sum(w['end'] - w['start'] for w in words[hook['keep'][0]:hook['keep'][-1] + 1])
    assert ts.seconds(hook['pieces']) < said + 1.0  # the second of silence is gone
    # No piece reaches into a word that was left out.
    um = next(w for w in words if w['word'] == 'um')
    assert all(e <= um['start'] or s >= um['end'] for s, e, _ in hook['pieces'])


def test_filler_words_of_other_languages_stay():
    words = [{'word': w, 'start': i, 'end': i + 0.5} for i, w in enumerate(['Um', 'homem', 'uhh', 'bom.'])]
    assert [w['word'] for w in ts.mark_fillers(words, 'pt') if not w.get('filler')] == ['Um', 'homem', 'bom.']


def test_split_numbers_are_joined():
    words = [{'word': w, 'start': i, 'end': i + 1} for i, w in enumerate(['raise', ' $250', ',000', 'per', '2.', '5'])]
    got = ts.join_numbers(words)
    assert [w['word'].strip() for w in got] == ['raise', '$250,000', 'per', '2.', '5']
    assert got[1]['end'] == 3


def test_a_dropped_not_is_put_back_and_invented_words_are_ignored():
    (first, second, third), _, _ = cut([
        moment(8, 'guest', words="You should open one if you hate mornings."),
        moment(5, 'guest', words="Completely different words nobody said here."),
        moment(1, 'host', words="Sara who sold her bakery chain for nine million.")])
    assert first['text'] == LINES[8]
    assert second['text'] == LINES[5]
    assert third['text'] == "Sara who sold her bakery chain for 9 million."


def test_half_sentences_are_finished_and_labels_become_people():
    words, duration = transcript()
    sentences = ts.build_sentences(words)
    got = ts.parse_cut([moment(5, 'S2', words="I have watched forty"), GOOD[1], moment(10, 'Sara', words="Well, the first thing")],
                       sentences, words, duration, {'s2': 'guest', 'sara': 'guest'})
    assert [m['who'] for m in got] == ['guest', 'host', 'guest']
    assert got[0]['text'] == LINES[5]
    assert got[2]['text'] == "Well, the first thing"  # the last line may stop early


def test_sentences_split_at_every_mark_and_ignore_a_label_slip():
    for mark in ('؟', '۔', '。', '？', '！'):
        words = [{'word': f'one{mark}', 'start': 0, 'end': 0.5}, {'word': 'two', 'start': 0.6, 'end': 1}]
        assert len(ts.build_sentences(words)) == 2, mark
    words = [{'word': w, 'start': i * 0.3, 'end': i * 0.3 + 0.25, 'speaker': s} for i, (w, s) in enumerate(
        [('I', '2'), ('sold', '1'), ('it', '2'), ('all.', '2'), ('Why?', '1')])]
    got = ts.build_sentences(ts.steady_speakers(words))
    assert [(s['sp'], s['text']) for s in got] == [('2', 'I sold it all.'), ('1', 'Why?')]
    # Speech without punctuation still splits, at its widest pause.
    words = [{'word': 'w', 'start': i * 0.3 + (i > 20), 'end': i * 0.3 + 0.25 + (i > 20)} for i in range(60)]
    assert ts.build_sentences(words)[0]['b'] == 21


def test_good_cut_passes_and_each_broken_rule_is_named():
    assert problems(GOOD) == ''
    assert 'first voice is host' in problems([GOOD[3], *GOOD[:3], *GOOD[4:]])
    assert 'first line is a question' in problems([GOOD[7], *GOOD[:7], GOOD[8]])
    assert 'ad or housekeeping' in problems([*GOOD[:3], moment(2, 'host'), *GOOD[3:]])
    assert 'no open question before it' in problems(GOOD[:5])
    assert 'does not answer the question' in problems([*GOOD[:3], *GOOD[4:6], GOOD[7], moment(5, 'guest')])
    assert 'say the same thing' in problems([*GOOD[:3], *GOOD[:1], *GOOD[3:]])
    assert 'politeness' in problems([*GOOD[:-1], moment(12, 'guest')])
    assert 'limit is' in problems(GOOD, target=10)


def test_notes_need_enough_lines_and_drop_ads():
    words, _ = transcript()
    sentences = ts.build_sentences(words)
    with pytest.raises(ValueError):
        ts.parse_notes({**NOTES, 'candidates': []}, sentences)
    ad = {'from': 2, 'to': 3, 'who': 'host', 'job': 'hook', 'why': ''}
    notes = ts.parse_notes({**NOTES, 'candidates': NOTES['candidates'] + [ad]}, sentences)
    assert all(c['from'] != 2 for c in notes['candidates'])


def _fake_ai(*replies):
    prompts, queue = [], iter(replies)

    def generate_content(model, contents, config=None):
        prompts.append(contents)
        reply = next(queue)
        return SimpleNamespace(text=reply if isinstance(reply, str) else json.dumps(reply),
                               usage_metadata=SimpleNamespace(prompt_token_count=10, candidates_token_count=5,
                                                              thoughts_token_count=0))
    ai = SimpleNamespace(provider='gemini', model=main.DEFAULT_GEMINI_MODEL, label='Gemini')
    client = SimpleNamespace(models=SimpleNamespace(generate_content=generate_content))
    return prompts, patch.object(main, '_open_ai', return_value=(ai, client))


def test_whole_job_retries_bad_replies_and_keeps_the_better_cut():
    words, duration = transcript()
    bad = {'moments': GOOD[1:]}  # opens on the host's question
    prompts, ai = _fake_ai('{"people": [', NOTES, bad, {'moments': GOOD})
    with ai, patch.dict(main.TRAILER_PACE_PRESETS, standard=(3, 12, 25)):
        [(_, out)] = main.get_trailers({'segments': [{'words': words}], 'language': 'en'}, duration, title='Bakeries fail')
    assert out['problems'] == [] and out['script'].startswith('1. [hook, guest')
    assert main._trailer_cost(out['costs'])['input_tokens'] == 30  # notes, first cut, fixed cut: then nothing is left to fix
    assert 'Bakeries fail' in prompts[0] and 'There are no speaker labels' in prompts[0]
    assert 'first line is a question' in prompts[3]
    # Captions: the hook's word is coloured and boxed once.
    marked = [w for p in out['pieces'] for w in p['words'] if w.get('box')]
    assert marked[0]['word'] == 'dead' and marked[0]['accentColor'] == ts.EMOTION_HEX['danger']


def test_several_trailers_come_from_one_reading_and_one_failure_spares_the_rest():
    words, duration = transcript()
    angles = [{'tension': f'tension {k}', 'question': f'question {k}?', 'name': f'Name {k}', 'opening': [k + 3, k + 3]}
              for k in range(3)]
    prompts = []

    def ask(prompt, parse, goal):
        prompts.append(prompt)
        if goal == 'read the episode':
            return parse({**NOTES, 'angles': angles})
        if 'tension 1' in prompt:
            raise RuntimeError('out of requests')
        return parse({'moments': GOOD})
    got = dict(ts.make_trailers(ask, words, duration, 25, 3, 12, count=3, made=['the old one']))
    assert sorted(got) == [0, 1, 2] and isinstance(got[1], RuntimeError)
    assert [got[k]['name'] for k in (0, 2)] == ['Name 0', 'Name 2'] and got[0]['opening']
    assert sum('the old one' in p for p in prompts) == 1  # one reading, and it knows what exists
    third = next(p for p in prompts if 'Topic: tension 2' in p)
    assert 'open on lines 3-3 and 4-4' in third


def test_pieces_stay_in_sync_over_many_cuts(tmp_path):
    """60 pieces, each marked by a white flash and a beep at its start: picture
    and sound must still line up at the end."""
    folder = tmp_path / "O'Brien é"
    folder.mkdir()
    source, fps = str(folder / 'in.mp4'), 30000 / 1001
    subprocess.run(['ffmpeg', '-v', 'error', '-y',
                    '-f', 'lavfi', '-i', "color=black:s=161x91:r=30000/1001:d=62,"
                    "drawbox=c=white:t=fill:enable='lt(mod(t,1),0.1)'",
                    '-f', 'lavfi', '-i', "aevalsrc='sin(2*PI*880*t)*lt(mod(t,1),0.1)':d=62:s=44100",
                    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv444p', '-c:a', 'aac', source], check=True)
    pieces = main.snap_pieces([{'start': k, 'end': k + 0.43, 'words': [{'word': 'x', 'start': k, 'end': k + .3}]}
                               for k in range(60)], fps)
    paths = [str(folder / f's{k}.mov') for k in range(60)]
    for p, path in zip(pieces, paths):
        black = 20 if p is pieces[-1] else 0  # the hard cut to black at the end
        subprocess.run(main._cut_trailer_piece(source, p, fps, path, black), check=True, capture_output=True)
    listing, joined = str(folder / 'l.txt'), str(folder / 'out.mp4')
    write_concat_list(listing, paths)
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', listing,
                    '-c:v', 'copy', '-c:a', 'aac', joined], check=True)
    cap, bright = cv2.VideoCapture(joined), []
    while True:
        ok, frame = cap.read()
        if not ok:
            break
        bright.append(frame.mean() > 128)
    assert len(bright) == sum(p['frames'] for p in pieces) + 20 and not any(bright[-20:])
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', joined, '-f', 's16le', '-ac', '1', '-ar', '8000', '-'],
                         check=True, capture_output=True).stdout
    loud = np.abs(np.frombuffer(raw, np.int16).astype(float)) > 3000
    last = sum(p['frames'] for p in pieces[:-1])
    flash = next(i for i in range(last - 3, len(bright)) if bright[i]) / fps
    beep = (np.argmax(loud[int((last / fps - 0.1) * 8000):]) / 8000) + last / fps - 0.1
    assert abs(flash - beep) < 0.05
    captions = main.trailer_captions(pieces, fps)
    assert abs(captions[-1]['startMs'] / 1000 - last / fps) < 0.04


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
    assert int(cv2.VideoCapture(joined).get(cv2.CAP_PROP_FRAME_COUNT)) == 20
    assert os.path.getsize(joined) > 0


def test_ending_is_never_cut_inside_glued_words():
    said = [{'word': w, 'start': a, 'end': b} for w, a, b in (
        ('And', 0, .1), ('I', .1, .15), ('said,', .15, .3), ('Well,', .3, .7), ('make', .7, .9), ('dua.', .9, 1.4))]
    assert ts._land_ending([0, 1, 2], said) == [0, 1, 2, 3]
    apart = [dict(w) for w in said]
    for w in apart[3:]:
        w['start'] += .5; w['end'] += .5
    assert ts._land_ending([0, 1, 2], apart) == [0, 1, 2]
    assert abs(ts.pieces_of([0, 1, 2], apart, 9, ending=True)[-1][1] - .65) < 1e-6


def test_a_dropped_not_at_the_start_comes_back():
    words = [{'word': w, 'start': i * .3, 'end': i * .3 + .25}
             for i, w in enumerate('Well yes. Not all investments are safe.'.split())]
    sentences = ts.build_sentences(words)
    kept = ts.pick_words(0, len(sentences) - 1, 'all investments are safe.', sentences, words)
    assert ' '.join(words[k]['word'] for k in kept) == 'Not all investments are safe.'


def test_ending_on_a_tag_question_is_a_problem_not_a_crash():
    words, _ = transcript()
    sentences = ts.build_sentences(words)
    last = {'from': 1, 'to': 1, 'pieces': [(0, 3, [0])], 'keep': [0], 'job': 'hook'}
    moments = [{**last, 'who': w, 'text': t} for w, t in (
        ('guest', 'Bakeries fail.'), ('host', 'I see.'), ('guest', 'That makes sense, right?'))]
    problems = ts.find_problems(moments, ts.parse_notes(NOTES, sentences), sentences, words, 9)
    assert any('no open question' in p for p in problems)


def test_a_long_last_reply_stops_at_its_first_comma():
    lines = ["What is your response to this?",
             "The other day somebody asked me, because I was in a room with many other people who all wanted to "
             "hear what I had to say about it and I told them everything."]
    words, duration = transcript(lines)
    keep = [k for k, w in enumerate(words) if w['start'] >= words[6]['start']]
    last = {'keep': keep, 'pieces': ts.pieces_of(keep, words, duration, ending=True), 'text': lines[1]}
    assert ts.seconds(last['pieces']) > ts.MAX_REPLY
    ts.trim_reply([{'text': lines[0]}, last], words, duration)
    assert last['text'] == "The other day somebody asked me,"
