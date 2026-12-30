"""Podcast trailer: pick the story, then cut it tight.

The AI works the way a trailer editor does, in three short jobs instead of one
long prompt:

1. read_episode   reads the whole transcript once and writes notes: who is the
                  host, who is the guest, the one topic, the ads to skip, and
                  30-40 candidate lines, each with the job it could do.
2. write_cut      builds the running order from those candidates.
3. review_cut     reads that cut back as a stranger would, with the list of
                  rules the code found broken, and fixes it.

Who is speaking is worked out from what people say (who welcomes, introduces
and asks; who is introduced and answers). Speaker labels, when the transcriber
gives them, are extra evidence: they are sometimes wrong, and a local Whisper
transcript has none.

The code then does what the AI is bad at: it lines the chosen words up with
the transcript, drops "um"/"uh" and stutters, and cuts every pause, so each
moment becomes a few back-to-back pieces with nobody waiting.

No imports from main.py: `ask(prompt, parse, goal)` is main._ask_ai_json with
the provider filled in.
"""
import difflib
import re
from concurrent.futures import ThreadPoolExecutor, as_completed

# Arabic, Chinese and Japanese marks included.
QUESTION_MARKS = ('?', '؟', '？')
SENTENCE_END = ('.', '!', '…', '۔', '؛', '。', '！') + QUESTION_MARKS

# --- the cut's rhythm (seconds) ---
MAX_GAP = 0.25           # a longer silence between two kept words is cut out
PAD_BEFORE = 0.05        # kept before the first word of a piece
PAD_AFTER = 0.08         # ...and after its last word
MAX_REPLY = 5.5          # seconds the last reply may run
PAD_ENDING = 0.35        # ...and after the very last word, before the cut to black
PAD_SENTENCE = 0.14      # ...a little more after a full stop, so it lands
PAUSE_ENDS_SENTENCE = 1.2
MAX_SENTENCE_WORDS = 40  # speech without full stops still needs splitting

JOBS = ('hook', 'challenge', 'who', 'premise', 'question', 'value', 'proof',
        'pushback', 'stakes', 'cliffhanger')

# Caption colours by meaning (the approved DOAC look).
EMOTION_HEX = {
    'danger': '#FF2B2B',     # loss, risk, pushback
    'payoff': '#3EE06E',     # money, results, wins
    'power': '#FFD21F',      # names, numbers, credentials
    'curiosity': '#FFD21F',  # the topic, open questions
}

SURE_FILLERS = {'uh', 'uhh', 'umm', 'uhm', 'erm', 'hmm', 'mm', 'mhm'}
# Real words elsewhere ("um" is "a" in Portuguese, "er" is "he" in German).
ENGLISH_FILLERS = {'um', 'er', 'ah'}
# Said twice on purpose ("very, very"), not a stutter.
EMPHATIC = {'very', 'really', 'so', 'no', 'never', 'more', 'many', 'much', 'every', 'yes', 'ever', 'way'}
# Leaving one of these out would change what the person said.
MEANING_WORDS = {'not', 'no', 'never', 'none', 'nothing', 'nobody', 'without', 'unless', 'if',
                 'except', 'cannot', 'hardly', 'rarely', 'maybe', 'might', 'almost'}
SWEARS = {'bitch', 'bitches', 'goddamn', 'asshole', 'bastard', 'cunt', 'dick'}
# Openings that point back at something the viewer never heard.
LEAD_INS = ('what i mean', 'like i said', 'as i said', 'the reason is', "that's why", 'thats why',
            'so basically', 'because', 'which is', 'for example', 'such as', 'i mean')
ANSWER_OPENERS = {'yes', 'no', 'nope', 'yeah', 'absolutely', 'definitely', 'exactly', 'correct'}


def norm(token):
    return re.sub(r"[^\w']", '', str(token).lower().replace('’', "'"), flags=re.UNICODE).strip("'")


def ends_sentence(text):
    return str(text).strip().rstrip('"\'”’»)]').endswith(SENTENCE_END)


def is_question(text):
    text = str(text).strip().rstrip('"\'”’»)]')
    if not text.endswith(QUESTION_MARKS):
        return False
    # "..., right?" is a statement with a tag, nobody is waiting for the answer.
    return not re.search(r',\s*(right|okay|ok|yeah|you know|correct|huh|no|yes|isn\'t it)\?$', text.lower())


# --- transcript ------------------------------------------------------------

def join_numbers(words):
    """Whisper hears "$250,000" as "$250" and ",000": one word on screen."""
    out = []
    for w in words:
        if out and re.match(r'\s*[,.]\d', w['word']) and re.search(r'\d\s*$', out[-1]['word']):
            out[-1] = {**out[-1], 'word': out[-1]['word'].rstrip() + w['word'].strip(), 'end': w['end']}
        else:
            out.append(w)
    return out


def mark_fillers(words, language):
    """Copies of the words, with 'filler' set on every "um" and "uh"."""
    fillers = SURE_FILLERS | (ENGLISH_FILLERS if str(language or 'en').lower().startswith('en') else set())
    return [{**w, 'filler': True} if norm(w['word']) in fillers else w for w in words]


def steady_speakers(words):
    """One or two words given to another voice in the middle of a sentence are
    a labelling slip; a sentence must not be broken there. Returns copies."""
    words = [dict(w) for w in words]
    runs = []
    for i, w in enumerate(words):
        if runs and words[i - 1].get('speaker') == w.get('speaker'):
            runs[-1][1] = i + 1
        else:
            runs.append([i, i + 1])
    for (_, prev), (a, b), (nxt, _) in zip(runs, runs[1:], runs[2:]):
        before, after = words[prev - 1], words[nxt]
        if (b - a <= 2 and before.get('speaker') == after.get('speaker')
                and not ends_sentence(before['word']) and not ends_sentence(words[b - 1]['word'])
                and float(after['start']) - float(before['end']) < 1.0):
            for w in words[a:b]:
                w['speaker'] = before.get('speaker')
    return words


