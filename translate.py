"""Translate a lecture into TV-style subtitles (the Translate section).

No moment finding and no reframing: transcribe, cut the speech into subtitle
events, translate them with the AI provider chosen in Settings, and save an
editable subtitles.json next to the kept original video. The editor then
tweaks text and timing, and exports SRT / VTT or an MP4 with the subtitles
burned in (see burn()).

The rules follow the Netflix Timed Text Style Guide (English) and the BBC
Subtitle Guidelines, the two references broadcast subtitlers use:
- at most 2 lines, 42 characters a line (Netflix), centred at the bottom
- reading speed up to 20 characters a second for adults (Netflix)
- each subtitle on screen 5/6 s to 7 s (Netflix general requirements)
- a 2-frame gap between subtitles; gaps under ~0.5 s are closed to 2 frames
  so the text does not flicker (Netflix timing guidelines)
- break lines after punctuation, before conjunctions and prepositions; never
  split an article/adjective from its noun or a name; bottom-heavy shape
"""

import glob
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from concurrent.futures import FIRST_EXCEPTION, ThreadPoolExecutor, wait
from fractions import Fraction

import httpx

import llm
from reburn import reburn, save_note, stamp

PARALLEL_CALLS = 6  # AI requests in flight at once
MAX_LINE = 42
MAX_LINES = 2
MAX_CPS = 20.0
MIN_DURATION = 5 / 6
MAX_DURATION = 7.0
FRAME = 1 / 25  # gap math uses 25 fps frames; close enough for any frame rate
MIN_GAP = 2 * FRAME
CLOSE_GAP = 0.5  # gaps shorter than this are closed down to MIN_GAP

SUBTITLES_FILE = "subtitles.json"

# Sentence enders, Latin and Arabic (؟ question mark, ۔ full stop).
_SENTENCE_END = re.compile(r"[.!?؟۔…]['\"”’)\]]*$")
_SOFT_END = re.compile(r"[,;:،؛\-–—]['\"”’)\]]*$")

# Words a line should not END with (they belong with what follows).
_NO_BREAK_AFTER = {
    "a", "an", "the", "my", "your", "his", "her", "its", "our", "their", "this", "that",
    "these", "those", "to", "of", "mr.", "mrs.", "dr.", "shaykh", "sheikh", "imam",
    "very", "so", "not", "no", "will", "would", "can", "could", "should", "must", "is",
    "are", "was", "were", "be", "has", "have", "had", "do", "does", "did", "i", "we",
    "you", "he", "she", "they", "it", "le", "la", "les", "un", "une", "des", "el", "los",
    "in", "on", "at", "for", "from", "with", "by", "into", "upon", "and", "or", "but",
}
# Words a new line likes to START with (conjunctions, prepositions).
_BREAK_BEFORE = {
    "and", "but", "or", "nor", "so", "yet", "because", "when", "while", "if", "unless",
    "although", "though", "that", "which", "who", "whom", "whose", "where", "until",
    "in", "on", "at", "for", "from", "with", "without", "about", "into", "upon", "after",
    "before", "by", "through", "between", "against", "like", "than", "as",
}


def _clean(text):
    return re.sub(r"\s+", " ", str(text or "")).strip()


def _plain(text):
    """The text with line breaks turned back into spaces."""
    return _clean(str(text or "").replace("\n", " "))


# --- 1. Cut the speech into subtitle events -----------------------------------

def _words(transcript):
    out = []
    for seg in transcript.get("segments", []) or []:
        for w in seg.get("words", []) or []:
            s, e = w.get("start"), w.get("end")
            text = _clean(w.get("word"))
            if s is None or e is None or not text:
                continue
            out.append({"w": text, "s": float(s), "e": max(float(e), float(s))})
    out.sort(key=lambda w: w["s"])
    return out


