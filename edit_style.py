"""Editing styles: turn one raw talking-head recording into a finished edit.

Two jobs live here:

- `plan` has the AI read the transcript. It drops lines said twice and marks the
  moments: which graphic goes on screen, over which words, saying what. The code
  then cuts the pauses, "um"s and stutters (the trailer's own rules).
- `cut_out` separates the speaker from their room, so graphics can go behind
  their head: a transparent video of the speaker and a still of the empty room.

How a moment is drawn is up to remotion/src/compositions/styles/.
Nothing is baked in: main.py writes it all into the clip's framing.json, where
the editor can change it.

No imports from main.py: `ask(prompt, parse, goal)` is main._ask_ai_json with
the provider filled in.
"""
import re
import subprocess
import threading

import trailer_story as ts

STYLES = ('editorial-grid', 'amber-studio', 'teal-dusk', 'crimson-noir', 'marigold')
MAX_SECONDS = 20 * 60
# The transcript goes to the AI in parts of about this many words, so that the
# reply for a long video still fits in one answer.
PART_WORDS = 700
# Pauses up to this long (seconds) stay: cutting every breath sounds rushed.
KEEP_PAUSE = 0.35
MIN_MOMENT = 1.2

# kind: (fields shown, how many items it needs)
KINDS = {
    'headline': (('title', 'accent'), 0),
    'list': (('title',), 2),
    'card': (('title', 'accent', 'detail'), 0),
    'number': (('value', 'title'), 0),
    'steps': ((), 2),
    'compare': ((), 2),
    'radar': (('title',), 2),
    'follow': (('title', 'button'), 0),
}
# Letters that fit at a size people can read on a phone.
LIMITS = {'title': 26, 'accent': 16, 'detail': 38, 'button': 18, 'value': 8, 'item': 20}

PROMPT = """You are a short-form video editor. Below is what a person says in a raw recording of themselves talking to the camera. Plan the edit.

Every word has a number: word/number. Always point at the speech with these numbers.

1. DROP. List the stretches to cut out because the person started again or said the same line twice (keep the last, complete try), or because it is not part of the video ("wait, let me redo that", "is it recording?"). Leave everything else in. Pauses and "um" are cut later, do not list them. Often there is nothing to drop.

2. MOMENTS. Split the rest into moments of about 2 to 4 seconds (roughly 5 to 14 words), one after the other, from the first word to the last. Start a new moment where a new thought starts, and split every moment of more than 16 words. Each moment puts ONE graphic on screen that shows what is being said right then. Kinds:
- headline: one to three giant words behind the person's head ("title"), plus an optional key word in colour that finishes the line under it ("accent", one or two short words that are not in "title": title "Save you", accent "hours"). The person fills the frame. For a hook, a punchline or a strong claim.
- list: the person moves to the side of the frame, with short text rows ("items", 2 to 4) beside them and an optional heading ("title"). For things named one after the other.
- card: the person is low in the frame, with a card above them: "title", optional "detail" (one short line) and "accent" (one or two words in a coloured pill). For one statement, a status or a product.
- number: a giant figure that rolls up ("value", like $4.5M, 80%, 10X) with an optional "title" of one to three words. ONLY for a figure the person says out loud.
- steps: numbered steps joined by a line ("items", 2 to 4). For a process or an order of doing things.
- compare: two cards, the wrong or old way first, then the right or new way ("items", exactly 2). For this against that.
- radar: a scanning circle behind the person with names popping up around them ("items", 2 to 4) and an optional "title". For a motion graphic, a set of tools, places, people or features.
- follow: a pop-up with a button that gets clicked ("title" and "button"). ONLY where the person asks viewers to subscribe or follow. "button" is Subscribe or Follow, in the language of the speech.

The rules that matter most:
- If the person describes what is on screen right now ("the text behind me", "me on the side", "this graphic", "the pop-up"), the graphic must be exactly that, at exactly that moment. Behind the head = headline. Low in the frame = card. On the side with text = list. "This motion graphic" = radar, never headline (its items: what the video has shown, in the person's words). A subscribe pop-up = follow, one moment for as long as they talk about subscribing.
- Use the person's own words, shortened. Never invent a fact, a number or a name. A row or a card may not say more than was said.
- Very short: title up to {title} letters, accent {accent}, detail {detail}, each item {item}. Headline titles are best with 4 to 14 letters. No emoji, no quotation marks, no full stops at the end.
- Write in the language of the speech.
- Mix the kinds: at least half of the moments are something other than a headline, and never three headlines in a row. "First do this, then that" is steps, "not this but that" is compare, a problem or a fact with a reason is a card. Do not repeat the same words in two moments next to each other.
- "tone" is "bad" ONLY when the graphic's own words name something wrong, blocked, lost or painful. Saving time or solving a problem is good, so "neutral". Otherwise "neutral". At most about one moment in six is bad.
- "cues": the word numbers at which the parts appear: one per item, in order; for headline and card one number, the word at which the accent appears; for follow one number, the word "subscribe" or "follow" itself.
{notes}
Answer with JSON only:
{{"drop": [[first word, last word]], "moments": [{{"from": 0, "to": 9, "kind": "headline", "title": "", "accent": "", "detail": "", "button": "", "value": "", "items": [], "cues": [], "tone": "neutral"}}]}}
Leave out the fields a kind does not use. "from" and "to" are the first and last word numbers of the moment.
{context}
THE SPEECH:
{speech}
"""