def build_sentences(words):
    """[{i, a, b, s, e, text[, sp]}]: words[a:b] is one sentence by one voice.
    Ends on a full stop, a long pause, a change of voice, or (speech without
    punctuation) at the widest pause before MAX_SENTENCE_WORDS."""
    sentences = []

    def add(a, b):
        text = ' '.join(w['word'].strip() for w in words[a:b]).strip()
        if not text:
            return
        s = {'i': len(sentences), 'a': a, 'b': b, 's': round(float(words[a]['start']), 2),
             'e': round(float(words[b - 1]['end']), 2), 'text': text}
        if words[a].get('speaker') is not None:
            s['sp'] = str(words[a]['speaker'])
        sentences.append(s)

    a = 0
    for i, w in enumerate(words):
        nxt = words[i + 1] if i + 1 < len(words) else None
        if (nxt is None or ends_sentence(w['word'])
                or float(nxt['start']) - float(w['end']) > PAUSE_ENDS_SENTENCE
                or (nxt.get('speaker') is not None and w.get('speaker') is not None
                    and nxt['speaker'] != w['speaker'])):
            add(a, i + 1)
            a = i + 1
        elif i + 1 - a >= MAX_SENTENCE_WORDS:
            gaps = [(float(words[k + 1]['start']) - float(words[k]['end'])
                     + (0.5 if words[k]['word'].strip().endswith((',', '،', ';', ':')) else 0), k)
                    for k in range(a + 5, i + 1)]
            cut = max(gaps)[1] + 1
            add(a, cut)
            a = cut
    return sentences