def segment_events(transcript, max_chars=2 * MAX_LINE, max_dur=6.0, pause=0.7):
    """Group the transcript's words into subtitle-sized events.

    A new event starts after a sentence end, at a pause, or when the event
    would run too long to read. Commas are used as a softer place to break
    once the event already holds a few seconds of speech. Sized on the source
    language; the translation is fitted to these slots afterwards.
    """
    words = _words(transcript)
    events = []
    cur = []

    def flush():
        if cur:
            events.append({
                "start": cur[0]["s"],
                "end": cur[-1]["e"],
                "source": " ".join(w["w"] for w in cur),
            })
            cur.clear()

    def flush_at_best_pause():
        # Too long with no sentence end: cut at the longest pause in its
        # second half (speakers pause between phrases), keep the rest.
        if len(cur) < 4:
            return flush()
        k = max(range(len(cur) // 2, len(cur)), key=lambda j: cur[j]["s"] - cur[j - 1]["e"])
        rest = cur[k:]
        del cur[k:]
        flush()
        cur.extend(rest)

    for w in words:
        if cur:
            gap = w["s"] - cur[-1]["e"]
            if gap >= pause:
                flush()
        while cur:
            text_len = len(" ".join(x["w"] for x in cur)) + 1 + len(w["w"])
            dur = w["e"] - cur[0]["s"]
            if text_len <= max_chars and dur <= max_dur:
                break
            flush_at_best_pause()
        cur.append(w)
        dur = cur[-1]["e"] - cur[0]["s"]
        if _SENTENCE_END.search(w["w"]) and dur >= 0.6:
            flush()
        elif _SOFT_END.search(w["w"]) and dur >= 3.0:
            flush()
    flush()
    return events


# --- 2. Line breaking ----------------------------------------------------------

def _break_score(left, right):
    """Lower is better. left/right are word lists of the two lines."""
    a, b = " ".join(left), " ".join(right)
    score = 0.0
    over = max(0, len(a) - MAX_LINE) + max(0, len(b) - MAX_LINE)
    score += over * 10
    # Balanced, slightly bottom-heavy (top line shorter is preferred).
    diff = len(a) - len(b)
    score += abs(diff) * (1.0 if diff > 0 else 0.6)
    last = left[-1].lower().strip("\"'“”‘’(")
    first = right[0].lower().strip("\"'“”‘’(")
    if _SENTENCE_END.search(left[-1]):
        score -= 30
    elif _SOFT_END.search(left[-1]):
        score -= 18
    if first in _BREAK_BEFORE:
        score -= 8
    if last in _NO_BREAK_AFTER:
        score += 14
    if len(left) <= 2 and len(a) < 12:
        score += 10  # don't strand one or two words on top
    return score


def wrap(text, max_line=MAX_LINE):
    """Split a subtitle into at most two lines the way broadcast subtitles do."""
    text = _plain(text)
    if len(text) <= max_line:
        return text
    words = text.split(" ")
    if len(words) < 2:
        return text
    best = None
    for k in range(1, len(words)):
        s = _break_score(words[:k], words[k:])
        if best is None or s < best[0]:
            best = (s, k)
    k = best[1]
    return " ".join(words[:k]) + "\n" + " ".join(words[k:])


# --- 3. Timing -----------------------------------------------------------------

def fix_timing(cues, duration=None):
    """Apply min/max duration and the 2-frame gap rule, in place."""
    cues.sort(key=lambda c: c["start"])
    for i, c in enumerate(cues):
        nxt = cues[i + 1]["start"] if i + 1 < len(cues) else (duration or c["end"] + 2.0)
        limit = nxt - MIN_GAP
        # Short gap to the next subtitle: close it so the text doesn't flash off.
        if 0 < nxt - c["end"] < CLOSE_GAP:
            c["end"] = limit
        # Give fast subtitles a little longer to read, into the pause after them.
        need = max(MIN_DURATION, len(_plain(c.get("text", ""))) / MAX_CPS)
        if c["end"] - c["start"] < need:
            c["end"] = min(c["start"] + need, limit)
        c["end"] = min(c["end"], c["start"] + MAX_DURATION, max(limit, c["start"] + 0.2))
        c["start"] = round(c["start"], 3)
        c["end"] = round(max(c["end"], c["start"] + 0.2), 3)
    return cues


# --- 4. Translation ------------------------------------------------------------

TRANSLATE_PROMPT = """You are a professional subtitle translator for Islamic lectures and talks (and any other talk).
Translate the numbered subtitle events below from {source} into {target}.

Rules:
- Return EXACTLY one translation per event id, same ids, same order. Never merge or drop events.
- Each event is a time slot on screen. The translation of an event must say what is said in that slot.
  Inside one sentence you may move a word or two between neighbouring events so the {target} reads naturally.
- Aim for at most the "max" characters given per event (that is what a viewer can read in time).
  If needed, condense like a broadcast subtitler: drop fillers, repetitions and false starts, never the meaning.
- Natural, fluent {target}. Keep the speaker's tone. No notes or explanations in the text.
- Keep well-known Islamic terms the way English-speaking Muslims write them when that reads better
  (Allah, the Prophet ﷺ, Qur'an, salah, du'a, sunnah, hadith, jannah, iman, taqwa, in sha' Allah, subhan Allah...).
  Write ﷺ after the Prophet's name when the speaker says the salawat. Write (عز وجل) style praise as "the Exalted" or keep it short.
- Qur'an verses: give a faithful meaning translation; do not invent verse references.
- Do not add a translation for words that were not said.
{notes}
Earlier events (for context only, do not return them; reuse the wording of the translated ones for the same terms):
{context}

Events to translate (JSON):
{events}

Reply with JSON only: {{"events": [{{"id": <id>, "text": "<translation>"}}, ...]}}"""


def _parse_reply(text):
    text = (text or "").strip()
    text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text)
    try:
        data = json.loads(text)
    except ValueError:
        m = re.search(r"\{.*\}", text, re.S)
        if not m:
            raise
        data = json.loads(m.group(0))
    items = data.get("events") if isinstance(data, dict) else data
    if not isinstance(items, list):
        raise ValueError("reply has no events list")
    out = {}
    for it in items:
        if isinstance(it, dict) and "id" in it:
            try:
                out[int(it["id"])] = _plain(it.get("text"))
            except (TypeError, ValueError):
                continue
    return out


def _generate(client, model, prompt):
    from google.genai import types
    resp = client.models.generate_content(
        model=model, contents=prompt,
        config=types.GenerateContentConfig(response_mime_type="application/json"),
    )
    return resp.text


# Longest translate_events may spend waiting per batch when a person is waiting
# for the answer (the default is for background jobs).
INTERACTIVE_MAX_WAIT = 5


class Stopped(Exception):
    """translate_events was told to stop (its `stop` event was set)."""


def _is_temporary(error):
    """Provider errors worth waiting out: the shared rules, plus server errors
    and dropped connections."""
    return (llm.is_retryable_provider_error(error)
            or isinstance(error, httpx.TransportError)
            or re.match(r"5\d\d\b", str(error)) is not None)


def parallel_calls(client):
    """Requests to send at once: one for a model running on this computer (it
    answers one at a time, and queued requests could time out), else several."""
    url = getattr(getattr(client, "settings", None), "base_url", None) or ""
    return 1 if re.search(r"//(localhost|127\.|0\.0\.0\.0|\[::1\]|host\.docker\.internal)", url) else PARALLEL_CALLS


def translate_events(events, client, model, source="the spoken language", target="English",
                     notes="", batch=60, context_n=8, retries=3, log=print, prior=None,
                     max_wait=240, stop=None):
    """Fill events[i]['text'] with the translation. The first batch goes alone,
    then the rest go out side by side.

    prior: already-translated events before these ({source, text}), shown to
    the model as context for the first batch.
    max_wait: most seconds to spend waiting on a busy provider, per batch. A
    longer wait than that raises the provider's error straight away.
    stop: a threading.Event; once set, no further AI call is made, waits end
    at once and Stopped is raised."""
    notes_block = f"\nUser instructions / glossary (follow these):\n{notes.strip()}\n" if notes and notes.strip() else ""
    done, lock = 0, threading.Lock()

    def one_batch(b):
        nonlocal done
        chunk = events[b:b + batch]
        before = (list(prior or []) + events[:b])[-context_n:]
        ctx = [{"source": e["source"], "translation": e.get("text", "")} for e in before]
        if b and not ctx[-1]["translation"]:
            # The batch before is still being translated: give its words, plus
            # the end of the first batch so names, terms and tone stay the same.
            ctx = [{"source": e["source"], "translation": e["text"]}
                   for e in events[:batch][-context_n:]] + [{"source": c["source"]} for c in ctx]
        payload = [{
            "id": b + i,
            "source": e["source"],
            "max": max(12, min(2 * MAX_LINE, int((e["end"] - e["start"]) * MAX_CPS + 6))),
        } for i, e in enumerate(chunk)]
        got = {}
        last = None
        waited = 0
        for attempt in range(1, retries + 1):
            if stop and stop.is_set():
                raise Stopped("Translation stopped")
            # Each try asks only for the events still missing, so a reply that
            # skips a line never turns into a silent gap in the subtitles.
            ask = [p for p in payload if not got.get(p["id"])]
            prompt = TRANSLATE_PROMPT.format(
                source=source, target=target, notes=notes_block,
                context=json.dumps(ctx, ensure_ascii=False) if ctx else "(none)",
                events=json.dumps(ask, ensure_ascii=False),
            )
            try:
                reply = _parse_reply(_generate(client, model, prompt))
                wanted = {p["id"] for p in ask}
                got.update({k: v for k, v in reply.items() if k in wanted and v})
                missing = [p["id"] for p in payload if not got.get(p["id"])]
                if not missing:
                    break
                last = ValueError(f"{len(missing)} subtitle(s) missing from the reply")
            except ValueError as e:  # bad JSON: ask again at once
                last = e
            except Exception as e:  # provider error: wait it out, or give up
                wait = llm.get_gemini_retry_delay(e, min(60, 5 * 2 ** (attempt - 1)))
                if attempt == retries or not _is_temporary(e) or waited + wait > max_wait:
                    raise
                log(f"   ⏳ Translation batch {b // batch + 1} attempt {attempt} failed: {e}. Trying again in {wait}s...")
                stop.wait(wait) if stop else time.sleep(wait)
                waited += wait
                continue
            log(f"   ⚠️ Translation batch {b // batch + 1} attempt {attempt} failed: {last}")
        else:
            raise RuntimeError(f"Translation incomplete after {retries} tries: {last}")
        for i, e in enumerate(chunk):
            e["text"] = got.get(b + i, "")
        with lock:
            done += len(chunk)
            log(f"🌐 Translated {done}/{len(events)} subtitles")

    starts = list(range(0, len(events), batch))
    if starts:
        one_batch(starts.pop(0))
    if starts:
        pool = ThreadPoolExecutor(max_workers=parallel_calls(client))
        jobs = {b: pool.submit(one_batch, b) for b in starts}
        try:
            # Stop at the first failure, wherever it is in the queue.
            finished, _ = wait(jobs.values(), return_when=FIRST_EXCEPTION)
            for job in finished:
                job.result()
        except Exception as e:
            pool.shutdown(cancel_futures=True)
            if not _is_temporary(e):
                raise
            # Too much at once for this provider: finish one request at a time.
            log("   ⏳ The AI provider is busy, sending one request at a time...")
            for b, job in jobs.items():
                if job.cancelled() or job.exception():
                    one_batch(b)
        finally:
            pool.shutdown(cancel_futures=True)
    return events


def build_cues(events):
    cues = []
    for i, e in enumerate(events):
        cues.append({
            "id": i + 1,
            "start": round(e["start"], 3),
            "end": round(e["end"], 3),
            "source": e["source"],
            "text": wrap(e.get("text", "")),
        })
    return cues


# --- 5. Files ------------------------------------------------------------------

def _ts(t, sep=","):
    t = max(0.0, float(t))
    ms = int(round(t * 1000))
    h, ms = divmod(ms, 3600000)
    m, ms = divmod(ms, 60000)
    s, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{s:02d}{sep}{ms:03d}"


def _cue_lines(c, include_source):
    text = c.get("text", "")
    if include_source == "only":
        return _clean(c.get("source", ""))
    if include_source and c.get("source"):
        return f"{_clean(c['source'])}\n{text}"
    return text


def _range(cues, start=None, end=None):
    """Cues inside [start, end], shifted so start becomes 0."""
    if start is None and end is None:
        return [dict(c) for c in cues]
    s0 = float(start or 0)
    e0 = float(end) if end is not None else float("inf")
    out = []
    for c in cues:
        if c["end"] <= s0 or c["start"] >= e0:
            continue
        out.append({**c, "start": max(c["start"], s0) - s0, "end": min(c["end"], e0) - s0})
    return out


def to_srt(cues, include_source=False, start=None, end=None):
    parts = []
    for i, c in enumerate(_range(cues, start, end), 1):
        if not _plain(c.get("text")) and include_source != "only":
            continue
        parts.append(f"{i}\n{_ts(c['start'])} --> {_ts(c['end'])}\n{_cue_lines(c, include_source)}\n")
    return "\n".join(parts)


def to_vtt(cues, include_source=False, start=None, end=None):
    parts = ["WEBVTT\n"]
    for c in _range(cues, start, end):
        if not _plain(c.get("text")) and include_source != "only":
            continue
        parts.append(f"{_ts(c['start'], '.')} --> {_ts(c['end'], '.')}\n{_cue_lines(c, include_source)}\n")
    return "\n".join(parts)


# Subtitle looks for burning in. Colours are ASS &HAABBGGRR.
STYLES = {
    # Netflix-like: white, thin black outline and soft shadow, no box.
    "netflix": {"font": "Arial", "primary": "&H00FFFFFF", "outline": "&H00000000",
                "back": "&H80000000", "border_style": 1, "outline_w": 2.2, "shadow": 1.2, "bold": 0},
    # BBC-like: white text on a black box.
    "bbc": {"font": "Arial", "primary": "&H00FFFFFF", "outline": "&H00000000",
            "back": "&H00000000", "border_style": 3, "outline_w": 6, "shadow": 0, "bold": 0},
    # Classic yellow, common on lecture translations.
    "yellow": {"font": "Arial", "primary": "&H0000E6FF", "outline": "&H00000000",
               "back": "&H80000000", "border_style": 1, "outline_w": 2.6, "shadow": 1.0, "bold": 1},
    # Soft translucent box.
    "box": {"font": "Arial", "primary": "&H00FFFFFF", "outline": "&H66000000",
            "back": "&H66000000", "border_style": 3, "outline_w": 8, "shadow": 0, "bold": 0},
}


def _ass_text(text):
    return (str(text or "").replace("\\", "\\\\").replace("{", "(").replace("}", ")")
            .replace("\n", "\\N"))


def to_ass(cues, width, height, style="netflix", size=1.0, position="bottom",
           show_source=False, start=None, end=None):
    st = STYLES.get(style, STYLES["netflix"])
    short = min(width, height)
    margin_v = int(round(height * (0.07 if height >= width else 0.06)))
    margin_h = int(round(width * 0.08))
    # ~5.5% of the short side matches broadcast subtitle size on 16:9. On a
    # narrow (vertical) frame that is too big for a 42-character line, so the
    # font is capped to fit one (Arial averages ~0.52 em a character).
    fit_px = (width - 2 * margin_h) / (MAX_LINE * 0.52)
    font_px = max(16, int(round(min(short * 0.055, fit_px) * float(size or 1))))
    src_px = max(12, int(round(font_px * 0.8)))
    align = 8 if position == "top" else 2
    if position == "middle":
        align = 5

    def style_line(name, px, colour):
        return (f"Style: {name},{st['font']},{px},{colour},&H000000FF,{st['outline']},{st['back']},"
                f"{-1 if st['bold'] else 0},0,0,0,100,100,0,0,{st['border_style']},"
                f"{st['outline_w'] * px / 40:.2f},{st['shadow'] * px / 40:.2f},{align},"
                f"{margin_h},{margin_h},{margin_v},1")

    head = [
        "[Script Info]", "ScriptType: v4.00+", f"PlayResX: {width}", f"PlayResY: {height}",
        "WrapStyle: 0", "ScaledBorderAndShadow: yes", "",
        "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, "
        "Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, "
        "Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
        style_line("Main", font_px, st["primary"]),
        style_line("Source", src_px, "&H00E0E0E0"),
        "", "[Events]",
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ]

    def at(t):
        cs = int(round(max(0.0, t) * 100))
        h, cs = divmod(cs, 360000)
        m, cs = divmod(cs, 6000)
        s, cs = divmod(cs, 100)
        return f"{h}:{m:02d}:{s:02d}.{cs:02d}"

    lines = []
    for c in _range(cues, start, end):
        text = c.get("text", "")
        if not _plain(text):
            continue
        if any(len(line) > MAX_LINE for line in str(text).split("\n")):
            text = wrap(text)  # a hand-typed long line: break it like the rest
        body = _ass_text(text)
        if show_source and c.get("source"):
            # Original on top in its own (smaller) style, translation below.
            body = "{\\rSource}" + _ass_text(c["source"]) + "{\\rMain}\\N" + body
        lines.append(f"Dialogue: 0,{at(c['start'])},{at(c['end'])},Main,,0,0,0,,{body}")
    return "\n".join(head + lines) + "\n"


def probe_size(path):
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
         "stream=width,height:stream_side_data=rotation", "-of", "json", path],
        capture_output=True, text=True, check=True,
    ).stdout
    st = (json.loads(out).get("streams") or [{}])[0]
    w, h = int(st.get("width") or 1920), int(st.get("height") or 1080)
    rot = 0
    for sd in st.get("side_data_list") or []:
        rot = int(sd.get("rotation") or 0)
    if abs(rot) in (90, 270):
        w, h = h, w
    return w, h