def join_hyphens(words):
    """Whisper hears "pop-up" as " pop" and "-up": one word."""
    out = []
    for w in words:
        if out and re.match(r'-\w', w['word']):
            out[-1] = {**out[-1], 'word': out[-1]['word'].rstrip() + w['word'], 'end': w['end']}
        else:
            out.append(w)
    return out


def numbered(words, a, b):
    """The words with their numbers, a line per sentence or long pause."""
    out = []
    for i in range(a, b):
        out.append(f"{words[i]['word'].strip()}/{i}")
        gap = float(words[i + 1]['start']) - float(words[i]['end']) if i + 1 < b else 0
        out.append('\n' if ts.ends_sentence(words[i]['word']) or gap > 0.8 else ' ')
    return ''.join(out).strip()


def _short(text, limit):
    """Plain text of at most `limit` letters, cut at a word."""
    text = re.sub(r'\s+', ' ', str(text or '')).strip().strip('"“”').rstrip('.,;:')
    if len(text) <= limit:
        return text
    cut = text[:limit + 1].rsplit(' ', 1)[0]
    return (cut if len(cut) >= limit / 2 else text[:limit]).rstrip('.,;: ')


def _number(value, lo, hi):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        value = float(str(value))
    return min(hi, max(lo, int(value)))


def _said_at(text, spoken):
    """Where a short text starts in a list of spoken words, or None."""
    said = [ts.norm(w) for w in text.split()]
    return next((i for i in range(len(spoken)) if spoken[i:i + len(said)] == said), None)


def _digits(text):
    return re.sub(r'\D', '', text)


