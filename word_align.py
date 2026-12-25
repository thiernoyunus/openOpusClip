"""Exact word timing: CTC forced alignment of the transcript against the audio.

Whisper's word times are rough: it stretches words into the quiet around them
and makes neighbours touch, which hides pauses from "Remove pauses" and lets a
cut clip a word. Here a small speech-to-letters model (wav2vec2-base-960h,
Apache-2.0, ONNX) hears which letter is sounding every 20 ms, and a Viterbi
search lines the transcript's own letters up with that, so each word gets the
start and end the audio says. Idea and model choice from Scarlet
(github.com/Forward-Future/scarlet, MIT: apps/server/src/transcribe/ctcAlign.ts).

English only: the model's alphabet is A-Z and the apostrophe. Words it can't
spell or can't place confidently keep their transcriber times.
"""
import os
import re

import numpy as np

SAMPLE_RATE = 16000
# wav2vec2's feature encoder: one frame per 320 samples (20 ms), from a
# 400-sample receptive field.
FRAME_SAMPLES = 320
RECEPTIVE_SAMPLES = 400
FRAME_S = FRAME_SAMPLES / SAMPLE_RATE

MODEL_REPO = "Xenova/wav2vec2-base-960h"
# Pinned: the alphabet below must match this export's vocab.json.
MODEL_REVISION = "a19f851b3d42865797e410752b4c570c871e4825"
# Full-precision export (378 MB). The int8 one is a quarter of the size but ran
# at half the speed on a 4-core x86 CPU (2.7 s vs 1.4 s per 20 s of audio).
MODEL_FILE = "onnx/model.onnx"

BLANK = 0
SEPARATOR = 4  # "|", between words
# vocab.json of the pinned export: E=5, T=6, A=7, ... (ids from 5 upward).
LETTERS = "ETAONIHSRDLUMWCFGYPBVK'XJQZ"
TOKEN = {c: i + 5 for i, c in enumerate(LETTERS)}

# Words are aligned in windows of about this much audio, cut in the longest
# pause nearby, so a window's edges never fall inside a word.
WINDOW_S = 20.0
WINDOW_MAX_S = 30.0
# Audio read either side of a window's first and last word.
EDGE_PAD_S = 0.4
# A word is kept only when the model heard its letters with at least this mean
# probability, and when it lands near where the transcriber put it.
MIN_CONFIDENCE = 0.05
MAX_SHIFT_S = 1.0
# CTC hears a word's letters, not its whole sound: a trailing "s" or a soft
# onset can fall outside them. So an aligned edge then follows the level out
# while the sound stays within this of the speaker's usual level.
EDGE_UNDER_SPEECH_DB = 20
LEVEL_STEP_S = 0.02


def enabled():
    return os.getenv("OPENSHORTS_WORD_ALIGN", "1").strip() != "0"


def is_english(result):
    """English transcripts only. Engines that don't report a language
    (Cohere) are judged by their letters."""
    lang = (result.get("language") or "").lower()
    if lang:
        return lang.startswith("en")
    words = [re.sub(r"[^a-z']", "", w.get("word", "").lower().replace("’", "'"))
             for s in result.get("segments", []) for w in s.get("words", [])]
    words = [w for w in words if w]
    # Plain-ASCII Spanish or French passes a letters check, so look for the
    # little words English can't do without: they're ~40% of English speech.
    return len(words) >= 5 and sum(w in _COMMON_ENGLISH for w in words) / len(words) >= 0.2


_COMMON_ENGLISH = set("""the a an and or but of to in on at for with from by about as is are was were
be been being have has had do does did i you he she it we they me him her us them my your his its our
their this that these those what which who how why when where not no so if then than there here just
can could will would should all some any very really like know think going get got go one yeah okay
it's i'm don't that's you're we're they're can't""".split())


# --- Spelling ---------------------------------------------------------------

_ONES = ("zero one two three four five six seven eight nine ten eleven twelve thirteen "
         "fourteen fifteen sixteen seventeen eighteen nineteen").split()
_TENS = "_ _ twenty thirty forty fifty sixty seventy eighty ninety".split()