ASPECTS = {"original": None, "9:16": (1080, 1920), "1:1": (1080, 1080), "16:9": (1920, 1080), "4:5": (1080, 1350)}


def burn(video, cues, out_path, style="netflix", size=1.0, position="bottom", show_source=False,
         aspect="original", start=None, end=None, fonts_dir=None, on_progress=None):
    """Write an MP4 with the subtitles burned in. Other aspects fit the whole
    picture on a blurred fill of itself (nothing is cropped off a lecture).
    on_progress(fraction) is called as ffmpeg works through the video."""
    src_w, src_h = probe_size(video)
    target = ASPECTS.get(aspect)
    w, h = target if target else (src_w - src_w % 2, src_h - src_h % 2)
    ass_path = os.path.splitext(out_path)[0] + ".ass"
    ass = to_ass(cues, w, h, style=style, size=size, position=position,
                 show_source=show_source, start=start, end=end)
    with open(ass_path, "w", encoding="utf-8") as f:
        f.write(ass)
    esc = ass_path.replace("\\", "/").replace(":", "\\:").replace("'", "\\'")
    sub = f"subtitles='{esc}'"
    if fonts_dir and os.path.isdir(fonts_dir):
        fd = fonts_dir.replace("\\", "/").replace(":", "\\:").replace("'", "\\'")
        sub += f":fontsdir='{fd}'"
    if target:
        # Blur the fill at a third of the size, then enlarge it: same look, much
        # faster. Every ASPECTS size divides by 3 into even numbers, so the
        # pixel shape stays exact (a quarter would skew 4:5).
        bw, bh = w // 3, h // 3
        vf = (f"split[a][b];[a]scale={bw}:{bh}:force_original_aspect_ratio=increase,"
              f"crop={bw}:{bh},boxblur=8:2,scale={w}:{h}[bg];[b]scale={w}:{h}:force_original_aspect_ratio=decrease[fg];"
              f"[bg][fg]overlay=(W-w)/2:(H-h)/2,{sub}[v]")
    else:
        vf = f"scale={w}:{h},{sub}[v]"
    picture = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p"]
    sound = ["-c:a", "aac", "-b:a", "160k"]

    # Exported before with nearly the same subtitles? Redo only what changed.
    # The tools and fonts count too, so an app update never mixes two looks.
    tools = [shutil.which("ffmpeg") or "", *sorted(glob.glob(os.path.join(glob.escape(fonts_dir or "-"), "*")))]
    recipe = [vf.replace(esc, ""), picture, sound, start, end, [stamp(t) for t in tools if os.path.isfile(t)]]
    try:
        origin, tick, steady = _clock(video)
        offset = round(float(start or 0), 3)  # the full export's -ss
        shift = round(Fraction(round((offset + origin) * 1_000_000), 1_000_000) / tick)

        def encode(piece, seek, frames, on_frames):
            # -copyts and a whole-tick shift: every frame gets exactly the time
            # it had in the full export, so subtitles switch on the same frame.
            _run_ffmpeg(["-ss", f"{seek:.6f}", "-copyts", "-i", video,
                         "-filter_complex", f"[0:v]setpts=PTS-{shift},{vf}", "-map", "[v]",
                         *picture, "-frames:v", str(frames), piece], "frame", on_frames)

        if steady and reburn(video, out_path, recipe, ass, offset, encode, on_progress):
            save_note(out_path, video, recipe, ass)
            if on_progress:
                on_progress(1.0)
            return out_path
    except Exception as e:  # noqa: BLE001 - it only saves time; the full export below always works
        print(f"⚠️ Could not reuse the last export, encoding the whole video: {e}")

    cmd = []
    if start is not None:
        cmd += ["-ss", f"{float(start):.3f}"]
    if end is not None:
        cmd += ["-to", f"{float(end):.3f}"]
    # With -ss before -i the timestamps restart at 0, matching the shifted cues.
    cmd += ["-i", video, "-filter_complex", f"[0:v]{vf}", "-map", "[v]", "-map", "0:a?",
            *picture, *sound, "-movflags", "+faststart", out_path]
    total = _span_seconds(video, start, end)
    _run_ffmpeg(cmd, "out_time_us",
                lambda us: on_progress and total and on_progress(min(0.99, max(0.0, us / 1e6 / total))))
    save_note(out_path, video, recipe, ass)
    if on_progress:
        on_progress(1.0)
    return out_path