def parse_reply(reply, words, a, b):
    """(dropped word numbers, moments) from one reply. Raises ValueError when
    nothing usable is in it."""
    if isinstance(reply, list):
        reply = {'moments': reply}
    raw = reply.get('moments') if isinstance(reply, dict) else None
    if not isinstance(raw, list):
        raise ValueError("the edit plan has no 'moments' array")
    dropped = set()
    for span in reply.get('drop') or []:
        try:
            first, last = (_number(x, a, b - 1) for x in span[:2])
        except (TypeError, ValueError, KeyError):
            continue
        dropped.update(range(first, last + 1))
    if len(dropped) > 0.6 * (b - a):
        dropped = set()  # that is not a retake, that is the video

    moments = []
    for m in raw:
        try:
            first, last = _number(m['from'], a, b - 1), _number(m['to'], a, b - 1)
        except (TypeError, KeyError, ValueError):
            continue
        kind = str(m.get('kind', '')).lower()
        if last < first or kind not in KINDS:
            continue
        fields, needs = KINDS[kind]
        moment = {'from': first, 'to': last, 'kind': kind}
        for name in fields:
            text = _short(m.get(name), LIMITS[name])
            if text:
                moment[name] = text
        items = [t for t in (_short(i, LIMITS['item']) for i in m.get('items') or [] if isinstance(i, (str, int, float))) if t]
        if needs:
            if len(items) < needs:
                # Not enough to fill it: say it as a headline instead.
                moment = {'from': first, 'to': last, 'kind': 'headline', 'title': moment.get('title') or (items or [''])[0]}
            else:
                moment['items'] = items[:2 if kind == 'compare' else 4]
        if kind == 'number':
            said = _digits(' '.join(w['word'] for w in words[max(a, first - 3):last + 4]))
            if not moment.get('value') or not _digits(moment['value']) or _digits(moment['value']) not in said:
                # A figure nobody said (or one said in words): never as a number.
                moment = {'from': first, 'to': last, 'kind': 'headline', 'title': moment.get('title', '')}
        if not any(moment.get(k) for k in ('title', 'accent', 'items', 'value', 'button')):
            continue
        if moment['kind'] == 'headline' and not moment.get('title'):
            moment['title'] = moment.pop('accent', '')
        if moment['kind'] == 'headline' and moment.get('accent'):
            # The key word is a line of its own: not twice on screen.
            title, accent = moment['title'].split(), moment['accent'].split()
            same = [ts.norm(w) for w in accent]
            if len(title) > len(accent) and [ts.norm(w) for w in title[-len(accent):]] == same:
                moment['title'] = ' '.join(title[:-len(accent)])
            elif set(same) <= {ts.norm(w) for w in title}:
                del moment['accent']
        if moment['kind'] == 'card' and {ts.norm(w) for w in moment.get('accent', '').split()} <= {ts.norm(w) for w in moment.get('title', '').split()}:
            moment.pop('accent', None)  # a pill that only repeats the title
        if moment.get('items') and moment.get('title', '').lower() in [i.lower() for i in moment['items']]:
            del moment['title']
        cues = []
        for c in m.get('cues') or []:
            try:
                cues.append(_number(c, first, last))
            except (TypeError, ValueError):
                pass
        moment['cues'] = sorted(cues)
        if moment['kind'] == 'headline' and moment.get('accent'):
            # On screen in the order they are said, the second line on its own word.
            spoken = [ts.norm(w['word']) for w in words[first:last + 1]]
            top, under = (_said_at(moment[k], spoken) for k in ('title', 'accent'))
            if top is not None and under is not None:
                if under < top:
                    moment['title'], moment['accent'] = moment['accent'], moment['title']
                moment['cues'] = [first + max(top, under)]
        moment['tone'] = 'bad' if m.get('tone') == 'bad' else 'neutral'
        moments.append(moment)
    moments.sort(key=lambda m: m['from'])
    clean = []
    for m in moments:
        if clean and m['from'] <= clean[-1]['to']:
            m['from'] = clean[-1]['to'] + 1
        if clean and m['kind'] == clean[-1]['kind'] == 'follow' and m['from'] <= clean[-1]['to'] + 1:
            clean[-1]['to'] = max(m['to'], clean[-1]['to'])  # one pop-up, not two in a row
            continue
        if m['from'] <= m['to']:
            m['cues'] = [max(c, m['from']) for c in m['cues']]
            clean.append(m)
    if not clean:
        raise ValueError("the edit plan has no usable moments")
    return dropped, clean


def _parts(words):
    """Ranges of about PART_WORDS words that end with a sentence."""
    parts, a = [], 0
    while a < len(words):
        b = min(len(words), a + PART_WORDS)
        if len(words) - b < PART_WORDS // 3:
            b = len(words)
        while b < len(words) and b > a + PART_WORDS // 2 and not ts.ends_sentence(words[b - 1]['word']):
            b -= 1
        parts.append((a, b))
        a = b
    return parts


