"""Editing styles: what the AI may put on screen, and when (edit_style.py)."""
import pytest

import edit_style as es


def speech(text, start=0.0, each=0.3, gap=0.05):
    words, at = [], start
    for w in text.split():
        words.append({'word': ' ' + w, 'start': round(at, 3), 'end': round(at + each, 3)})
        at += each + gap
    return words


def moments(raw, words):
    return es.parse_reply({'moments': raw}, words, 0, len(words))[1]


def test_a_number_nobody_said_becomes_a_headline():
    words = speech('We made 4,500 dollars in one week.')
    said, made_up = moments([
        {'from': 0, 'to': 3, 'kind': 'number', 'value': '$4,500', 'title': 'In a week'},
        {'from': 4, 'to': 6, 'kind': 'number', 'value': '90%', 'title': 'One week'}], words)
    assert (said['kind'], said['value']) == ('number', '$4,500')
    assert made_up['kind'] == 'headline' and 'value' not in made_up


def test_headline_lines_follow_the_speech_and_never_repeat():
    words = speech('This was fully edited by AI.')
    swapped, = moments([{'from': 0, 'to': 5, 'kind': 'headline', 'title': 'Edited by AI', 'accent': 'fully'}], words)
    assert (swapped['title'], swapped['accent'], swapped['cues']) == ('fully', 'Edited by AI', [3])
    split, = moments([{'from': 0, 'to': 5, 'kind': 'headline', 'title': 'Edited by AI', 'accent': 'AI'}], words)
    assert (split['title'], split['accent'], split['cues']) == ('Edited by', 'AI', [5])


def test_a_card_never_repeats_its_title_in_the_pill():
    words = speech('This can save you hours every week.')
    same, new = moments([{'from': 0, 'to': 4, 'kind': 'card', 'title': 'Save hours', 'accent': 'Hours'},
                         {'from': 5, 'to': 6, 'kind': 'card', 'title': 'Save hours', 'accent': 'Every week'}], words)
    assert 'accent' not in same and new['accent'] == 'Every week'


def test_overlaps_short_lists_and_double_pop_ups_are_tidied():
    words = speech('one two three four five six seven eight nine ten')
    got = moments([
        {'from': 0, 'to': 4, 'kind': 'list', 'items': ['Only one']},
        {'from': 3, 'to': 6, 'kind': 'follow', 'button': 'Subscribe'},
        {'from': 7, 'to': 9, 'kind': 'follow', 'button': 'Subscribe'},
        {'from': 99, 'to': 2, 'kind': 'card', 'title': 'Backwards'},
        {'from': 1, 'to': 2, 'kind': 'hologram', 'title': 'Unknown'}], words)
    assert [(m['kind'], m['from'], m['to']) for m in got] == [('headline', 0, 4), ('follow', 5, 9)]


def test_long_words_are_cut_and_an_empty_reply_is_refused():
    words = speech('one two three')
    m, = moments([{'from': 0, 'to': 2, 'kind': 'headline', 'title': 'A title that is much too long for any phone screen'}], words)
    assert len(m['title']) <= es.LIMITS['title'] and not m['title'].endswith(' ')
    for bad in ({}, {'moments': []}, {'moments': [{'from': 'x'}]}, 'text'):
        with pytest.raises(ValueError):
            es.parse_reply(bad, words, 0, 3)


def test_plan_cuts_retakes_pauses_and_ums_and_leaves_no_gap_between_graphics():
    words = speech('We help um people. ') + speech('We help people save time every day.', start=6.0)
    words += speech('Subscribe for more videos like this.', start=8.7)
    reply = {'drop': [[0, 3]], 'moments': [
        {'from': 0, 'to': 10, 'kind': 'headline', 'title': 'Save time', 'accent': 'every day'},
        {'from': 11, 'to': 16, 'kind': 'follow', 'button': 'Subscribe', 'cues': [11]}]}
    prompts = []

    def ask(prompt, parse, goal):
        prompts.append(prompt)
        return parse(reply)
    plan = es.plan(ask, words, 12.0, notes='Keep it calm', language='en')
    assert 'um/2' in prompts[0] and 'Keep it calm' in prompts[0]
    assert plan['keep'][0][0] > 5.9, 'the first try is cut'
    first, second = plan['moments']
    assert first['end'] == second['start'], 'one graphic follows the other'
    assert second['cues'] == [pytest.approx(8.7)]
    assert second['end'] == pytest.approx(plan['keep'][-1][1], abs=0.4)


def test_everything_dropped_is_not_a_retake():
    words = speech('one two three four five')
    dropped, _ = es.parse_reply({'drop': [[0, 4]], 'moments': [{'from': 0, 'to': 4, 'kind': 'card', 'title': 'One'}]}, words, 0, 5)
    assert dropped == set()


def test_every_second_short_headline_stands_behind_the_speaker():
    words = speech('one two three. words right behind me here. four five six seven eight')
    made = es.vary_headlines([
        {'kind': 'headline', 'title': 'Behind', 'from': 3, 'to': 7}, {'kind': 'card', 'title': 'Card', 'from': 8, 'to': 8},
        {'kind': 'headline', 'title': 'Front', 'from': 0, 'to': 1}, {'kind': 'headline', 'title': 'Far too long to read', 'from': 8, 'to': 9},
        {'kind': 'headline', 'title': 'Back', 'from': 9, 'to': 11}], words)
    assert [m['title'] for m in made if m.get('behind')] == ['Behind', 'Back']


def test_every_style_has_its_light_and_its_captions():
    import main
    assert set(es.GRADES) == set(main.STYLE_CAPTIONS) == set(es.STYLES)


def test_a_long_speech_is_planned_in_parts_that_end_with_a_sentence():
    words = speech('This is a sentence of exactly eight words. ' * 250)
    parts = es._parts(words)
    assert len(parts) > 1 and parts[0][0] == 0 and parts[-1][1] == len(words)
    assert all(a[1] == b[0] for a, b in zip(parts, parts[1:]))
    assert all(words[b - 1]['word'].endswith('.') for _, b in parts)


def test_finished_picture_has_a_dark_shadow_behind_the_speaker():
    np = pytest.importorskip('numpy')
    pytest.importorskip('cv2')
    frame = np.full((160, 160, 3), 200, np.uint8)
    alpha = np.zeros((160, 160), np.uint8)
    alpha[40:120, 40:120] = 255
    out = es._finished(frame, alpha, np.arange(256, dtype=np.uint8))
    assert out[80, 80].tolist() == [200, 200, 200, 255]
    assert 10 < out[80, 36, 3] < 200 and out[80, 34, :3].max() < 20
    assert out[2, 2, 3] == 0