def _run_ffmpeg(args, field, on_value):
    """Run ffmpeg, passing each new value of a -progress field to on_value."""
    cmd = ["ffmpeg", "-hide_banner", "-y", "-progress", "pipe:1", "-nostats", *args]
    # stderr goes to a file so a chatty ffmpeg can't fill the pipe and stall.
    with tempfile.TemporaryFile(mode="w+", encoding="utf-8", errors="replace") as err:
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=err, text=True, errors="replace")
        for line in proc.stdout:
            key, _, val = line.strip().partition("=")
            if key == field:
                try:
                    on_value(int(val))
                except ValueError:
                    pass
        proc.wait()
        if proc.returncode != 0:
            err.seek(0)
            raise RuntimeError((err.read() or "ffmpeg failed").strip()[-600:])


def _clock(video):
    """(time of the file's first moment in seconds, length of one video tick,
    whether the frames are evenly spaced). ffmpeg repeats and drops frames of an
    uneven video, and a part made on its own could do that differently."""
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
         "stream=time_base,r_frame_rate,avg_frame_rate:format=start_time", "-of", "json", video],
        capture_output=True, text=True, check=True,
    ).stdout
    data = json.loads(out)
    st = data["streams"][0]
    return (float(data["format"].get("start_time") or 0), Fraction(st["time_base"]),
            st["r_frame_rate"] == st["avg_frame_rate"])