def kept_stretches(words, dropped, duration):
    """[(start, end)] seconds to keep: the speech without retakes, "um"s,
    stutters and long pauses."""
    keep = ts._drop_noise([i for i in range(len(words)) if i not in dropped], words)
    if not keep:
        return [(0.0, duration)]
    out = []
    for start, end, _ in ts.pieces_of(keep, words, duration, ending=True):
        if out and start - out[-1][1] <= KEEP_PAUSE - ts.MAX_GAP:
            out[-1][1] = max(end, out[-1][1])
        else:
            out.append([start, end])
    return [tuple(p) for p in out]


def plan(ask, words, duration, notes='', language=None):
    """Have the AI mark the moments. Returns {keep: [(start, end)], moments: [...
    with start, end and cue times in seconds], words, costs}."""
    words = ts.mark_fillers(join_hyphens(ts.join_numbers(words)), language)
    dropped, moments, costs = set(), [], []
    parts = _parts(words)
    for n, (a, b) in enumerate(parts):
        context = f"\nThis is part {n + 1} of {len(parts)} of the video.\n" if len(parts) > 1 else ''
        prompt = PROMPT.format(
            **LIMITS, context=context, speech=numbered(words, a, b),
            notes=f"- The creator asks for this, follow it where it fits the rules above: {notes}\n" if notes else '')

        def parse(reply, a=a, b=b):
            gone, found = parse_reply(reply, words, a, b)
            return {'drop': gone, 'moments': found}

        reply = ask(prompt, parse, "plan the edit")
        dropped |= reply['drop']
        moments += reply['moments']
        if reply.get('cost_analysis'):
            costs.append(reply['cost_analysis'])
    keep = kept_stretches(words, dropped, duration)
    return {'keep': keep, 'moments': vary_headlines(time_moments(moments, words, dropped, keep), words), 'words': words, 'dropped': dropped, 'costs': costs}


def _shown(start, end, keep):
    """Seconds of [start, end] that are still in the video."""
    return sum(max(0.0, min(end, e) - max(start, s)) for s, e in keep)


def time_moments(moments, words, dropped, keep):
    """Give every moment its seconds in the recording. One starts just before its
    first word and lasts until the next one starts."""
    timed = []
    for m in moments:
        inside = [i for i in range(m['from'], m['to'] + 1) if i not in dropped]
        if not inside:
            continue
        start = max(0.0, float(words[inside[0]]['start']) - 0.08)
        cues = [float(words[next((i for i in inside if i >= c), inside[-1])]['start']) for c in m['cues']]
        timed.append({**m, 'start': start, 'end': float(words[inside[-1]]['end']) + 0.35, 'cues': cues})
    if timed:
        timed[0]['start'] = min(timed[0]['start'], keep[0][0])
        timed[-1]['end'] = max(timed[-1]['end'], keep[-1][1])
    out = []
    for m, following in zip(timed, timed[1:] + [None]):
        if following and _shown(m['end'], following['start'], keep) < 2.0:
            m['end'] = following['start']
        elif following:
            m['end'] = min(m['end'], following['start'])
        if out and _shown(m['start'], m['end'], keep) < MIN_MOMENT:
            out[-1]['end'] = m['end']  # too short to read: the one before stays on
            continue
        out.append(m)
    return out


def vary_headlines(moments, words):
    """Put every second headline behind the speaker's head, and always one that
    says so. A long line would disappear behind them, so it stays in front."""
    last = True
    for m in moments:
        if m['kind'] != 'headline' or len(m['title']) > 14:
            continue
        said = ' '.join(ts.norm(w['word']) for w in words[m['from']:m['to'] + 1])
        last = not last or 'behind me' in said
        if last:
            m['behind'] = True
    return moments


# ------------------------------------------------------------- the speaker
class NoSpeaker(Exception):
    """No single person facing the camera was found."""