def _cardinal(n):
    if n < 20:
        return _ONES[n]
    if n < 100:
        return _TENS[n // 10] + ("" if n % 10 == 0 else " " + _ONES[n % 10])
    if n < 1000:
        return _ONES[n // 100] + " hundred" + ("" if n % 100 == 0 else " " + _cardinal(n % 100))
    for size, name in ((10**9, "billion"), (10**6, "million"), (1000, "thousand")):
        if n >= size:
            return _cardinal(n // size) + " " + name + ("" if n % size == 0 else " " + _cardinal(n % size))
    return ""


def spell(word):
    """The model's letters for a transcript word, or [] when it can't be spelled
    (other scripts, symbols, decimals). Whole numbers are read as words: 1999
    as "nineteen ninety nine", 42 as "forty two"."""
    text = word.upper().replace("’", "'")
    if any(c.isdigit() for c in text):
        # Only whole numbers are read out. Decimals, money, percentages and
        # ordinals ("3.14", "$5", "20%", "1st") are said in ways we can't be
        # sure of, so those words keep their transcriber times.
        core = re.sub(r"^[^\w]+|[^\w]+$", "", text)
        if re.search(r"[$€£¥%]", text) or not re.fullmatch(r"\d{1,3}(,\d{3})+|\d{1,12}", core):
            return []
        digits = core.replace(",", "")
        whole = int(digits)
        if 1100 <= whole <= 2099 and len(digits) == 4 and whole % 100:
            said = _cardinal(whole // 100) + " " + (_cardinal(whole % 100) if whole % 100 >= 10 else "oh " + _ONES[whole % 100])
        else:
            said = _cardinal(whole)
        text = said.upper()
    return [TOKEN[c] for c in text if c in TOKEN]


# --- Model ------------------------------------------------------------------

_session = None


def _model_path():
    from huggingface_hub import hf_hub_download

    try:
        return hf_hub_download(MODEL_REPO, MODEL_FILE, revision=MODEL_REVISION, local_files_only=True)
    except Exception:
        print("⬇️  Downloading the word-timing model (380 MB) — first use only, it stays on this computer.",
              flush=True)
        return hf_hub_download(MODEL_REPO, MODEL_FILE, revision=MODEL_REVISION)


def _load():
    global _session
    session = _session  # another thread may let go of it meanwhile
    if session is None:
        import onnxruntime as ort

        opts = ort.SessionOptions()
        opts.log_severity_level = 3
        session = _session = ort.InferenceSession(_model_path(), opts, providers=["CPUExecutionProvider"])
    return session


def unload():
    """Forget the loaded model so its memory can be freed."""
    global _session
    _session = None


def emissions(audio):
    """Log-probabilities [frames, 32] of each letter every 20 ms."""
    x = np.asarray(audio, dtype=np.float32)
    x = (x - x.mean()) / np.sqrt(x.var() + 1e-7)  # do_normalize, as the model was trained
    logits = _load().run(None, {"input_values": x[None, :]})[0][0]
    logits = logits - logits.max(axis=1, keepdims=True)
    return logits - np.log(np.exp(logits).sum(axis=1, keepdims=True))


# --- Alignment --------------------------------------------------------------

def _levels(audio, sr):
    """Loudness in dB per 20 ms bucket."""
    hop = int(sr * LEVEL_STEP_S)
    n = len(audio) // hop
    frames = np.asarray(audio[: n * hop], dtype=np.float32).reshape(n, hop)
    return 20 * np.log10(np.sqrt(np.mean(frames * frames, axis=1)) + 1e-5)


def speech_level(audio, sr=SAMPLE_RATE):
    """The dB above which a recording is near speaking level. None when it is
    too short or too noisy to tell."""
    db = _levels(audio, sr)
    if len(db) < 10:
        return None
    loud = db[db > float(np.percentile(db, 2)) + 12]
    if len(loud) < len(db) * 0.1:
        return None
    return float(np.median(loud)) - EDGE_UNDER_SPEECH_DB


def viterbi(logp, tokens):
    """Best CTC path of `tokens` through `logp` [T, C]. Returns, for each
    token, its (first_frame, last_frame), or None when the tokens don't fit."""
    T, L = len(logp), len(tokens)
    S = 2 * L + 1
    if L == 0 or T < L:
        return None
    labels = np.full(S, BLANK, dtype=np.int64)
    labels[1::2] = tokens
    # A letter may be reached from two states back when it differs from the
    # letter before it (the blank between them may be skipped).
    skip = np.zeros(S, dtype=bool)
    skip[3::2] = labels[3::2] != labels[1:-2:2]
    neg = -1e30
    score = np.full(S, neg)
    score[0] = logp[0, BLANK]
    score[1] = logp[0, labels[1]]
    back = np.zeros((T, S), dtype=np.int8)
    for t in range(1, T):
        stay = score
        step = np.concatenate(([neg], score[:-1]))
        jump = np.where(skip, np.concatenate(([neg, neg], score[:-2])), neg)
        best = np.maximum(stay, np.maximum(step, jump))
        back[t] = np.where(best == stay, 0, np.where(best == step, 1, 2))
        score = best + logp[t, labels]
    s = int(S - 1 if score[S - 1] >= score[S - 2] else S - 2)
    if score[s] <= neg / 2:
        return None
    spans = [None] * L
    for t in range(T - 1, -1, -1):
        if s % 2:
            k = s // 2
            first, last = spans[k] or (t, t)
            spans[k] = (t, last)
        s -= int(back[t, s])
    return spans if all(spans) else None


def _windows(words):
    """Split word indexes into runs of about WINDOW_S, cutting each run at the
    longest gap between WINDOW_S/2 and WINDOW_MAX_S from its start."""
    runs, i = [], 0
    while i < len(words):
        start = words[i]["start"]
        j, best, best_gap = i, None, -1.0
        while j + 1 < len(words) and words[j + 1]["end"] - start <= WINDOW_MAX_S:
            gap = words[j + 1]["start"] - words[j]["end"]
            if words[j]["end"] - start >= WINDOW_S / 2 and gap >= best_gap:
                best, best_gap = j, gap
            j += 1
        end = j if j + 1 >= len(words) or best is None else best
        runs.append(list(range(i, end + 1)))
        i = end + 1
    return runs


def align_segments(segments, audio, sr=SAMPLE_RATE, on_progress=None, runs=None, level=None, offset=0):
    """Move each word's start/end (in place, seconds) to where the audio says
    it was said. Returns how many words were moved. Given `runs` (some of the
    windows of a longer recording), that recording's speech_level() and the whole
    second at which `audio` starts in it, only those are aligned."""
    words = [w for s in segments for w in s.get("words", [])
             if isinstance(w.get("start"), (int, float)) and isinstance(w.get("end"), (int, float))]
    if not words:
        return 0
    total = offset + len(audio) / sr
    moved = 0
    if runs is None:
        runs, level = _windows(words), speech_level(audio, sr)
    sounding = None if level is None else _levels(audio, sr) > level
    aligned = set()
    for n, run in enumerate(runs):
        prev_end = words[run[0] - 1]["end"] if run[0] > 0 else 0.0
        next_start = words[run[-1] + 1]["start"] if run[-1] + 1 < len(words) else total
        # Read into the gaps either side, never into a neighbour's word.
        lo = max(0.0, prev_end, words[run[0]]["start"] - EDGE_PAD_S)
        hi = min(total, next_start, words[run[-1]]["end"] + EDGE_PAD_S)
        a, b = int(lo * sr) - offset * sr, int(hi * sr) - offset * sr
        if b - a < RECEPTIVE_SAMPLES:
            continue
        spelled = [(k, spell(words[k].get("word", ""))) for k in run]
        spelled = [(k, t) for k, t in spelled if t]
        if not spelled:
            continue
        tokens, owner = [], []
        for pos, (k, t) in enumerate(spelled):
            if pos:
                tokens.append(SEPARATOR)
                owner.append(None)
            tokens.extend(t)
            owner.extend([k] * len(t))
        logp = emissions(audio[a:b])
        spans = viterbi(logp, tokens)
        if spans is None:
            continue
        found = {}
        for (first, last), k, tok in zip(spans, owner, tokens):
            if k is None:
                continue
            f0, f1, ps = found.get(k, (first, last, []))
            ps.extend(logp[first:last + 1, tok])
            found[k] = (min(f0, first), max(f1, last), ps)
        for k, (first, last, ps) in found.items():
            w = words[k]
            start = round(lo + first * FRAME_S, 3)
            end = round(lo + (last + 1) * FRAME_S, 3)
            if float(np.exp(np.mean(ps))) < MIN_CONFIDENCE:
                continue
            if abs(start - w["start"]) > MAX_SHIFT_S or abs(end - w["end"]) > MAX_SHIFT_S:
                continue
            if (start, end) != (w["start"], w["end"]):
                moved += 1
            w["start"], w["end"] = start, end
            aligned.add(k)
        if on_progress:
            on_progress(n + 1, len(runs))
    if sounding is not None:
        skip = round(offset / LEVEL_STEP_S)
        for k in sorted(aligned):
            w = words[k]
            lo = words[k - 1]["end"] if k > 0 else 0.0
            hi = words[k + 1]["start"] if k + 1 < len(words) else total
            i = int(w["start"] / LEVEL_STEP_S)
            while i > skip and (i - 1) * LEVEL_STEP_S >= lo and sounding[i - 1 - skip]:
                i -= 1
            j = int(np.ceil(w["end"] / LEVEL_STEP_S))
            while j - skip < len(sounding) and (j + 1) * LEVEL_STEP_S <= hi and sounding[j - skip]:
                j += 1
            w["start"] = round(min(w["start"], i * LEVEL_STEP_S), 3)
            w["end"] = round(max(w["end"], j * LEVEL_STEP_S), 3)
    # Words kept at transcriber times may now overlap an aligned neighbour.
    for x, y in zip(words, words[1:]):
        if y["start"] < x["end"]:
            mid = round((x["end"] + y["start"]) / 2, 3)
            x["end"] = max(x["start"], mid)
            y["start"] = min(y["end"], mid)
    return moved