def _span_seconds(video, start, end):
    """Length of the part being exported, or None when it can't be read."""
    try:
        dur = float(subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", video],
            capture_output=True, text=True, check=True,
        ).stdout.strip())
    except (subprocess.CalledProcessError, ValueError, OSError):
        return None
    s = float(start) if start is not None else 0.0
    e = min(float(end), dur) if end is not None else dur
    return e - s if e > s else None


# --- Pipeline entry (main.py --mode translate) ---------------------------------

def run(transcript, output_dir, video_title, duration, client, model, source_language="auto",
        target_language="English", notes="", log=print):
    events = segment_events(transcript)
    if not events:
        raise RuntimeError("No speech found to translate.")
    log(f"✂️  {len(events)} subtitle events from {sum(len(e['source']) for e in events)} characters of speech")
    detected = transcript.get("language")
    source = source_language if source_language and source_language != "auto" else (
        detected or "the spoken language (detect it)")
    translate_events(events, client, model, source=source, target=target_language, notes=notes, log=log)
    cues = fix_timing(build_cues(events), duration)
    # Uploads are saved as "<job id>_<file name>"; show just the file name.
    video_title = re.sub(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}_", "", str(video_title or ""))
    data = {
        "version": 1,
        "title": video_title,
        "video": "original.mp4",
        "duration": duration,
        "source_language": source_language if source_language != "auto" else (detected or "auto"),
        "target_language": target_language,
        "notes": notes,
        "style": {"preset": "netflix", "size": 1.0, "position": "bottom", "show_source": False},
        "cues": cues,
    }
    save(output_dir, data)
    with open(os.path.join(output_dir, "subtitles.srt"), "w", encoding="utf-8") as f:
        f.write(to_srt(cues))
    return data