def as_lines(sentences):
    """The transcript as the model reads it: `12 [S2] text`. Far fewer tokens
    than JSON, which matters for a three-hour episode."""
    out, clock = [], None
    for s in sentences:
        minute = int(s['s'] // 60)
        if minute != clock:
            out.append(f"--- {minute // 60}:{minute % 60:02d}:00")
            clock = minute
        label = f" [S{s['sp']}]" if 'sp' in s else ''
        out.append(f"{s['i']}{label} {s['text']}")
    return '\n'.join(out)


# --- prompts ---------------------------------------------------------------
# Examples come from made-up episodes on purpose: an example taken from a real
# one gets copied into the next trailer.

READ_PROMPT = """You are the assistant editor for a podcast trailer in the style of 'The Diary of a CEO'. Read the WHOLE transcript below, then write the notes the trailer editor will cut from. You are not writing the trailer yet.

{brief}
Each line is `number [speaker label] sentence`. {label_note}

WORK OUT WHO IS SPEAKING FROM WHAT THEY SAY.
- The HOST welcomes viewers, introduces people, reads the sponsor messages, asks the questions and moves the conversation on.
- The GUEST is introduced ("today I have...", "his name is..."), gets asked, and answers at length about their own work and life ("when I built my company...").
- In a question and answer, the voice changes at the question mark. Someone called by name in one line is usually the person who speaks next.
- A co-host or panelist is anyone else who takes part. If a person is never named, use a role such as "co-host". Never invent a name.
- The person who talks most is not automatically the guest. The guest is the one who was brought in as the expert, or whom the title is about.

WRITE DOWN:
1. people: everyone who speaks more than a few words: id (short, e.g. "host", "guest", "panelist1"), name (as it should be spelled, or null), role (host | guest | cohost | panelist), why_listen (their most specific credential, in a few words), labels (the speaker labels that are mostly this person, [] if there are none), clue (the sentence number that shows who they are).
2. kind: "guest" when the episode is built around one or two people brought in as experts, "panel" when a group discusses and nobody is the main expert, "solo" for one voice.
3. guest: the id of the main guest (null for panel or solo).
4. angles: three different trailers this episode could have, best first. An interview about someone's life or work touches ten subjects, and a trailer about all of them is about nothing. An angle is ONE tension that people outside the show would argue about: a contradiction, an accusation, a price someone paid, a belief most people hold that the guest says is wrong. For each: tension (one plain sentence, at most 15 words, that names both sides), opening (the sentence numbers [from, to] of the guest's hardest line on it), story ([from, to] of one thing that really happened and shows it), ending ([from, to] of a question about it and the start of the reply), question (what it leaves open), name (what to call this trailer in a list, 2 to 6 plain words, specific).{angles_note} Take only angles with a real story in them. Judge them by the opening line: would a stranger stop, or shrug? "We need more unity" is a shrug.
   topic: the tension of the best angle, in at most eight words. central_question: the question that angle leaves open.
5. skip: every sponsor read or ad, and the housekeeping (subscribe, welcome back, goodbye), as [from, to] sentence numbers. A host praising a product, offer or service with a link or code is an ad, even when it is the guest's.
6. fixes: names, brands and terms the transcript clearly misheard, as {{"heard": "...", "correct": "..."}}, one word each. Look hard at foreign, religious and trade words that came out as an ordinary English word. Only when you are sure from the title or the context.
7. candidates: the 35 to 45 strongest lines from the beginning, middle AND end of the episode. {share_note} For each: from, to (sentence numbers, 1 to 5 sentences in a row that build one point), who (the id of the person speaking), job, why (at most 10 words).

JOBS a line can do (find at least two for each, and at least five hooks):
- hook: the line nobody expects from this person. Bold, specific, about the topic, and clear to a stranger with no setup.
- challenge: the host or someone else doubts, pushes back or asks for proof.
- who: the line that makes a person worth listening to: their name with a result, a number, a known company. Usually the host introducing them. Never from an ad.
- premise: says what is being argued about, so a newcomer can follow.
- question: a short, sharp question that sets up a great answer.
- value: one complete, useful idea given away for free (a rule, a definition, a surprising how-it-works).
- proof: a number, a result, a story with a concrete detail.
- pushback: real disagreement.
- stakes: what can go wrong, what it cost, an admission, a warning.
- question: also mark every short, strong question the host asks about the topic, at least eight of them if the episode has them; they are used back to back near the end.
- cliffhanger: a big question the episode does answer, whose answer does NOT come out in the first sentence of the reply. Give the question AND the first sentence of the reply as one candidate.

TRANSCRIPT
{transcript}

Return ONLY valid JSON: an object with the keys people, kind, guest, angles, topic, central_question, skip, fixes, candidates."""

RULES = """HOW THE REAL TRAILERS ARE BUILT (measured on five of them)
1. OPENING, 10 to 20 seconds. The boldest claim, and then the two to four sentences that push it further, straight on, by the same person. One idea that grows, not a string of one-liners. The host may cut in with a short doubt ("Can they really do that?" "Absolutely. And I'll tell you how we know.").
2. WHO THIS IS, 3 to 8 seconds: a name with a result or years of experience, said by the host, or by the guest in their own words ("I spent fifteen years in...").
3. ONE STORY OR ONE USEFUL IDEA, 10 to 20 seconds: a real thing that happened, or a rule the viewer can use, told so it makes sense. Include the turn: the doubt, the cost, the admission.
4. RAPID QUESTIONS, 6 to 15 seconds. The host asks two to four short questions from different places in the episode, back to back, with no answers. This is what makes people need the episode. Each one presses on the same tension or on the guest ("How do you deal with the haters?"); never a biography question ("when did you decide to go abroad?"), never half a question.
5. THE CUT TO BLACK, 2 to 6 seconds: the biggest question and the first words of the reply ("Number one, incredibly important, is..."), or a short answer that opens a bigger question ("Yes." "Why?"). The reply must be the one really given to that question, stopped before it says the answer. The best endings are the host's hardest question on the tension and a guest who starts a story, a list or a confession and gets cut off ("The other day someone asked me exactly that, and I said..."). A question the guest asks for effect is a weak ending.

RULES
- ONE TOPIC. Every line is about the topic above, and pushes the same tension further. A great line about something else is cut, even a moving one. Test: could you say in one sentence what this trailer is about?
- FEW THREADS, NOT MANY CLIPS. Parts 1 and 3 each come from ONE place in the episode: take sentences that really followed each other, so it flows like talk. Do not jump to a new subject every line.
- Read it in order as a script: a stranger with no video must never get lost. A line with "this", "that", "he" or "it" is only allowed when the line before says what is meant.
- {lead_rule}
- THE FIRST LINE is the most surprising, specific sentence, clear on its own. Not a question, not a definition, not a greeting.
- FLIP WHAT THEY EXPECT. Ask what a viewer expects this person to say, and open on the line that goes the other way.
- EVERYONE WHO ARGUES IS INTRODUCED. Someone who speaks twice needs a line that says who they are, or gives their place to someone who has one.
- EVERY MOMENT IS A FINISHED THOUGHT: it starts where a sentence starts and stops where one ends. Only the very last may stop earlier.
- An answer only ever follows the question it really replied to.
- THE ENDING leaves the question open, and nothing earlier gives the answer away. A polite reply such as "That's a great question" is not a cliffhanger: end on the question instead.
- NO line twice, and no point made twice. No swearing. No ads.
- STAY HONEST: people must mean in the trailer what they meant in the episode.

TIGHT WORDS. For each moment write in `words` exactly the words to keep, copied from the transcript in the same order. Leave out openings that point back ("what I mean by that is", "like I said", "so basically"), "you know", "like", "I mean", "sort of", false starts and repeats. In the middle, only leave out a whole side remark, and only when what is left is still a correct sentence. Never add, change or reorder words, and never drop a "not", an "if" or a "maybe" that changes the meaning. Pauses, "um" and "uh" are cut for you.

LENGTH: {target} seconds in all, never over {limit}. {lo} to {hi} moments. A question is 1 to 4 seconds; a claim, story or idea may run to 14. People say about 3.5 words a second, so aim for {target_words} words in total."""

LEAD_GUEST = """THE GUEST LEADS. {guest} is why people click. They speak first, with the boldest claim in their own voice, and have 50 to 75% of the time. The host is heard too: in the doubts, the introduction, the rapid questions and the ending."""
LEAD_PANEL = """SHARE IT OUT. Nobody is the main guest here: use the two to four strongest voices, and let them disagree. Anyone can open."""
LEAD_SOLO = """ONE VOICE. Build the back and forth out of the speaker's own contrasts: a claim, a doubt they raise themselves, an admission, an open question."""

ANSWER_SHAPE = """Return ONLY valid JSON: an object with the key moments, an array in PLAYBACK order. Each moment: job ({jobs}), who (the person's id from the people list, never a speaker label), from and to (the sentence numbers the words come from), words (exactly the words to keep), accent_word (the one word in it that hits hardest), emotion (danger for loss, risk or pushback | payoff for money, results or wins | power for names, numbers or credentials | curiosity for the topic or an open question | neutral), power_words (more words worth showing big on screen, about one for every 6 words said, spread through the moment: numbers, names, strong nouns and verbs, never small words like "because"), why (at most 12 words: what it does for the viewer)."""

CUT_PROMPT = """You are the trailer editor for a podcast in the style of 'The Diary of a CEO'. Write a cold-open trailer that makes a stranger stop scrolling and need to watch the episode.

{brief}THE EPISODE
Topic: {topic}
Central question: {question}
People:
{people}

{rules}

FIRST decide the ending, then the opening, then fill in between.

LINES TO CUT FROM. Your assistant marked the strong ones with what they could do, as `<< job, person: why >>`; the lines around them are there for context, and you may use those too. The number of seconds is the length once pauses are cut.
{lines}

{shape}"""

REVIEW_PROMPT = """You are the senior trailer editor. A junior editor cut this podcast trailer. Read it as a stranger who has never heard of the show, then hand back the final cut.

{brief}THE EPISODE
Topic: {topic}
Central question: {question}
People:
{people}

THE CUT ({total:.0f} seconds)
{script}

{problems}
ASK YOURSELF, MOMENT BY MOMENT:
- Would I stop scrolling at the first line, with no context at all?
- Does each line follow from the one before, or did I get lost? Do I know who is talking and why I should care?
- Is this voice really this person? Check it against the lines below.
- Is any moment weak, vague, repeated, off the topic, or only there to fill time? Swap it for a stronger line, or cut it.
- Does the last line leave me needing the answer, and did anything earlier give it away?

{rules}

LINES YOU CAN USE
{lines}

Fix what is wrong and keep what works. {shape}"""


def _angle_notes(count, title, made):
    """What the reading step is told when it feeds more than one trailer."""
    if count == 1:
        share = ("At least 20 of them belong to the best angle, including its opening, story and ending; the rest "
                 "are the strongest lines on the other two.")
    else:
        share = (f"Share them out evenly between the first {count} angles, each with its own opening, story and "
                 "ending: every one of them becomes a trailer.")
    note = ''
    if count > 1:
        note += (" The three must be clearly different trailers, with different opening lines"
                 + (", all of them on the episode title's subject." if title else "."))
    if made:
        note += (" These trailers of the episode exist already, so choose angles and opening lines that are "
                 "clearly different from them: " + '; '.join(made) + ".")
    return dict(angles_note=note, share_note=share)


def _brief(title, notes):
    # Measured on five real DOAC trailers: only one opens on its title. The title
    # sets the subject; its promise comes up later and stays unanswered.
    title_line = (f'The episode goes out under this title: "{title}". It decides the subject: the first angle is '
                  "the title's, even when another one looks stronger. It does not decide the first line. Open on the "
                  "strongest line on that subject, whether or not it says the title. Then reach the title's own "
                  "promise once, in a speaker's words, most often in the second half or at the very end, and leave it "
                  "open: raise it, never explain it. If the episode does not back the title up, stay with what was "
                  "really said.\n") if title else ''
    notes_line = f'The creator asks: "{notes}". Follow this where the episode allows it.\n' if notes else ''
    text = title_line + notes_line
    return text + '\n' if text else ''


# --- 1. reading the episode ------------------------------------------------

def _span(item, count):
    """(from, to) as valid sentence numbers, or None."""
    try:
        a, b = (item['from'], item.get('to', item['from'])) if isinstance(item, dict) else item
        a, b = sorted((int(a), int(b)))
    except (KeyError, TypeError, ValueError):
        return None
    return (a, b) if 0 <= a and b < count else None


def parse_notes(reply, sentences):
    """Check and tidy the reading notes. Raises ValueError when unusable."""
    if isinstance(reply, list) and len(reply) == 1:
        reply = reply[0]  # some models wrap the object in a list
    if not isinstance(reply, dict):
        raise ValueError("the episode notes are not a JSON object")
    count = len(sentences)
    people = {}
    for p in reply.get('people') or []:
        if isinstance(p, dict) and p.get('id'):
            people[str(p['id'])] = {
                'name': str(p.get('name') or '').strip(), 'role': str(p.get('role') or '').lower(),
                'why_listen': str(p.get('why_listen') or '').strip(),
                'labels': [re.sub(r'^\D+', '', str(x)) for x in p.get('labels') or []]}
    skip = set()
    for item in reply.get('skip') or []:
        span = _span(item, count)
        # An ad runs a minute or three; anything longer is a mistake.
        if span and sentences[span[1]]['e'] - sentences[span[0]]['s'] <= 240:
            skip.update(range(span[0], span[1] + 1))
    candidates = []
    for c in reply.get('candidates') or []:
        span = _span(c, count) if isinstance(c, dict) else None
        if span and span[1] - span[0] <= 12 and not skip.intersection(range(span[0], span[1] + 1)):
            candidates.append({'from': span[0], 'to': span[1], 'who': str(c.get('who') or ''),
                               'job': str(c.get('job') or '').lower(), 'why': str(c.get('why') or '')})
    # A short recording has fewer good lines than a two-hour one.
    if len(candidates) < min(8, count // 3 + 1):
        raise ValueError(f"the episode notes hold only {len(candidates)} usable lines")
    kind = str(reply.get('kind') or '').lower()
    guest = str(reply.get('guest') or '')
    if kind == 'guest' and guest not in people:
        guest = next((k for k, p in people.items() if p['role'] == 'guest'), '')
    if kind not in ('guest', 'panel', 'solo') or (kind == 'guest' and not guest):
        kind = 'solo' if len(people) == 1 else 'panel'
    angles = []
    for a in reply.get('angles') or []:
        if not isinstance(a, dict) or not a.get('tension'):
            continue
        # An angle's own lines go in front of the editor even when the model
        # forgot to list them as candidates.
        lines = []
        for part, job in (('opening', 'hook'), ('story', 'value'), ('ending', 'cliffhanger')):
            span = _span(a.get(part), count)
            if span and span[1] - span[0] <= 12 and not skip.intersection(range(span[0], span[1] + 1)):
                lines.append({'from': span[0], 'to': span[1], 'job': job, 'part': part, 'why': f'the {part} of this trailer',
                              'who': guest if job != 'cliffhanger' else 'host, then guest'})
        angles.append({'tension': str(a['tension']), 'question': str(a.get('question') or ''),
                       'name': str(a.get('name') or '').strip()[:80], 'lines': lines})
    fixes = {}
    for f in reply.get('fixes') or []:
        heard, correct = (str(f.get(k) or '').strip() for k in ('heard', 'correct')) \
            if isinstance(f, dict) else ('', '')
        # One word for a word that sounds alike: a spelling fix, never a rewrite.
        if heard and correct and ' ' not in heard and len(correct.split()) <= 2 and difflib.SequenceMatcher(
                None, norm(heard), norm(correct)).ratio() >= 0.4:
            fixes[norm(heard)] = correct
    return {'people': people, 'kind': kind, 'guest': guest if kind == 'guest' else None,
            'topic': str(reply.get('topic') or ''), 'angles': angles, 'question': str(reply.get('central_question') or ''),
            'skip': skip, 'fixes': fixes, 'candidates': candidates}


# --- 2. words and timing ---------------------------------------------------

def _drop_noise(keep, words):
    """Take out "um"/"uh" and stutters ("he's he's got", "in the in the")."""
    keep = [k for k in keep if not words[k].get('filler')]
    for size in (3, 2, 1):
        i = 0
        while i + 2 * size <= len(keep):
            first = [norm(words[k]['word']) for k in keep[i:i + size]]
            again = [norm(words[k]['word']) for k in keep[i + size:i + 2 * size]]
            ended = ends_sentence(words[keep[i + size - 1]]['word'])
            if first == again and all(first) and not ended and not set(first) & EMPHATIC:
                del keep[i:i + size]
            else:
                i += 1
    return keep


def pick_words(from_i, to_i, quote, sentences, words):
    """The transcript words a moment keeps, as indices. `quote` is the model's
    version of the line; words it left out go, words it made up are ignored."""
    window = list(range(sentences[from_i]['a'], sentences[to_i]['b']))
    said = [norm(words[k]['word']) for k in window]
    wanted = [t for t in (norm(t) for t in str(quote or '').split()) if t]
    keep = window
    if wanted:
        changes = difflib.SequenceMatcher(None, said, wanted, autojunk=False).get_opcodes()
        hit = [i for tag, a, b, _, _ in changes if tag == 'equal' for i in range(a, b)]
        if len(hit) >= 0.8 * len(wanted) and hit:
            chosen = set(hit)
            # A word written differently ("250k" for "$250,000") was still wanted.
            for tag, a, b, c, d in changes:
                if tag == 'replace' and b - a <= 3 and d - c <= 3:
                    chosen.update(range(a, b))
            # Put back a dropped stretch that would change what was said, also the
            # start of the first sentence ("Not all investments are safe").
            start = hit[0]
            while start and not ends_sentence(words[window[start - 1]]['word']):
                start -= 1
            for x, y in [(start - 1, hit[0]), *zip(hit, hit[1:])]:
                gone = said[x + 1:y]
                if any(t in MEANING_WORDS or t.endswith("n't") for t in gone):
                    chosen.update(range(x + 1, y))
            keep = [window[i] for i in sorted(chosen)]
    return _drop_noise(keep, words)


def _finish_sentence(keep, words):
    """A moment that stops a few words before the full stop gets them back; one
    that stops far from it goes back to its last full stop, if most of it is left."""
    if not keep or ends_sentence(words[keep[-1]]['word']):
        return keep
    last = keep[-1]
    for k in range(last + 1, min(last + 13, len(words))):
        if words[k].get('speaker') != words[last].get('speaker'):
            break
        if ends_sentence(words[k]['word']):
            return _drop_noise(keep + list(range(last + 1, k + 1)), words)
    stops = [i for i, k in enumerate(keep) if ends_sentence(words[k]['word'])]
    return keep[:stops[-1] + 1] if stops and stops[-1] + 1 >= len(keep) / 2 else keep


def _land_ending(keep, words):
    """The last word before the black must be heard whole. "And I said," runs
    straight into "Well, ...": cutting between them clips both, so go on to the
    next comma or stop when it is at most three words away."""
    if not keep or len(keep) > 1 and ends_sentence(words[keep[-1]]['word']):
        return keep
    out = list(keep)
    for k in range(keep[-1], min(keep[-1] + 4, len(words) - 1)):
        if k > keep[-1]:
            out.append(k)
            if words[k]['word'].strip()[-1:] in ',;:.!?…':
                return out
        if float(words[k + 1]['start']) - float(words[k]['end']) >= 0.12:
            return out
    return keep


def trim_reply(moments, words, duration):
    """Models let the last reply run on until it is an answer. Stop it at its first
    comma or full stop after four words, so the black comes while it is still open."""
    last = moments[-1]
    if len(moments) < 2 or not is_question(moments[-2]['text']) or seconds(last['pieces']) <= MAX_REPLY:
        return
    for i, k in enumerate(last['keep'][:-1]):
        if i >= 4 and words[k]['word'].strip()[-1:] in ',;:.!?…':
            pieces = pieces_of(last['keep'][:i + 1], words, duration, ending=True)
            if seconds(pieces) <= MAX_REPLY:
                last.update(keep=last['keep'][:i + 1], pieces=pieces,
                            text=' '.join(words[k]['word'].strip() for k in last['keep'][:i + 1]))
            return


def pieces_of(keep, words, duration, ending=False):
    """Back-to-back stretches [(start, end, [word index])] that hold the kept
    words and none of the pauses between them."""
    runs = []
    for k in keep:
        if runs and k == runs[-1][-1] + 1 and float(words[k]['start']) - float(words[k - 1]['end']) <= MAX_GAP:
            runs[-1].append(k)
        else:
            runs.append([k])
    out = []
    for run in runs:
        first, last = run[0], run[-1]
        before = float(words[first - 1]['end']) if first else 0.0
        after = float(words[last + 1]['start']) if last + 1 < len(words) else duration
        s, e = float(words[first]['start']), float(words[last]['end'])
        pad = PAD_SENTENCE if ends_sentence(words[last]['word']) else PAD_AFTER
        if ending and run is runs[-1]:
            pad = PAD_ENDING
        # Never into a word that was left out.
        s2 = max(0.0, min(s, max(before, s - PAD_BEFORE)))
        e2 = min(duration, max(e, min(after, e + pad)))
        if e2 - s2 > 0.05:
            out.append((s2, e2, run))
    return out


def seconds(pieces):
    return sum(e - s for s, e, _ in pieces)


def parse_cut(reply, sentences, words, duration, ids={}):
    """Turn a model's running order into moments with exact pieces. `ids` maps
    other names a model uses for a person ("S3", "Sara") to the person's id."""
    raw = reply.get('moments') if isinstance(reply, dict) else reply  # some models send the bare list
    if not isinstance(raw, list):
        raise ValueError("the trailer reply has no 'moments' array")
    moments = []
    for m in raw:
        span = _span(m, len(sentences)) if isinstance(m, dict) else None
        if not span or span[1] - span[0] > 20:
            continue
        keep = pick_words(*span, m.get('words'), sentences, words)
        if m is not raw[-1]:
            keep = _finish_sentence(keep, words)
        else:
            keep = _land_ending(keep, words)
        pieces = pieces_of(keep, words, duration, ending=m is raw[-1])
        if not pieces or seconds(pieces) < 0.6:
            continue
        kept = [k for _, _, run in pieces for k in run]
        moments.append({
            'job': str(m.get('job') or '').lower(), 'who': ids.get(str(m.get('who')).lower(), str(m.get('who') or '')),
            'from': span[0], 'to': span[1], 'keep': kept, 'pieces': pieces,
            'text': ' '.join(words[k]['word'].strip() for k in kept),
            'accent_word': str(m.get('accent_word') or ''), 'emotion': str(m.get('emotion') or ''),
            'power_words': [str(x) for x in m.get('power_words') or []][:8]
            if isinstance(m.get('power_words'), list) else [],
            'why': str(m.get('why') or '')})
    if len(moments) < 3:
        raise ValueError(f"a trailer needs at least 3 usable moments, got {len(moments)}")
    return moments


# --- 3. the rules, checked in code -----------------------------------------

def find_problems(moments, notes, sentences, words, target):
    """Plain-language list of the rules a cut breaks. Empty = fine."""
    out = []
    n = len(moments)
    length = [seconds(m['pieces']) for m in moments]
    total = sum(length)
    quote = lambda m: '"' + (m['text'] if len(m['text']) < 90 else m['text'][:87] + '...') + '"'

    if total > target * 1.2:
        out.append(f"It runs {total:.0f} seconds; the limit is {target * 1.2:.0f}. Cut the weakest moments.")
    elif total < target * 0.75:
        out.append(f"It runs only {total:.0f} seconds; aim for {target}. Add strong moments in the middle.")

    first, last = moments[0], moments[-1]
    if is_question(first['text']):
        out.append(f"The first line is a question ({quote(first)}). Open on a bold claim.")
    for k, m in enumerate(moments):
        low = m['text'].lower().replace('’', "'")
        if low.startswith(LEAD_INS):
            out.append(f"Moment {k + 1} opens by pointing back to something unheard ({quote(m)}). Start on the claim.")
        end = m['keep'][-1]
        pause = float(words[end + 1]['start']) - float(words[end]['end']) if end + 1 < len(words) else 9
        if k < n - 1 and not ends_sentence(words[end]['word']) and pause < 0.6:
            out.append(f"Moment {k + 1} stops in the middle of a sentence ({quote(m)}). Finish it or pick another line.")
        if length[k] > 16:
            out.append(f"Moment {k + 1} runs {length[k]:.0f} seconds. Keep its strongest sentence or two.")
        if notes['skip'].intersection(range(m['from'], m['to'] + 1)):
            out.append(f"Moment {k + 1} comes from an ad or housekeeping ({quote(m)}). Replace it.")
        if any(norm(t) in SWEARS or 'fuck' in norm(t) or 'shit' in norm(t) for t in m['text'].split()):
            out.append(f"Moment {k + 1} has swearing in it. Replace it.")

    grams = {}
    for k, m in enumerate(moments):
        toks = [norm(t) for t in m['text'].split()]
        for g in {tuple(toks[i:i + 6]) for i in range(len(toks) - 5)}:
            if grams.setdefault(g, k) != k:
                out.append(f"Moments {grams[g] + 1} and {k + 1} say the same thing (\"{' '.join(g)}\"). Keep one.")
                break

    # The ending: an open question, or a question and only the start of a reply.
    if not is_question(last['text']):
        asked = [i for i, t in enumerate(last['text'].split()) if t.endswith(QUESTION_MARKS)]
        reply = ' '.join(last['text'].split()[asked[-1] + 1:]) if asked else last['text']
        if not reply:  # it stops on a tag ("..., right?"), which asks nothing
            asked, reply = [], last['text']
        if not asked and not is_question(moments[-2]['text']):
            out.append(f"It ends on a statement with no open question before it ({quote(last)}). End on the "
                       "biggest question, or on that question and the first sentence of the reply.")
        elif norm(reply.split()[0]) in ANSWER_OPENERS:
            out.append(f"The ending gives the answer away ({quote(last)}). Stop on the question.")
        elif len(reply.split()) < 3:
            out.append(f"The last reply says nothing yet ({quote(last)}). Add its first real words, or end on the question.")
        elif len(reply.split()) > 30:
            out.append("The last reply runs too long. Keep only its first sentence, then cut to black.")
        elif not asked and moments[-2]['who'] == last['who'] and notes['kind'] != 'solo':
            out.append("The last question and its reply are by the same person. The host asks, the other person starts to answer.")
        elif not asked and not 0 <= last['from'] - moments[-2]['to'] <= 4:
            out.append("The last reply does not answer the question before it in the episode. Use the real reply, or end on the question.")

    if notes['kind'] == 'guest' and last['who'] == notes['guest'] and is_question(last['text']):
        out.append(f"The ending is a question the guest asks for effect ({quote(last)}). End on the host's hardest "
                   "question about the topic and the first words of the real reply.")
    if len(last['text'].split()) < 9 and re.search(r"(great|good|interesting|amazing) question", last['text'].lower()):
        out.append(f"The last line is politeness ({quote(last)}). End on the question, or on a reply that starts to answer it.")
    host_questions = [m for m in moments if (is_question(m['text']) or m['job'] == 'question') and m['who'] != notes['guest']]
    if notes['kind'] == 'guest' and target >= 50 and len(host_questions) < 3 and sum(
            c['job'] == 'question' for c in notes['candidates']) >= 3:
        out.append(f"Only {len(host_questions)} question(s) from the host. Put two to four short ones back to back near the end.")

    who = [m['who'] for m in moments]
    unknown = sorted({w for w in who if w not in notes['people']})
    if unknown and notes['people']:
        out.append(f"Unknown person id: {', '.join(unknown)}. Use the ids in the people list.")
    if notes['kind'] != 'solo':
        # Three in a row is how the openings are built, and the host's questions
        # are stacked on purpose.
        for k in range(n - 3):
            run = moments[k:k + 4]
            if len(set(who[k:k + 4])) == 1 and not all(is_question(m['text']) or m['job'] == 'question' for m in run):
                out.append(f"Moments {k + 1} to {k + 4} are all {who[k]}. Bring in another voice between them.")
                break
    if notes['kind'] == 'guest':
        guests = {notes['guest'], *(k for k, p in notes['people'].items() if p['role'] == 'guest')}
        share = sum(d for d, w in zip(length, who) if w in guests) / (total or 1)
        if who[0] not in guests:
            out.append(f"The first voice is {who[0]}, not the guest. Open on the guest's boldest claim.")
        if share < 0.45:
            out.append(f"The guest has only {share:.0%} of the time. They should have 50 to 75%.")
        elif share > 0.85:
            out.append(f"The guest has {share:.0%} of the time, so it plays like a speech. Add short questions or doubts.")
        if not any(m['job'] == 'who' for m in moments[:max(6, n // 2)]) and any(
                c['job'] == 'who' for c in notes['candidates']):
            out.append("Nobody says early on who the guest is. Add a short line with their name or result.")

    # A label that belongs to someone else is a hint the voice is wrong.
    owner = {}
    for pid, p in notes['people'].items():
        for label in p['labels']:
            owner[label] = None if label in owner else pid
    for k, m in enumerate(moments):
        label = words[m['keep'][len(m['keep']) // 2]].get('speaker')
        real = owner.get(str(label)) if label is not None else None
        if real and real != m['who']:
            out.append(f"Moment {k + 1} is given to {m['who']}, but its speaker label is usually {real}. "
                       "Read the lines around it and make sure whose voice it is.")
    return out


# --- putting it together ---------------------------------------------------

def _people_text(notes):
    out = []
    for pid, p in notes['people'].items():
        labels = f" (mostly label {', '.join('S' + x for x in p['labels'])})" if p['labels'] else ''
        out.append(f"- {pid}: {p['name'] or 'not named'}, {p['role'] or 'speaker'}"
                   + (f", {p['why_listen']}" if p['why_listen'] else '') + labels)
    return '\n'.join(out) or '- not worked out'


def _lines_text(notes, sentences, words, duration):
    """The candidates with the sentences around them, in episode order."""
    show, marks = set(), {}
    for c in notes['candidates']:
        show.update(range(max(0, c['from'] - 2), min(len(sentences), c['to'] + 4)))
        marks.setdefault(c['from'], []).append(
            f"<< {c['job']}, {c['who']}{', to ' + str(c['to']) if c['to'] > c['from'] else ''}: {c['why']} >>")
    out, prev = [], None
    for i in sorted(show - notes['skip']):
        s = sentences[i]
        if prev is not None and i != prev + 1:
            out.append('...')
        prev = i
        secs = seconds(pieces_of(_drop_noise(list(range(s['a'], s['b'])), words), words, duration))
        label = f" [S{s['sp']}]" if 'sp' in s else ''
        out.append(f"{i}{label} ({secs:.1f}s) {s['text']}" + (' ' + ' '.join(marks[i]) if i in marks else ''))
    return '\n'.join(out)


def script_text(moments):
    return '\n'.join(f"{k + 1}. [{m['job']}, {m['who']}, {seconds(m['pieces']):.1f}s, lines {m['from']}-{m['to']}] {m['text']}"
                     for k, m in enumerate(moments))


def _mark_words(moment, words, fixes, box):
    """Caption words of a moment: spelling fixes, big words, accent colour."""
    accent = norm(moment['accent_word'].split()[0]) if moment['accent_word'].split() else ''
    big = {norm(t) for p in moment['power_words'] for t in p.split()} | {accent}
    big -= {'', 'the', 'a', 'and', 'of', 'to', 'in', 'is', 'it'}
    marked, seen = {}, set()
    for k in moment['keep']:
        w = dict(words[k])
        token = norm(w['word'])
        if token in fixes:
            tail = re.search(r'[^\w]*$', w['word'].strip()).group()
            w['word'] = fixes[token].rstrip('.,!?') + tail
        if token in big and token not in seen:
            seen.add(token)
            w['highlight'] = True
            if token == accent:
                if EMOTION_HEX.get(moment['emotion']):
                    w['accentColor'] = EMOTION_HEX[moment['emotion']]
                if box:
                    w['box'] = True
        marked[k] = w
    return marked


def to_pieces(moments, words, fixes):
    """The flat list main.build_trailer cuts: one entry per piece, in playback
    order, each carrying the caption words said in it."""
    boxed, out = set(), []
    for k, m in enumerate(moments):
        # A red box on the three strongest words: the hook, who they are, the stakes.
        box = m['job'] in ('hook', 'who', 'stakes') and m['job'] not in boxed
        if box:
            boxed.add(m['job'])
        marked = _mark_words(m, words, fixes, box)
        for s, e, run in m['pieces']:
            out.append({'start': s, 'end': e, 'moment': k, 'words': [marked[i] for i in run]})
    return out


def make_trailers(ask, words, duration, target, lo, hi, title='', notes='', language='en', review_rounds=2,
                  count=1, made=()):
    """The whole job: read the episode once, then write `count` trailers, each on
    its own angle and all at the same time. Yields (number, trailer or the
    exception that stopped it), the first finished first. ask(prompt, parse, goal)
    sends one prompt and returns parse(decoded JSON reply), asking again when
    parse raises ValueError. `made` describes trailers that exist already."""
    words = mark_fillers(steady_speakers(join_numbers(words)), language)
    sentences = build_sentences(words)
    labelled = any('sp' in s for s in sentences)
    brief = _brief(title, notes)
    label_note = ("The labels come from a program that tells voices apart. They are a strong hint, but it "
                  "sometimes mixes people up, mostly in quick exchanges and introductions, or gives two people "
                  "one label. When the words clearly say otherwise, trust the words."
                  if labelled else "There are no speaker labels, so follow the conversation to know who is talking.")
    print(f"   📖 Reading the episode ({len(sentences)} sentences"
          f"{', with speaker labels' if labelled else ', working out who speaks from the words'})...")
    story = ask(READ_PROMPT.format(brief=brief, label_note=label_note, transcript=as_lines(sentences),
                                   **_angle_notes(count, title, made)),
                lambda r: parse_notes(r, sentences), "read the episode")
    print(f"   🗣️  {story['kind']} episode. It is about: {story['topic']}"
          + ''.join(f"\n      angle: {a['tension']}" for a in story['angles']))
    print('      ' + _people_text(story).replace('\n', '\n      '))

    count = max(1, min(count, len(story['angles'])))
    with ThreadPoolExecutor(max_workers=count) as pool:
        jobs = {pool.submit(_write_trailer, ask, story, n, count, brief, sentences, words, duration,
                            target, lo, hi, review_rounds): n for n in range(count)}
        for job in as_completed(jobs):
            error = job.exception()
            if error and not isinstance(error, Exception):
                raise error
            yield jobs[job], error or job.result()


def _write_trailer(ask, story, number, count, brief, sentences, words, duration, target, lo, hi, review_rounds):
    """Write, check and fix the trailer on one angle of the episode."""
    angle = story['angles'][number] if story['angles'] else {'tension': story['topic'], 'question': '', 'name': '', 'lines': []}
    # The notes name the topic and question of the first angle; the others bring their own.
    topic, question = ((story['topic'], story['question']) if number == 0
                       else (angle['tension'], angle['question'] or angle['tension']))
    story = {**story, 'topic': topic, 'question': question, 'candidates': story['candidates'] + angle['lines']}
    taken = [f"{x['from']}-{x['to']}" for k, a in enumerate(story['angles'][:count]) if k != number
             for x in a['lines'] if x['part'] == 'opening']
    if taken:
        brief += ("Other trailers of this episode open on lines " + ' and '.join(taken)
                  + ". Leave those lines to them, so that each trailer feels different.\n\n")
    tag = f"Trailer {number + 1}: " if count > 1 else ''

    lead = (LEAD_GUEST.format(guest=story['people'][story['guest']]['name'] or 'The guest')
            if story['kind'] == 'guest' else LEAD_SOLO if story['kind'] == 'solo' else LEAD_PANEL)
    common = dict(
        brief=brief, topic=topic, question=question, people=_people_text(story),
        rules=RULES.format(lead_rule=lead, target=target, limit=int(target * 1.2), lo=lo, hi=hi,
                           target_words=int(target * 3.3)),
        lines=_lines_text(story, sentences, words, duration),
        shape=ANSWER_SHAPE.format(jobs=' | '.join(JOBS)))

    ids = {}
    for pid, p in story['people'].items():
        for name in {pid.lower(), *p['name'].lower().split(), p['name'].lower(), *(f's{x}' for x in p['labels'])}:
            ids[name] = pid if ids.get(name, pid) == pid else name  # a shared label says nothing
    parse = lambda r: {'moments': parse_cut(r, sentences, words, duration, ids)}
    print(f"   ✍️  {tag}Writing it, about: {topic}")
    replies = [ask(CUT_PROMPT.format(**common), parse, "write the trailer")]
    best = replies[-1]['moments']
    broken = find_problems(best, story, sentences, words, target)
    history = [{'script': script_text(best), 'problems': broken}]
    for turn in range(review_rounds):
        if turn and not broken:
            break
        print(f"   🔎 {tag}Editor's check {turn + 1}: {len(broken)} rule(s) broken"
              + ''.join(f"\n      - {p}" for p in broken))
        listed = ("RULES THIS CUT BREAKS (checked by a program, fix every one):\n"
                  + '\n'.join('- ' + p for p in broken) + '\n') if broken else ''
        try:
            reply = ask(REVIEW_PROMPT.format(**common, problems=listed, script=script_text(best),
                                             total=sum(seconds(m['pieces']) for m in best)),
                        parse, "check the trailer")
        except Exception as e:  # a finished cut is worth more than a perfect one
            print(f"   ⚠️  {tag}The editor's check failed ({e}); keeping the cut as it is.")
            break
        replies.append(reply)
        now = find_problems(reply['moments'], story, sentences, words, target)
        history.append({'script': script_text(reply['moments']), 'problems': now})
        if len(now) <= len(broken):
            best, broken = reply['moments'], now
    trim_reply(best, words, duration)
    broken = find_problems(best, story, sentences, words, target)
    print(f"   📜 {tag}Final trailer:\n      " + script_text(best).replace('\n', '\n      '))
    for p in broken:
        print(f"   ⚠️  {tag}Still open: {p}")
    return {'pieces': to_pieces(best, words, story['fixes']), 'script': script_text(best), 'moments': len(best),
            'name': angle['name'], 'opening': best[0]['text'],
            'costs': [r['cost_analysis'] for r in ([story] if number == 0 else []) + replies if r.get('cost_analysis')],
            'notes': {**{k: story[k] for k in ('kind', 'guest', 'topic', 'question', 'people')},
                      'angles': [a['tension'] for a in story['angles']]},
            'history': history, 'problems': broken}