def _guided(guide, mask, r, eps):
    """Pull a soft mask onto the edges of the picture (guided filter). The slow
    part runs at half size, which looks the same and takes a quarter of the time."""
    import cv2
    full = guide.shape[::-1]
    half = (max(1, full[0] // 2), max(1, full[1] // 2))
    small, mask = (cv2.resize(x, half, interpolation=cv2.INTER_AREA) for x in (guide, mask))
    size = (max(3, r // 2),) * 2

    def box(x):
        return cv2.boxFilter(x, -1, size)
    mean_i, mean_p = box(small), box(mask)
    a = (box(small * mask) - mean_i * mean_p) / (box(small * small) - mean_i * mean_i + eps)
    b = mean_p - a * mean_i
    a, b = (cv2.resize(box(x), full, interpolation=cv2.INTER_LINEAR) for x in (a, b))
    return cv2.add(cv2.multiply(a, guide), b)


def _finished(frame, alpha, rim, shade=0.72):
    """The speaker with a soft dark shadow behind them, as one transparent picture."""
    import cv2
    height, width = alpha.shape
    small = cv2.resize(alpha, (max(1, width // 8), max(1, height // 8)), interpolation=cv2.INTER_AREA)
    small = cv2.GaussianBlur(small, (0, 0), max(0.5, height / 8 / 60))
    shadow = cv2.resize(small, (width, height), interpolation=cv2.INTER_LINEAR)
    # Over each other: the speaker covers the shadow, which is black.
    clear = cv2.multiply(255 - alpha, 255 - cv2.convertScaleAbs(shadow, alpha=shade), scale=1 / 255)
    whole = 255 - clear
    share = cv2.divide(cv2.multiply(alpha, cv2.LUT(alpha, rim), scale=1 / 255), whole, scale=255)
    dark = cv2.multiply(frame, cv2.merge([share] * 3), scale=1 / 255)
    return cv2.merge([*cv2.split(dark), whole])


# How each style lights the room and the speaker. In the four newer ones the
# speaker stays in their own room, only out of focus.
#   room: gain, contrast, saturation, how much of its own colour stays, then a tint
#         (blue, green, red) and how much of that goes in
#   blur: the room's softness, a share of its longer side
#   speaker: gain, contrast, saturation, (blue, green, red) balance
#   shade, rim: the soft shadow behind them and how light the edge of the hair stays
GRADES = {
    'editorial-grid': {'room': (0.40, 1.32, 1.25, 0.80, (0.62, 0.86, 1.05), 0.22), 'blur': 1 / 55,
                       'speaker': (0.95, 1.06, 1.0, (1.0, 1.0, 1.0)), 'shade': 0.72, 'rim': 0.45},
    'amber-studio': {'room': (0.62, 1.12, 1.15, 0.45, (0.38, 0.72, 1.18), 0.55), 'blur': 1 / 75,
                     'speaker': (0.97, 1.05, 1.0, (0.94, 0.99, 1.02)), 'shade': 0.45, 'rim': 0.6},
    'teal-dusk': {'room': (0.94, 1.02, 1.05, 1.0, (1.0, 1.0, 1.0), 0.0), 'blur': 1 / 95,
                  'speaker': (1.0, 1.0, 1.0, (1.0, 1.0, 1.0)), 'shade': 0.22, 'rim': 0.8},
    'crimson-noir': {'room': (0.36, 1.18, 0.75, 0.55, (1.20, 1.02, 0.86), 0.45), 'blur': 1 / 60,
                     'speaker': (0.96, 1.08, 0.92, (1.0, 1.0, 1.0)), 'shade': 0.6, 'rim': 0.5},
    'marigold': {'room': (0.64, 1.10, 1.08, 1.0, (1.0, 1.0, 1.0), 0.0), 'blur': 1 / 80,
                 'speaker': (1.0, 1.03, 1.02, (1.0, 1.0, 1.0)), 'shade': 0.4, 'rim': 0.65},
}


def _graded_room(room, grade):
    """The room in the light of its style (a BGR float picture, 0-255)."""
    import numpy as np
    gain, contrast, saturation, keep, tint, share = grade
    x = np.clip((room / 255 * gain - 0.5) * contrast + 0.5, 0, 1)
    gray = (x @ np.array([0.072, 0.715, 0.213]))[..., None]
    x = np.clip(gray + (x - gray) * saturation, 0, 1)
    return np.clip(x * keep + gray * np.array(tint) * share, 0, 1) * 255


def _speaker_light(grade):
    """(brightness table, colour matrix or None) for the speaker's own picture."""
    import numpy as np
    gain, contrast, saturation, balance = grade
    table = np.clip((np.arange(256) * gain - 127.5) * contrast + 127.5, 0, 255).astype(np.uint8)
    if saturation == 1.0 and set(balance) == {1.0}:
        return table, None
    weights = np.array([0.072, 0.715, 0.213], np.float32)
    matrix = np.eye(3, dtype=np.float32) * saturation + (1 - saturation) * np.tile(weights, (3, 1))
    return table, np.asarray(matrix * np.array(balance, np.float32)[:, None], np.float32)


def _faces(capture, count):
    """(frame number, frame, biggest face box or None) for evenly spread frames."""
    import cv2
    import mediapipe as mp
    total = max(1, int(capture.get(cv2.CAP_PROP_FRAME_COUNT)))
    with mp.solutions.face_detection.FaceDetection(model_selection=1, min_detection_confidence=0.5) as detector:
        for n in sorted({int(total * (i + 0.5) / count) for i in range(count)}):
            capture.set(cv2.CAP_PROP_POS_FRAMES, n)
            ok, frame = capture.read()
            if not ok:
                continue
            small = cv2.resize(frame, (640, max(1, round(640 * frame.shape[0] / frame.shape[1]))), interpolation=cv2.INTER_AREA)
            found = detector.process(cv2.cvtColor(small, cv2.COLOR_BGR2RGB)).detections or []
            boxes = [d.location_data.relative_bounding_box for d in found]
            yield n, frame, max(boxes, key=lambda x: x.width * x.height, default=None)


def cut_out(source, cutout_path, room_path, style=STYLES[0], progress=None):
    """Write the transparent video of the speaker and the still of their room.

    Both match `source` frame for frame. Returns where the head is, 0-1 of the
    picture: {cx, top, headHeight}. Raises NoSpeaker.

    ponytail: one speaker and a camera that stands still. A second person is cut
    out with the first when they sit close together, and a room that changes is
    averaged into one still.
    """
    import cv2
    import mediapipe as mp
    import numpy as np

    grade = GRADES[style]
    capture = cv2.VideoCapture(source)
    width, height = int(capture.get(cv2.CAP_PROP_FRAME_WIDTH)), int(capture.get(cv2.CAP_PROP_FRAME_HEIGHT))
    fps = capture.get(cv2.CAP_PROP_FPS) or 30.0
    total = max(1, int(capture.get(cv2.CAP_PROP_FRAME_COUNT)))

    looks = list(_faces(capture, 24))
    faces = [(n, f) for n, _, f in looks if f is not None]
    if len(faces) < max(1, len(looks) // 3):
        raise NoSpeaker("no face in most of the video")
    at_frame = [n for n, _ in faces]
    middles = [(f.xmin + f.width / 2) * width for _, f in faces]

    # The model looks at a square around the speaker: on a whole wide picture
    # the head is too small for it and bits of the chair come along.
    side = min(height, width) if width >= height else height

    segment = mp.solutions.selfie_segmentation.SelfieSegmentation(model_selection=0)

    def mask_of(n, frame):
        left = int(np.interp(n, at_frame, middles) - side / 2)
        left = min(max(left, 0), max(0, width - side))
        square = frame[:, left:left + side]
        found = segment.process(cv2.cvtColor(square, cv2.COLOR_BGR2RGB)).segmentation_mask
        mask = np.zeros((height, width), np.float32)
        mask[:, left:left + square.shape[1]] = found
        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY).astype(np.float32) / 255
        fine = _guided(gray, mask, max(3, round(height / 43)), 1e-4)
        return np.clip((fine - 0.32) / 0.42, 0, 1)

    # The room: the middle value of every pixel over the frames where the person
    # was not in front of it. What they always covered is filled in from around it.
    small = (max(2, width // 4), max(2, height // 4))
    rooms, masks = [], []
    for n, frame, _ in looks:
        masks.append(cv2.resize(mask_of(n, frame), small, interpolation=cv2.INTER_AREA))
        rooms.append(cv2.resize(frame, small, interpolation=cv2.INTER_AREA).astype(np.float32))
    segment.reset()
    grown = [cv2.dilate(m, np.ones((9, 9), np.uint8)) > 0.05 for m in masks]
    stack = np.array(rooms)
    stack[np.array(grown)] = np.nan
    hidden = np.all(np.array(grown), axis=0)
    stack[:, hidden] = 0
    room = np.nanmedian(stack, axis=0)
    # Fill from the edges inwards, then blur: it is only ever seen out of focus.
    seen = (~hidden).astype(np.float32)
    filled, blur = room.copy(), max(small)
    for k in (blur / 40, blur / 16, blur / 7, blur / 3):
        weight = cv2.GaussianBlur(seen, (0, 0), k)
        spread = cv2.GaussianBlur(room * seen[..., None], (0, 0), k) / np.maximum(weight, 1e-4)[..., None]
        todo = hidden & (weight > 0.02)
        filled[todo] = spread[todo]
        hidden = hidden & ~todo
    room = cv2.GaussianBlur(filled, (0, 0), blur * grade['blur'])
    room = _graded_room(room, grade['room'])
    ok, jpg = cv2.imencode('.jpg', np.clip(room, 0, 255).astype(np.uint8), [cv2.IMWRITE_JPEG_QUALITY, 88])
    with open(room_path, 'wb') as f:
        f.write(jpg.tobytes())

    # The head: from the top of the hair (the cutout) to the chin (the face box).
    tops, chins = [], []
    for (n, _, face), mask in zip(looks, masks):
        if face is None:
            continue
        a, b = (int(np.clip(x, 0, 1) * small[0]) for x in (face.xmin, face.xmin + face.width))
        rows = np.flatnonzero((mask[:, a:max(a + 1, b)] > 0.5).any(axis=1))
        if len(rows):
            tops.append(rows[0] / small[1])
            chins.append(min(1.0, face.ymin + face.height))
    if not tops:
        raise NoSpeaker("the speaker could not be cut out")
    top, chin = float(np.median(tops)), float(np.median(chins))
    person = {'cx': round(float(np.median(middles)) / width, 4), 'top': round(top, 4),
              'headHeight': round(max(0.08, chin - top), 4)}

    # VP9 is the format with transparency that both the browser and the export read.
    encoder = subprocess.Popen(
        ['ffmpeg', '-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'bgra', '-s', f'{width}x{height}',
         '-r', f'{fps:.6f}', '-i', '-', '-an', '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-deadline', 'realtime',
         '-cpu-used', '8', '-row-mt', '1', '-tile-columns', '2', '-threads', '4', '-b:v', '6M', '-g', '12', '-auto-alt-ref', '0', cutout_path],
        stdin=subprocess.PIPE, stderr=subprocess.PIPE)
    problem = []
    reader = threading.Thread(target=lambda: problem.append(encoder.stderr.read().decode(errors='replace')), daemon=True)
    reader.start()
    # Read from the start again: jumping back is not frame-exact in every file.
    capture.release()
    capture = cv2.VideoCapture(source)
    done = 0
    # The wall shines through at the edge of the hair: darken that rim.
    rim = (255 * (grade['rim'] + (1 - grade['rim']) * np.clip(np.arange(256) / 255 * 1.6 - 0.6, 0, 1))).astype(np.uint8)
    tone, colour = _speaker_light(grade['speaker'])
    try:
        while True:
            ok, frame = capture.read()
            if not ok:
                break
            alpha = cv2.convertScaleAbs(mask_of(done, frame), alpha=255)
            frame = cv2.LUT(frame, tone)
            if colour is not None:
                frame = cv2.transform(frame, colour)
            encoder.stdin.write(_finished(frame, alpha, rim, grade['shade']).tobytes())
            done += 1
            if progress and done % 100 == 0:
                progress(done, total)
    except BrokenPipeError:
        pass  # ffmpeg stopped; its message is below
    finally:
        capture.release()
        segment.close()
        try:
            encoder.stdin.close()
        except BrokenPipeError:
            pass
    encoder.wait()
    reader.join()
    if encoder.returncode or not done:
        raise RuntimeError(f"ffmpeg could not write the cut-out speaker: {''.join(problem)[-600:]}")
    return person