# --- Clip generator (main.py --translate-clips) ---------------------------------
#
# The clip generator finds moments on the ORIGINAL transcript, then each clip's
# speech is translated with the same subtitle rules as the Translate tab. The
# speaker says foreign words, so there is no moment a translated word is
# spoken: captions are shown a whole subtitle at a time (one "cue"), and each
# word gets an even share of its subtitle's time so the editor can still list,
# edit and style them like normal caption words.

def clip_transcript(transcript, start, end):
    """The words spoken inside [start, end), as a transcript, times kept absolute."""
    words = [
        w for seg in transcript.get("segments", []) or []
        for w in seg.get("words", []) or []
        if w.get("start") is not None and w.get("end") is not None
        and float(w["end"]) > start and float(w["start"]) < end
    ]
    return {"language": transcript.get("language"), "segments": [{"words": words}]}


def translate_clip(transcript, start, end, client, model, source="auto", target="English",
                   notes="", log=print, max_wait=240, stop=None):
    """Translated subtitles for one clip, timed from the clip's start (seconds)."""
    events = segment_events(clip_transcript(transcript, start, end))
    if not events:
        return []
    detected = transcript.get("language")
    src = source if source and source != "auto" else (detected or "the spoken language (detect it)")
    translate_events(events, client, model, source=src, target=target, notes=notes, log=log,
                     max_wait=max_wait, stop=stop)
    for e in events:
        e["start"] = max(0.0, e["start"] - start)
        e["end"] = max(e["start"] + 0.2, min(end, e["end"]) - start)
    return fix_timing(build_cues(events), end - start)


def cue_caption_words(cues):
    """Caption words (startMs/endMs) for the editor, one subtitle per cue.

    Each word of a subtitle gets a share of its time in proportion to its
    length, and carries the subtitle's number in "cue" so the caption
    renderer keeps a subtitle together on screen."""
    out = []
    for i, c in enumerate(cues):
        lines = [ln.split() for ln in str(c.get("text", "")).split("\n")]
        words = [w for ln in lines for w in ln]
        if not words:
            continue
        # The last word of each line but the last: where translate.wrap broke
        # the subtitle (Netflix line-break rules), so the renderer keeps it.
        breaks, n = set(), 0
        for ln in lines[:-1]:
            n += len(ln)
            if ln:
                breaks.add(n - 1)
        s, e = float(c["start"]), float(c["end"])
        total = sum(len(w) + 1 for w in words)
        t = s
        for k, w in enumerate(words):
            d = (e - s) * (len(w) + 1) / total
            word = {"text": w, "startMs": int(round(t * 1000)), "endMs": int(round((t + d) * 1000)), "cue": i}
            if k in breaks:
                word["lineBreak"] = True
            out.append(word)
            t += d
    return out


def save(output_dir, data):
    path = os.path.join(output_dir, SUBTITLES_FILE)
    with open(path + ".tmp", "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
    os.replace(path + ".tmp", path)


def load(output_dir):
    with open(os.path.join(output_dir, SUBTITLES_FILE), encoding="utf-8") as f:
        return json.load(f)
