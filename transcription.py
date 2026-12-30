import base64
import contextlib
import glob
import importlib.util
import json
import re
from bisect import bisect_left, bisect_right
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
import threading
import os
import platform
import queue
import socket as _socket
import subprocess
import sys
import time
import uuid
import zlib
from functools import lru_cache

from ffmpeg_utils import media_duration


WHISPER_MODELS = {"tiny", "base", "small", "medium", "large-v3-turbo"}
# Old names still accepted (saved projects, scripts): large-v3 was removed as
# too slow, so it maps to the Turbo version of the same model.
WHISPER_ALIASES = {"turbo": "large-v3-turbo", "large-v3": "large-v3-turbo"}
# ponytail: keep VAD and silence-gap switches as env knobs; model-specific
# tuning can be added if measurements show the defaults are insufficient.
def _vad_enabled():
    return os.getenv("OPENSHORTS_WHISPER_VAD", "1").strip() != "0"


def _silence_gaps_enabled():
    return os.getenv("OPENSHORTS_SILENCE_GAPS", "1").strip() != "0"
MLX_MODELS = {
    # mlx-community repos use a -mlx suffix, except large-v3-turbo which doesn't
    model: f"mlx-community/whisper-{model}" + ("" if model == "large-v3-turbo" else "-mlx")
    for model in WHISPER_MODELS
}


def _is_apple_silicon():
    return platform.system() == "Darwin" and platform.machine() == "arm64"


def resolve_backend(backend=None):
    requested = (backend or os.getenv("WHISPER_BACKEND") or "auto").strip().lower()
    if requested == "soniox":
        # Only honour Soniox when its key is present in THIS process. The key is
        # passed per-job to the worker subprocess; if WHISPER_BACKEND=soniox is
        # set globally, the main API process has no key, so fall back to auto
        # instead of crashing.
        if os.getenv("SONIOX_API_KEY"):
            return "soniox"
        requested = "auto"
    if requested in COHERE_MODELS:
        return requested
    if requested in {"faster", "faster_whisper"}:
        return "faster-whisper"
    if requested in {"mlx", "mlx_whisper"}:
        return "mlx-whisper"
    if requested in {"faster-whisper", "mlx-whisper"}:
        return requested

    if _is_apple_silicon() and importlib.util.find_spec("mlx_whisper"):
        return "mlx-whisper"
    return "faster-whisper"


def _faster_whisper_device():
    device = os.getenv("WHISPER_DEVICE")
    compute_type = os.getenv("WHISPER_COMPUTE_TYPE")
    if device and compute_type:
        return device, compute_type

    if device:
        return device, compute_type or ("float16" if device == "cuda" else "int8")

    # Macs have no CUDA. On Intel ones, loading torch only to hear that brings a
    # second copy of the OpenMP library, and Whisper's engine then crashes.
    if platform.system() == "Darwin":
        return "cpu", compute_type or "int8"

    try:
        import torch

        if torch.cuda.is_available():
            return "cuda", compute_type or "float16"
    except Exception:
        pass
    return "cpu", compute_type or "int8"


# ---------------------------------------------------------------------------
# Persistent worker client
# ---------------------------------------------------------------------------
#
# The local Whisper worker (transcription_worker.py) keeps a single Whisper
# model loaded for the lifetime of the FastAPI process. When the env var
# `OPENSHORTS_WHISPER_WORKER_PORT` is set, every call here tries to ship the
# job to that worker instead of loading the model again. If the worker is
# unreachable (no env var, socket missing, transient crash) we fall back to
# the in-process path - exactly what we used to do unconditionally.
#
# One connection per request keeps the client stateless and crash-safe: a
# dead worker just produces a failed call that falls back to inline.

_WORKER_TIMEOUT_S = 1800.0


class WorkerTimeout(RuntimeError):
    """The worker gave up on a stuck transcription. Doing it again inline would
    get stuck the same way, with no time limit."""


class _WorkerClient:
    """Thin TCP client for the local Whisper worker (started by the FastAPI
    lifespan)."""

    def __init__(self, host, port):
        self.host = host
        self.port = port

    def request(self, video_path, model_size, backend, on_progress=None):
        """Send one job, return the result dict.
        The worker may emit progress lines before the final result.
        If on_progress is provided, each progress string is forwarded
        immediately (not buffered until the result arrives)."""
        payload = {
            "id": uuid.uuid4().hex,
            "video_path": video_path,
            "model_size": model_size,
            "backend": backend or "auto",
        }
        data = (json.dumps(payload) + "\n").encode("utf-8")

        with _socket.create_connection((self.host, self.port), timeout=_WORKER_TIMEOUT_S) as sock:
            sock.sendall(data)
            buf = bytearray()
            result = None
            while result is None:
                chunk = sock.recv(65536)
                if not chunk:
                    break
                buf.extend(chunk)
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1)
                    if not line:
                        continue
                    msg = json.loads(line.decode("utf-8"))
                    if "heartbeat" in msg:
                        pass  # keep socket alive while queued
                    elif "progress" in msg:
                        if on_progress:
                            on_progress(msg["progress"])
                    else:
                        result = msg

        if result is None:
            raise RuntimeError("worker closed connection before sending result")
        if result.get("timed_out"):
            raise WorkerTimeout(result["error"])
        if "error" in result:
            raise RuntimeError(result["error"])
        if "result" not in result:
            raise RuntimeError(f"worker returned malformed response: {result!r}")
        return result["result"]


def get_worker_client():
    """Return a client for the worker, or None if no worker is configured or
    the socket is unreachable."""
    port_env = os.getenv("OPENSHORTS_WHISPER_WORKER_PORT")
    if not port_env:
        return None
    host = os.getenv("OPENSHORTS_WHISPER_WORKER_HOST", "127.0.0.1")
    try:
        port = int(port_env)
        _socket.create_connection((host, port), timeout=0.5).close()
    except (OSError, ValueError):
        return None
    return _WorkerClient(host, port)


# ponytail: lru_cache does NOT serialize concurrent misses — two threads
# can each construct a separate ~2GB WhisperModel. Manual double-checked
# locking with an OrderedDict prevents the race, the OOM, and unbounded
# growth. maxsize=2 keeps one active model + one recent; evicted model
# objects are garbage-collected (faster-whisper holds no global refs).
_MODEL_BUILD_LOCK = threading.Lock()
_MODEL_CACHE = OrderedDict()
_MODEL_CACHE_MAX = 2

def _load_faster_whisper(model_size, device, compute_type, workers=1):
    from faster_whisper import WhisperModel
    key = (model_size, device, compute_type, workers)
    with _MODEL_BUILD_LOCK:
        model = _MODEL_CACHE.get(key)
        if model is not None:
            # Move to end (most-recently-used).
            _MODEL_CACHE.move_to_end(key)
            return model
        # Evict oldest if at capacity. Explicitly delete the evicted model
        # so it can be garbage-collected before we allocate the replacement
        # — otherwise both coexist and we hit the OOM we're trying to avoid.
        while len(_MODEL_CACHE) >= _MODEL_CACHE_MAX:
            evicted_key, evicted_model = _MODEL_CACHE.popitem(last=False)
            del evicted_model
            print(f"🗑️  Evicted Whisper model {evicted_key[0]} from cache.", flush=True)
        # Given a name, WhisperModel asks Hugging Face on every load. A folder it just opens.
        model = WhisperModel(_verified_folder("faster-whisper", model_size) or model_size,
                             device=device, compute_type=compute_type,
                             **({"cpu_threads": 1, "num_workers": workers} if workers > 1 else {}))
        _MODEL_CACHE[key] = model
        return model


def release_models():
    """Drop every loaded speech model and give the memory back to the system.
    A model is 1-4 GB and useless once the words are known, but it used to sit
    in memory through the whole reframing/encoding stage. The next transcribe()
    simply loads it again (seconds)."""
    import ctypes
    import gc

    _load_cohere_mlx.cache_clear()
    _load_cohere_torch.cache_clear()
    with _MODEL_BUILD_LOCK:
        _MODEL_CACHE.clear()
    word_align = sys.modules.get("word_align")
    if word_align is not None:
        word_align.unload()
    # Not the `mlx_whisper.transcribe` attribute: the package shadows that
    # module with its function of the same name.
    mlx_module = sys.modules.get("mlx_whisper.transcribe")
    if mlx_module is not None:
        mlx_module.ModelHolder.model = None
        mlx_module.ModelHolder.model_path = None
    gc.collect()
    mlx_core = sys.modules.get("mlx.core")
    if mlx_core is not None and hasattr(mlx_core, "clear_cache"):
        mlx_core.clear_cache()
    torch = sys.modules.get("torch")
    if torch is not None and torch.cuda.is_available():
        torch.cuda.empty_cache()
    if sys.platform.startswith("linux"):
        try:
            # glibc keeps freed blocks for itself unless asked.
            ctypes.CDLL("libc.so.6").malloc_trim(0)
        except (OSError, AttributeError):
            pass  # musl


def _field(item, name):
    """Read a value from a faster-whisper object or an mlx-whisper dict."""
    return item.get(name) if isinstance(item, dict) else getattr(item, name, None)


def _word_dict(word):
    data = {"word": _field(word, "word") or "", "start": _field(word, "start"), "end": _field(word, "end")}
    probability = _field(word, "probability")
    if probability is not None:
        data["probability"] = probability
    return data


def _segment_dict(segment):
    return {
        "text": _field(segment, "text") or "",
        "start": _field(segment, "start"),
        "end": _field(segment, "end"),
        "words": [_word_dict(word) for word in _field(segment, "words") or []],
    }


# The larger models already keep 4 cores busy on one stream: no gain measured there.
PARALLEL_MODELS = {"tiny", "base", "small"}
LEAD_SECONDS = 60       # speech a part hears again before its start, for context
# And after its end: where the sound stops, Whisper may make up a sentence and time
# it in the last moment (Large v3 Turbo did, at 2 of 3 joints). There it is dropped.
TAIL_SECONDS = 15
PART_SECONDS = 600      # long enough that hearing the lead again costs little
MIN_PART_SECONDS = 180


def _speech_workers():
    """How many parts of a recording to transcribe side by side. Whisper keeps only
    about 2 cores busy on one stream, however many threads it gets."""
    if os.getenv("OPENSHORTS_SPEECH_WORKERS"):
        return max(1, int(os.environ["OPENSHORTS_SPEECH_WORKERS"]))
    cores = len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else os.cpu_count() or 1
    return min(8, cores)


def _split_at_quiet(audio, parts, rate=16000):
    """Cut points (samples) for `parts` pieces, each moved to the quietest 0.3 s
    within 12 s of the even split, so no word is cut in half."""
    import numpy as np
    hop = rate // 20
    cuts = [0]
    for k in range(1, parts):
        lo = max(0, len(audio) * k // parts - 12 * rate)
        window = audio[lo:lo + 24 * rate]
        power = np.square(window[:len(window) // hop * hop].reshape(-1, hop)).mean(axis=1)
        # The last quietest spot: the next part's speech should follow soon.
        quiet = len(power) - 6 - np.convolve(power, np.ones(6), "valid")[::-1].argmin()
        cuts.append(lo + int(quiet + 3) * hop)
    return cuts + [len(audio)]


def _parallel_segments(model, audio, workers, language, options):
    """Yield the segments of all parts in order, `workers` parts at a time."""
    seconds = len(audio) / 16000
    workers = min(workers, int(seconds // MIN_PART_SECONDS))
    cuts = _split_at_quiet(audio, workers * max(1, round(seconds / PART_SECONDS / workers)))
    stop = threading.Event()  # the caller gave up

    def run(cut, end, out):
        # Whisper writes better with the sentences before in view, so a part
        # starts early, and drops the words that belong to the parts beside it.
        begin = max(0, cut - LEAD_SECONDS * 16000)
        offset, cut_s, end_s = begin / 16000, cut / 16000, end / 16000
        last = end == len(audio)
        try:
            for segment in model.transcribe(audio[begin:end + TAIL_SECONDS * 16000], language=language, **options)[0]:
                if stop.is_set():
                    return
                seg = _segment_dict(segment)
                for item in (seg, *seg["words"]):
                    item["start"] += offset
                    item["end"] += offset
                if seg["start"] < cut_s or (seg["end"] > end_s and not last):
                    words = [w for w in seg["words"]
                             if cut_s <= (w["start"] + w["end"]) / 2 and (last or (w["start"] + w["end"]) / 2 < end_s)]
                    if not words:
                        continue
                    words[0]["start"] = max(words[0]["start"], cut_s)
                    words[-1]["end"] = min(words[-1]["end"], end_s)
                    seg.update(words=words, start=words[0]["start"], end=words[-1]["end"],
                               text="".join(w["word"] for w in words))
                out.put(seg)
            out.put(None)
        except BaseException as e:  # raised again by the caller
            for waiting in outs:  # noticed now, not once the parts before it are done
                waiting.put(e)

    with ThreadPoolExecutor(workers) as pool:
        outs = [queue.Queue() for _ in cuts[1:]]
        jobs = [pool.submit(run, *part) for part in zip(cuts, cuts[1:], outs)]
        try:
            for out in outs:
                while (seg := out.get()) is not None:
                    if isinstance(seg, BaseException):
                        raise seg
                    yield seg
        finally:
            stop.set()
            for job in jobs:
                job.cancel()


def _transcribe_faster_whisper(video_path, model_size, on_segment=None):
    device, compute_type = _faster_whisper_device()
    print(f"🎙️  Transcribing with Faster-Whisper '{model_size}' ({device}/{compute_type})...")
    options = {"word_timestamps": True}
    if _vad_enabled():
        options["vad_filter"] = True
    workers = 1
    if device == "cpu" and model_size in PARALLEL_MODELS and (media_duration(video_path) or 0) >= 2 * MIN_PART_SECONDS:
        workers = _speech_workers()
    model = _load_faster_whisper(model_size, device, compute_type, workers)
    if workers > 1:
        from faster_whisper import decode_audio
        audio = decode_audio(video_path)
        if len(audio) < 2 * MIN_PART_SECONDS * 16000:  # sound shorter than the video
            workers = 1
            model = _load_faster_whisper(model_size, device, compute_type)
    if workers > 1:
        # One language for the whole video, as a single pass picks it.
        language, probability, _ = model.detect_language(audio, vad_filter=_vad_enabled())
        info = {"language": language, "language_probability": probability}
        segments = _parallel_segments(model, audio, workers, language, options)
    else:
        segments, info = model.transcribe(video_path, **options)

    transcript_segments = []
    full_text = ""
    with contextlib.closing(segments):  # a cancelled job stops the other parts too
        for segment in segments:
            seg = segment if isinstance(segment, dict) else _segment_dict(segment)
            print(f"   [{seg['start']:.2f}s -> {seg['end']:.2f}s] {seg['text']}")
            transcript_segments.append(seg)
            full_text += seg["text"] + " "
            if on_segment:
                on_segment(seg)

    language = _field(info, "language")
    probability = _field(info, "language_probability")
    if language and probability is not None:
        print(f"   Detected language '{language}' with probability {probability:.2f}")

    return {
        "text": full_text.strip(),
        "segments": transcript_segments,
        "language": language,
        "backend": f"faster-whisper:{device}:{compute_type}",
    }


def _transcribe_mlx_whisper(video_path, model_size, on_segment=None):
    import mlx_whisper

    repo = MLX_MODELS[model_size]
    print(f"🎙️  Transcribing with MLX Whisper '{repo}'...")
    result = mlx_whisper.transcribe(
        video_path,
        path_or_hf_repo=_verified_folder("mlx-whisper", model_size) or repo,
        word_timestamps=True,
    )
    segments = [_segment_dict(segment) for segment in result.get("segments", [])]
    for segment in segments:
        print(f"   [{segment['start']:.2f}s -> {segment['end']:.2f}s] {segment['text']}")
        if on_segment:
            on_segment(segment)
    return {
        "text": result.get("text", "").strip(),
        "segments": segments,
        "language": result.get("language"),
        "backend": "mlx-whisper",
    }


# Sentence-ending punctuation that closes a caption segment. Latin + Arabic
# (؟ question, ۔ full stop, ؛ semicolon) so multilingual transcripts split well.
SONIOX_SENTENCE_END = ".?!…؟۔؛"
SONIOX_MODEL = "stt-async-v5"
SONIOX_API_BASE = "https://api.soniox.com/v1"
SONIOX_GET_RETRY_WAIT_S = 5.0
SONIOX_GET_GIVE_UP_S = 300.0



def _group_words(words):
    """Group whole words into segments on sentence punctuation, a >=0.8s pause,
    or a speaker change (so a segment never mixes two voices). Shared by the
    engines that return a flat word list (Soniox, Cohere)."""
    segments = []
    current = []
    for i, w in enumerate(words):
        current.append(w)
        ends_sentence = bool(w["word"]) and w["word"][-1] in SONIOX_SENTENCE_END
        nxt = words[i + 1] if i + 1 < len(words) else None
        big_pause = nxt is not None and (nxt["start"] - w["end"]) >= 0.8
        spk_change = nxt is not None and nxt.get("speaker") != w.get("speaker")
        if ends_sentence or big_pause or spk_change or nxt is None:
            seg = {
                "text": " ".join(x["word"] for x in current),
                "start": current[0]["start"],
                "end": current[-1]["end"],
                "words": current,
            }
            if current[0].get("speaker") is not None:
                seg["speaker"] = current[0]["speaker"]  # single-voice by construction
            segments.append(seg)
            current = []
    return segments


def _soniox_tokens_to_transcript(tokens):
    """Convert Soniox's flat token list into the canonical transcript shape.
    Pure (no network) so it's unit-testable.

    Soniox v5 returns SUB-WORD tokens: the verbatim transcript is the tokens'
    `text` concatenated with no separator, and a token that STARTS a new word
    carries a leading space (continuations carry none). So we merge sub-tokens
    back into whole words — essential for Arabic, where splitting a word into
    its sub-tokens destroys contextual letter-joining (it renders as isolated
    glyphs). Primary signal is the leading space; we fall back to time-
    contiguity (within-word sub-tokens are gapless, words have a gap) for the
    case where Soniox emits standalone whitespace tokens instead of leading
    spaces. Per-token `language` is kept as an additive optional word field.
    """

    def _finish(cur):
        word = {"word": cur["text"], "start": cur["start"], "end": cur["end"]}
        if cur["confs"]:
            word["probability"] = min(cur["confs"])  # only as confident as the weakest piece
        if cur["langs"]:
            word["language"] = max(set(cur["langs"]), key=cur["langs"].count)
        if cur["spks"]:
            word["speaker"] = max(set(cur["spks"]), key=cur["spks"].count)
        return word

    def _script(s):
        """Coarse script class for word-boundary detection. 'rtl' for Arabic/
        Hebrew/Syriac/Thaana letters, 'latin' for Latin letters, else None.
        None never forces a boundary, so digits/punctuation always attach."""
        for ch in s:
            o = ord(ch)
            if (0x0600 <= o <= 0x06FF or 0x0750 <= o <= 0x077F or
                    0x08A0 <= o <= 0x08FF or 0xFB50 <= o <= 0xFDFF or
                    0xFE70 <= o <= 0xFEFF or 0x0590 <= o <= 0x05FF or
                    0x0700 <= o <= 0x074F or 0x0780 <= o <= 0x07BF):
                return "rtl"
            if ("a" <= ch <= "z" or "A" <= ch <= "Z" or 0x00C0 <= o <= 0x024F):
                return "latin"
        return None

    words = []
    cur = None
    for tok in tokens:
        raw = tok.get("text") or ""
        if raw.strip() == "":
            # Whitespace-only token: a hard word boundary; emits no word.
            if cur is not None:
                words.append(_finish(cur))
                cur = None
            continue
        piece = raw.strip()
        start = (tok.get("start_ms") or 0) / 1000.0
        end = (tok.get("end_ms") or 0) / 1000.0
        conf = tok.get("confidence")
        lang = tok.get("language")
        spk = tok.get("speaker")                  # diarization label (string), if enabled
        is_punct = not any(ch.isalnum() for ch in piece)
        if cur is None:
            new_word = True
        elif is_punct:
            new_word = False                      # punctuation attaches to the word, no space
        elif spk is not None and cur["spks"] and spk != cur["spks"][-1]:
            new_word = True                       # a speaker change is always a word boundary
        else:
            # Word boundaries are marked by a leading space on the starting token.
            # But Soniox sometimes drops the space at a LANGUAGE/SCRIPT switch
            # (that's how 'victory.' fused onto 'العاقبة'), so a script flip
            # (Latin<->RTL) also forces a boundary. Language change is a secondary
            # cue, gated on the word's MAJORITY language (what _finish tags) and
            # only when same-script, so a single mis-tagged sub-token can't split
            # a same-script word. Same-script continuations still merge, which
            # preserves Arabic contextual letter-joining.
            cur_script = _script(cur["text"])
            piece_script = _script(piece)
            script_change = (
                cur_script is not None and piece_script is not None
                and cur_script != piece_script
            )
            cur_lang = (max(set(cur["langs"]), key=cur["langs"].count)
                        if cur["langs"] else None)
            lang_change = (
                cur_lang is not None and lang is not None and cur_lang != lang
                and (cur_script is None or piece_script is None
                     or cur_script == piece_script)
            )
            new_word = raw[:1].isspace() or script_change or lang_change

        if new_word and cur is not None:
            words.append(_finish(cur))
            cur = None
        if cur is None:
            cur = {
                "text": piece,
                "start": start,
                "end": end,
                "confs": [conf] if conf is not None else [],
                "langs": [lang] if lang else [],
                "spks": [spk] if spk is not None else [],
            }
        else:
            cur["text"] += piece                  # concat sub-word / attach punctuation, no space
            cur["end"] = end                      # extend to the last sub-token's end
            if conf is not None:
                cur["confs"].append(conf)
            if lang:
                cur["langs"].append(lang)
            if spk is not None:
                cur["spks"].append(spk)
    if cur is not None:
        words.append(_finish(cur))

    segments = _group_words(words)

    langs = [w["language"] for w in words if w.get("language")]
    language = max(set(langs), key=langs.count) if langs else None
    return {
        "text": " ".join(w["word"] for w in words),
        "segments": segments,
        "language": language,
        "backend": f"soniox:{SONIOX_MODEL}",
    }


def _soniox_get(client, path, deadline):
    """GET that rides out dropped connections, 429s and 5xx. The transcription
    is already paid for, and failing here makes a Retry upload and pay again.
    Gives up with the original error after SONIOX_GET_GIVE_UP_S of nothing but
    failures, or at `deadline`. Any other 4xx fails at once."""
    import time as _time

    import httpx

    failing_since = _time.time()
    while True:
        try:
            # Shorter than the upload's timeout, so one hung read can't use up
            # the whole retry window.
            resp = client.get(path, timeout=60.0)
            resp.raise_for_status()
            return resp
        except (httpx.TransportError, httpx.HTTPStatusError) as e:
            status = e.response.status_code if isinstance(e, httpx.HTTPStatusError) else None
            if status is not None and status != 429 and status < 500:
                raise
            retry_at = _time.time() + SONIOX_GET_RETRY_WAIT_S
            if retry_at > min(failing_since + SONIOX_GET_GIVE_UP_S, deadline):
                raise
            print(f"   Soniox check failed ({status or type(e).__name__}); trying again...")
            _time.sleep(SONIOX_GET_RETRY_WAIT_S)


def _transcribe_soniox(video_path):
    """Transcribe via Soniox async API (bring-your-own key). Extracts audio,
    uploads it, polls to completion, then maps tokens to the canonical shape.
    Raises on any failure — the caller surfaces it (no silent Whisper fallback)."""
    import tempfile
    import time as _time

    import httpx

    api_key = os.environ.get("SONIOX_API_KEY")
    if not api_key:
        raise RuntimeError("SONIOX_API_KEY is not set — cannot use the Soniox engine.")

    print(f"🎙️  Transcribing with Soniox '{SONIOX_MODEL}'...")

    # Extract audio only (small upload). -vn mirrors detect_silences.
    tmp = tempfile.NamedTemporaryFile(suffix=".mp3", delete=False)
    tmp.close()
    audio_path = tmp.name
    file_id = None
    transcription_id = None
    headers = {"Authorization": f"Bearer {api_key}"}
    try:
        subprocess.run(
            ["ffmpeg", "-hide_banner", "-nostats", "-y", "-vn", "-i", video_path,
             "-ac", "1", "-ar", "16000", "-f", "mp3", audio_path],
            check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
        )

        with httpx.Client(base_url=SONIOX_API_BASE, headers=headers, timeout=300.0) as client:
            with open(audio_path, "rb") as f:
                up = client.post("/files", files={"file": (os.path.basename(audio_path), f, "audio/mpeg")})
            up.raise_for_status()
            file_id = up.json()["id"]

            created = client.post("/transcriptions", json={
                "model": SONIOX_MODEL,
                "file_id": file_id,
                "enable_language_identification": True,
                "enable_speaker_diarization": True,
            })
            created.raise_for_status()
            transcription_id = created.json()["id"]

            # Poll until done. Cap the wait so a stuck job fails instead of hanging.
            deadline = _time.time() + 1800  # 30 min
            while True:
                if _time.time() > deadline:
                    raise RuntimeError("Soniox transcription timed out.")
                data = _soniox_get(client, f"/transcriptions/{transcription_id}", deadline).json()
                state = data.get("status")
                if state == "completed":
                    break
                if state == "error":
                    raise RuntimeError(f"Soniox transcription failed: {data.get('error_message')}")
                _time.sleep(1.0)

            tr = _soniox_get(client, f"/transcriptions/{transcription_id}/transcript", deadline)
            tokens = tr.json().get("tokens", [])

        # Show the raw token shape (spacing is the word-boundary signal we merge on).
        print(f"   Soniox returned {len(tokens)} raw tokens; first 12: "
              + ", ".join(repr((t.get('text') or '')) for t in tokens[:12]))
        result = _soniox_tokens_to_transcript(tokens)
        print(f"   Detected language '{result['language']}' ({len(result['segments'])} segment(s))")
        return result
    finally:
        # Best-effort cleanup: temp audio + remote file/transcription.
        try:
            os.remove(audio_path)
        except OSError:
            pass
        try:
            with httpx.Client(base_url=SONIOX_API_BASE, headers=headers, timeout=30.0) as c:
                if transcription_id:
                    c.delete(f"/transcriptions/{transcription_id}")
                if file_id:
                    c.delete(f"/files/{file_id}")
        except Exception:
            pass



# Cohere Transcribe 2 (full 2B and Nano 450M), run LOCALLY from the open
# Apache 2.0 weights on Hugging Face. No Cohere account or key. Word timings
# come from the model's own timing heads (10 ms steps), not a separate aligner.
#   Apple Silicon: MLX via mlx-audio (falls back to PyTorch if MLX fails)
#   Windows / Linux: PyTorch via transformers (CUDA when present)
#   Intel Mac: CrispASR (C++ build with the same 10 ms word timings). PyTorch's
#     last Intel Mac build is 2.2 and the model code needs 2.6+, so PyTorch
#     can't run it there; MLX is Apple Silicon only.
# No speaker labels: the app's own speaker step handles that, as for Whisper.
COHERE_MODELS = {
    "cohere": "CohereLabs/cohere-transcribe-2.0",
    "cohere-nano": "CohereLabs/cohere-transcribe-2.0-nano",
}
# PyTorch path transcribes in windows of up to 2.5 minutes cut at pauses, so a
# long episode never sits in memory as one giant batch. 5 minutes is no faster
# and needs 1.4 GB more. The model itself
# splits each window into ~35 s pieces at quiet points.
COHERE_WINDOW_S = 150.0
COHERE_CUT_WINDOW_S = 30.0  # look this far back from a window edge for a pause


def _cohere_words_to_transcript(words, backend):
    """Canonical transcript from a flat word list [{word, start, end}] in
    absolute seconds. Pure (no model) for tests."""
    clean = []
    for w in words:
        text = str(w.get("word") or "").strip()
        if not text or w.get("start") is None or w.get("end") is None:
            continue
        clean.append({"word": text, "start": round(float(w["start"]), 3),
                      "end": round(float(w["end"]), 3)})
    clean.sort(key=lambda x: x["start"])
    return {
        "text": " ".join(w["word"] for w in clean),
        "segments": _group_words(clean),
        "language": None,  # auto-detect doesn't report the language it picked
        "backend": backend,
    }


def _cohere_cut_points(duration, silences, chunk_s=COHERE_WINDOW_S, window_s=COHERE_CUT_WINDOW_S):
    """Window boundaries [0, ..., duration], each cut placed in the middle of the
    pause nearest (before) the nominal edge so no word is split in two. Falls
    back to the nominal edge when there's no pause in the look-back window."""
    cuts = [0.0]
    while duration - cuts[-1] > chunk_s:
        target = cuts[-1] + chunk_s
        mids = [(a + b) / 2 for a, b in silences if target - window_s <= (a + b) / 2 <= target]
        cuts.append(max(mids) if mids else target)
    cuts.append(duration)
    return cuts


def _load_audio_16k(path):
    """Mono 16 kHz float32 samples via ffmpeg (no extra audio libraries)."""
    import numpy as np

    raw = subprocess.run(
        ["ffmpeg", "-hide_banner", "-nostats", "-v", "error", "-i", path, "-vn",
         "-f", "f32le", "-ac", "1", "-ar", "16000", "-"],
        check=True, capture_output=True,
    ).stdout
    return np.frombuffer(raw, dtype=np.float32)


@lru_cache(maxsize=1)
def _load_cohere_mlx(repo):
    from mlx_audio.stt import load
    return load(repo)


def _float32_is_faster():
    """The Cohere weights are bfloat16. Only recent processors compute with that
    directly; the others are 4 to 8 times faster with float32. Timed rather
    than looked up, because it differs by processor and by PyTorch build."""
    import torch

    def seconds(dtype):
        a = torch.ones(320, 320, dtype=dtype)
        took = []
        for _ in range(4):
            start = time.perf_counter()
            a @ a
            took.append(time.perf_counter() - start)
        return min(took)
    return seconds(torch.float32) < seconds(torch.bfloat16)


def _free_memory():
    """Bytes of memory that programs can still get without swapping."""
    if platform.system() == "Windows":
        import ctypes

        class Status(ctypes.Structure):  # MEMORYSTATUSEX
            _fields_ = [("length", ctypes.c_ulong), ("load", ctypes.c_ulong)] + [
                (name, ctypes.c_ulonglong) for name in
                ("total", "free", "page_total", "page_free", "virtual_total", "virtual_free", "extended")]
        status = Status()
        status.length = ctypes.sizeof(status)
        ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status))
        return status.free
    try:
        with open("/proc/meminfo", encoding="ascii") as f:
            free = next(int(line.split()[1]) * 1024 for line in f if line.startswith("MemAvailable"))
    except (OSError, StopIteration):
        return 0  # unknown: use the weights as they are
    return min(free, _container_memory())


def _container_memory(folder="/sys/fs/cgroup"):
    """Bytes left of a Docker container's own memory limit, which /proc/meminfo
    doesn't show. Infinite without a limit."""
    def read(name):
        with open(os.path.join(folder, name), encoding="ascii") as f:
            return f.read()
    for limit, used, cache in (("memory.max", "memory.current", "inactive_file"),
                               ("memory/memory.limit_in_bytes", "memory/memory.usage_in_bytes", "total_inactive_file")):
        try:
            # Files kept in memory count as used, but make way when needed.
            stat = dict(line.split() for line in read(os.path.join(os.path.dirname(limit), "memory.stat")).splitlines())
            return int(read(limit)) - int(read(used)) + int(stat.get(cache, 0))
        except (OSError, ValueError):  # not there, or "max"
            continue
    return float("inf")


def _float32_memory(repo):
    """Bytes that must be free to run a Cohere model as float32: twice its file,
    plus the work: 2.3 GB for a 39 minute recording, more for longer ones, most
    of it for a second per window. Windows moves idle programs to disk for that;
    elsewhere it has to fit, or the job is killed."""
    from transformers.utils import cached_file
    work = 2 if platform.system() == "Windows" else 4
    return 2 * os.path.getsize(cached_file(repo, "model.safetensors")) + work * 1024 ** 3


@lru_cache(maxsize=1)
def _load_cohere_torch(repo):
    import torch
    from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor

    device = "cuda" if torch.cuda.is_available() else "cpu"
    processor = AutoProcessor.from_pretrained(repo)
    use_float32 = device == "cpu" and _float32_is_faster() and _free_memory() > _float32_memory(repo)
    model = AutoModelForSpeechSeq2Seq.from_pretrained(
        repo, dtype=torch.float32 if use_float32 else "auto").to(device)
    model.eval()
    return processor, model


def _cohere_words_mlx(repo, audio, on_progress=None):
    model = _load_cohere_mlx(repo)
    out = model.generate(audio, language="auto", transcript_mode="verbatim",
                         word_timestamps=True)
    words = []
    for seg in out.segments or []:
        seg_words = seg.get("words") or []
        words.extend(seg_words)
        if on_progress and seg_words:
            on_progress(seg_words)
    return words


def _cohere_words_torch(repo, audio, on_progress=None):
    import torch

    processor, model = _load_cohere_torch(repo)
    duration = len(audio) / 16000.0
    silences = []
    if duration > COHERE_WINDOW_S:
        # Quick pause map from the samples already in memory (40 ms RMS frames).
        frame = 640
        n = len(audio) // frame
        rms = (audio[: n * frame].reshape(n, frame) ** 2).mean(axis=1) ** 0.5
        quiet = rms < 10 ** (SILENCE_NOISE_DB / 20)
        silences = _runs(quiet, 0.04, 0.16)
    cuts = _cohere_cut_points(duration, silences)
    words = []
    for a, b in zip(cuts[:-1], cuts[1:]):
        piece = audio[int(a * 16000): int(b * 16000)]
        if len(piece) < 1600:  # under 0.1 s: nothing to transcribe
            continue
        inputs = processor.apply_transcription_request(piece, language=None)
        inputs = inputs.to(model.device, dtype=model.dtype)
        with torch.inference_mode():
            out = model.generate(**inputs, return_alignment_logits=True)
        texts = processor.decode(out.sequences, skip_special_tokens=True)
        timed = processor.align_word_timestamps(
            texts, out.alignment_logits, inputs["attention_mask"],
            language=None, audio_chunk_index=inputs["audio_chunk_index"],
        )[0]
        piece_words = [
            {"word": c["text"], "start": c["timestamp"][0] + a, "end": c["timestamp"][1] + a}
            for c in timed["chunks"]
        ]
        words.extend(piece_words)
        if on_progress and piece_words:
            on_progress(piece_words)
    return words


# CrispASR for Intel Macs: pinned release, checked by SHA-256, downloaded on
# first use into the user's cache with the GGUF model file next to it.
CRISPASR_VERSION = "v0.8.57"
CRISPASR_MAC_X64_URL = (
    f"https://github.com/CrispStrobe/CrispASR/releases/download/{CRISPASR_VERSION}/"
    "crispasr-macos-x86_64.tar.gz")
CRISPASR_MAC_X64_SHA256 = "28702f6b1f13306506a534049d7ee792fabd0ee6bef3f0e90860af4d9dd28759"
# Q8_0 is the GGUF repo's recommended file: near-identical words and timings
# to the original weights at about half the size (Nano 504 MB, full 2.3 GB).
COHERE_GGUF = {
    "cohere": "cstr/cohere-transcribe-2.0-GGUF:cohere-transcribe-2-q8_0.gguf",
    "cohere-nano": "cstr/cohere-transcribe-2.0-nano-GGUF:cohere-transcribe-2-nano-q8_0.gguf",
}


def _is_intel_mac():
    return platform.system() == "Darwin" and platform.machine() == "x86_64"


def _cache_dir(*parts):
    base = os.getenv("OPENOPUSCLIP_CACHE_DIR") or os.path.join(
        os.path.expanduser("~"), ".cache", "openopusclip")
    path = os.path.join(base, *parts)
    os.makedirs(path, exist_ok=True)
    return path


def _crispasr_binary():
    """Path to the pinned CrispASR binary, downloading and verifying it once."""
    import hashlib
    import shutil
    import tarfile
    import tempfile

    import httpx

    root = _cache_dir("crispasr", CRISPASR_VERSION)
    binary = os.path.join(root, "crispasr-macos-x86_64", "crispasr")
    if os.path.isfile(binary):
        return binary
    print(f"   Downloading CrispASR {CRISPASR_VERSION} (~20 MB, first use only)...")
    with tempfile.NamedTemporaryFile(suffix=".tar.gz", delete=False) as tmp:
        digest = hashlib.sha256()
        with httpx.stream("GET", CRISPASR_MAC_X64_URL, follow_redirects=True, timeout=300.0) as resp:
            resp.raise_for_status()
            for chunk in resp.iter_bytes():
                digest.update(chunk)
                tmp.write(chunk)
        archive = tmp.name
    try:
        if digest.hexdigest() != CRISPASR_MAC_X64_SHA256:
            raise RuntimeError("CrispASR download failed its checksum; not running it.")
        # Unpack into a private folder, then move the finished install into
        # place in one step, so a second job never runs a half-unpacked binary.
        staging = tempfile.mkdtemp(dir=root, prefix=".unpack-")
        try:
            with tarfile.open(archive) as tar:
                try:
                    tar.extractall(staging, filter="data")
                except TypeError:  # Python < 3.11.4 has no extraction filters
                    tar.extractall(staging)
            os.chmod(os.path.join(staging, "crispasr-macos-x86_64", "crispasr"), 0o755)
            try:
                os.rename(os.path.join(staging, "crispasr-macos-x86_64"),
                          os.path.dirname(binary))
            except OSError:
                if not os.path.isfile(binary):  # not another job finishing first
                    raise
        finally:
            shutil.rmtree(staging, ignore_errors=True)
    finally:
        os.remove(archive)
    return binary


def _crispasr_json_words(data):
    """Words from CrispASR's -ojf JSON: transcription[].words[] with offsets in
    ms (t0/t1 in centiseconds as a fallback). Pure, for tests."""
    words = []
    for seg in data.get("transcription") or []:
        for w in seg.get("words") or []:
            off = w.get("offsets") or {}
            if off.get("from") is not None and off.get("to") is not None:
                start, end = off["from"] / 1000.0, off["to"] / 1000.0
            elif w.get("t0") is not None and w.get("t1") is not None:
                start, end = w["t0"] / 100.0, w["t1"] / 100.0
            else:
                continue
            words.append({"word": w.get("text", ""), "start": start, "end": end})
    return words


def _cohere_words_crispasr(backend, video_path):
    import tempfile

    binary = _crispasr_binary()
    with tempfile.TemporaryDirectory(prefix="crispasr_") as tmp:
        wav = os.path.join(tmp, "audio.wav")
        subprocess.run(
            ["ffmpeg", "-hide_banner", "-nostats", "-v", "error", "-y", "-i", video_path,
             "-vn", "-ac", "1", "-ar", "16000", wav],
            check=True,
        )
        out_base = os.path.join(tmp, "out")
        from huggingface_hub import hf_hub_download

        repo, filename = COHERE_GGUF[backend].split(":", 1)
        gguf = hf_hub_download(repo, filename)  # cached by ensure_model_downloaded
        proc = subprocess.run(
            [binary, "--backend", "cohere_v2", "-m", gguf, "-f", wav, "-l", "auto",
             "-ojf", "-of", out_base, "-np"],
            capture_output=True, text=True, errors="replace",
        )
        if proc.returncode != 0 or not os.path.isfile(out_base + ".json"):
            tail = (proc.stderr or proc.stdout or "").strip()[-400:]
            raise RuntimeError(f"CrispASR failed (exit {proc.returncode}): {tail}")
        with open(out_base + ".json", encoding="utf-8") as f:
            return _crispasr_json_words(json.load(f))


# ---------------------------------------------------------------------------
# First-use model download: shown as its own step, with a disk-space check
# ---------------------------------------------------------------------------

class ModelDownloadError(RuntimeError):
    """A model couldn't be downloaded. `failure_code` goes on the job marker."""

    def __init__(self, message, failure_code="model_download_error"):
        super().__init__(message)
        self.failure_code = failure_code


# Files each runtime loads (skips the Cohere repos' test audio and fp8 scales).
_COHERE_FILES = ["*.json", "*.jinja", "model.safetensors", "alignment_tokenizer/*"]
_FASTER_WHISPER_FILES = ["config.json", "model.bin", "tokenizer.json", "vocabulary.*"]
_MODEL_NAMES = {
    "cohere": "Cohere Transcribe 2",
    "cohere-nano": "Cohere Transcribe 2 Nano",
}
# Room to leave on top of the model itself (temp audio, the OS, the app).
_DISK_HEADROOM = 500 * 1024 * 1024


def _model_source(selected, model_size):
    """(repo, allow_patterns or None, friendly name) of the Hugging Face files
    this engine loads, or None when nothing is downloaded (Soniox)."""
    if selected in COHERE_MODELS:
        name = _MODEL_NAMES[selected]
        if _is_intel_mac():
            repo, filename = COHERE_GGUF[selected].split(":", 1)
            return repo, [filename], name
        return COHERE_MODELS[selected], _COHERE_FILES, name
    label = f"Whisper {model_size.replace('-', ' ').title().replace('V3', 'v3')}"
    if selected == "mlx-whisper":
        return MLX_MODELS[model_size], None, label
    if selected == "faster-whisper":
        try:
            from faster_whisper.utils import _MODELS
            repo = _MODELS.get(model_size)
        except Exception:
            repo = None
        if not repo:
            return None
        files = _FASTER_WHISPER_FILES
        if "large" in repo:  # only these come with this file, and need it
            files = [*files, "preprocessor_config.json"]
        return repo, files, label
    return None


def _gb(n):
    return f"{n / 1024 ** 3:.1f} GB" if n >= 1024 ** 3 else f"{max(1, round(n / 1024 ** 2))} MB"


@lru_cache(maxsize=1)
def _model_info(repo):
    """What Hugging Face says about a model. Raises when it can't be reached."""
    from huggingface_hub import HfApi
    return HfApi().model_info(repo, files_metadata=True, timeout=15)


def _remote_files(repo, patterns):
    """{file name: bytes} of the Hub files this engine needs, or None when
    the Hub can't be reached (offline)."""
    import fnmatch

    if os.getenv("HF_HUB_OFFLINE", "").lower() in ("1", "true", "yes"):
        return None
    try:
        info = _model_info(repo)
    except Exception:
        return None
    return {f.rfilename: (f.size or 0) for f in info.siblings or []
            if not patterns or any(fnmatch.fnmatch(f.rfilename, p) for p in patterns)}


def _missing_files(folder, files):
    """The subset of {name: bytes} not fully on disk in the cached folder."""
    missing = {}
    for name, size in files.items():
        path = os.path.join(folder, name) if folder else ""
        have = os.path.getsize(path) if path and os.path.isfile(path) else -1
        if have < 0 or (size and have != size) or (not size and have == 0):
            missing[name] = size
    return missing


def _free_space(path):
    import shutil

    while path and not os.path.exists(path):
        parent = os.path.dirname(path)
        if parent == path:
            break
        path = parent
    return shutil.disk_usage(path or os.path.expanduser("~")).free


def _disk_full(name, need, free, where):
    msg = (f"Not enough free disk space to download {name}: it needs about "
           f"{_gb(need)} and only {_gb(free)} is free on the drive that holds "
           f"{where}. Free up some space, or pick a smaller model such as "
           f"{' or '.join(n for n in ('Cohere Transcribe 2 Nano', 'Whisper Base', 'Whisper Tiny') if n != name)}.")
    print(f"💾 {msg}", flush=True)
    return ModelDownloadError(msg, failure_code="disk_full")


def _snapshot_complete(folder, patterns):
    """Offline best guess that a cached model folder is complete: every exact
    file name is present (config.json always), and every wildcard matches at
    least one non-empty file. Used only when the Hub can't be asked."""
    if not folder or not os.path.isdir(folder):
        return False

    def present(*globs):
        hits = [p for g in globs for p in glob.glob(os.path.join(folder, g))
                if os.path.isfile(p)]
        return bool(hits) and all(os.path.getsize(p) > 0 for p in hits)

    if patterns is None:  # MLX repos: a config plus weights
        return present("config.json") and present("*.safetensors", "*.npz")
    return present("config.json") and all(present(p) for p in patterns)


def _verified_note(folder):
    """Where the file list of a model version found complete is kept: next to
    Hugging Face's own folders for that model, so it goes when the model does."""
    return os.path.join(os.path.dirname(os.path.dirname(folder)),
                        f"openshorts-verified-{os.path.basename(folder)}.json")


def _save_verified(folder, files):
    """Remember that `folder` holds exactly `files` ({name: bytes})."""
    note = _verified_note(folder)
    tmp = f"{note}.{os.getpid()}.tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(files, f)
        os.replace(tmp, note)
    except OSError:
        pass  # only means asking Hugging Face again next time


def _verified_files(folder):
    """The {name: bytes} noted when `folder` was found complete, or None."""
    try:
        with open(_verified_note(folder), encoding="utf-8") as f:
            files = json.load(f)
        return files if isinstance(files, dict) and files else None
    except (OSError, ValueError, TypeError):
        return None


def _verified_folder(selected, model_size="base"):
    """The model's folder if an earlier check against Hugging Face found it
    complete and every file still has its size; else None. Never goes online:
    asking for each job costs a moment, and minutes where the site is blocked."""
    src = _model_source(selected, model_size)
    if src is None:
        return None
    repo, patterns, _ = src
    try:
        from huggingface_hub import snapshot_download
        folder = snapshot_download(repo, allow_patterns=patterns, local_files_only=True)
        files = _verified_files(folder)
        return folder if files and not _missing_files(folder, files) else None
    except Exception:
        return None


def _remove_abandoned_downloads(cache, repo=None):
    """Delete the partial model files of downloads that were cut off. What
    _download_large_files left of `repo` stays: that is picked up again.

    huggingface_hub gives every attempt its own <etag>.<random>.incomplete file
    and never picks one up again, so quitting the app or deleting a project
    mid-download would leave gigabytes behind each time. A running download
    holds the lock of its file: those are left alone. Never raises.
    """
    try:
        from huggingface_hub.utils import WeakFileLock
    except ImportError:
        return

    keep = "models--" + (repo or "").replace("/", "--")
    for path in glob.glob(os.path.join(glob.escape(cache), "models--*", "blobs", "*.*")):
        blobs, name = os.path.split(path)
        match = re.fullmatch(r"([^.]+)(\.[0-9a-f]{8})?\.incomplete", name)
        if not match and os.path.basename(os.path.dirname(blobs)) != keep:
            match = re.fullmatch(r"([0-9a-f]{64})(\.partial(?:\.json)?)", name)
        if not match:
            continue
        etag, unique = match.groups()
        # Older versions resume a plain <etag>.incomplete, so that one is only
        # useless once the finished file is there too.
        if not unique and not os.path.isfile(os.path.join(blobs, etag)):
            continue
        locks = os.path.join(cache, ".locks", os.path.basename(os.path.dirname(blobs)))
        try:
            os.makedirs(locks, exist_ok=True)
            with WeakFileLock(os.path.join(locks, f"{etag}.lock"), timeout=0.1):
                size = os.path.getsize(path)
                os.remove(path)
            print(f"🧹 Removed an unfinished model download ({_gb(size)}).", flush=True)
        except Exception:
            pass  # still downloading, or not ours to delete


_PART_BYTES = 8 * 1024 * 1024
_DOWNLOAD_THREADS = 4
# How long a download waits for a lost connection to come back.
_DOWNLOAD_PATIENCE = 300


class _ConnectionLost(OSError):
    """The download got some of the file, then nothing for _DOWNLOAD_PATIENCE."""


def _saved_parts(path, size):
    """The numbers of the parts of `path` that an earlier download finished."""
    try:
        with open(path + ".partial.json", encoding="utf-8") as f:
            note = json.load(f)
        if note["part_bytes"] == _PART_BYTES and os.path.getsize(path + ".partial") == size:
            return {int(n) for n in note["parts"]}
    except (OSError, ValueError, TypeError, KeyError):
        pass
    return set()


def _part_size(number, size):
    return min(_PART_BYTES, size - number * _PART_BYTES)


def _file_address(client, url, headers):
    """(address, headers) to fetch the parts from. Hugging Face sends every file
    request on to a download server and only allows so many of them, so it is
    asked once, not for each part. That address stops working after a while."""
    from urllib.parse import urljoin, urlsplit

    address = url
    for _ in range(5):
        reply = client.head(address, headers=headers)
        if not reply.is_redirect:
            if reply.status_code in (401, 403, 404):  # waiting does not help
                raise ValueError(f"HTTP {reply.status_code}")
            reply.raise_for_status()
            break
        address = urljoin(address, reply.headers["Location"])
        if urlsplit(address).netloc != urlsplit(url).netloc:
            return address, {}  # never send a login to another site
    return address, headers


def _download_in_parts(url, headers, path, size, sha256):
    """Download `url` to `path` in parts, and go on where an earlier try stopped:
    huggingface_hub starts a cut off file again from zero, gigabytes at a time."""
    import hashlib
    import time
    from concurrent.futures import ThreadPoolExecutor

    import httpx

    partial = path + ".partial"
    done = _saved_parts(path, size)
    if not done:
        with open(partial, "wb") as f:
            f.truncate(size)
    todo = [n for n in reversed(range((size + _PART_BYTES - 1) // _PART_BYTES)) if n not in done]
    lock = threading.Lock()
    stop = threading.Event()
    received = 0
    last_data = time.monotonic()
    source = None

    def fetch(client, file, number):
        nonlocal received, last_data, source
        start, length = number * _PART_BYTES, _part_size(number, size)
        have = 0
        while have < length:
            try:
                with lock:
                    if not source:
                        source = _file_address(client, url, headers)
                    current = source
                wanted = {**current[1], "Range": f"bytes={start + have}-{start + length - 1}"}
                with client.stream("GET", current[0], headers=wanted) as reply:
                    if reply.status_code >= 400:
                        with lock:
                            if source is current:
                                source = None  # perhaps too old: ask for a new one
                        reply.raise_for_status()
                    if reply.status_code != 206 or not reply.headers.get(
                            "Content-Range", "").startswith(f"bytes {start + have}-"):
                        raise ValueError(f"no partial reply (HTTP {reply.status_code})")
                    file.seek(start + have)
                    for chunk in reply.iter_raw():
                        chunk = chunk[:length - have]
                        file.write(chunk)
                        have += len(chunk)
                        with lock:
                            received += len(chunk)
                            last_data = time.monotonic()
                        if stop.is_set():
                            return
            except (httpx.TransportError, httpx.HTTPStatusError) as exc:
                # Nothing at all arrived: huggingface_hub may still find a way.
                if not received or time.monotonic() - last_data > _DOWNLOAD_PATIENCE:
                    raise _ConnectionLost(f"the connection was lost: {exc or type(exc).__name__}") from exc
                if stop.wait(5):
                    return
        file.flush()
        with lock:
            before = len(done) * 10 * _PART_BYTES // size
            done.add(number)
            with open(partial + ".json.tmp", "w", encoding="utf-8") as f:
                json.dump({"part_bytes": _PART_BYTES, "parts": sorted(done)}, f)
            os.replace(partial + ".json.tmp", partial + ".json")
            if len(done) * 10 * _PART_BYTES // size > before:
                print(f"   {_gb(min(size, len(done) * _PART_BYTES))} of {_gb(size)} downloaded.", flush=True)

    def work():
        try:
            with open(partial, "r+b") as file:
                while not stop.is_set():
                    with lock:
                        if not todo:
                            return
                        number = todo.pop()
                    fetch(client, file, number)
        except BaseException:
            stop.set()
            raise

    with httpx.Client(timeout=30) as client, \
            ThreadPoolExecutor(_DOWNLOAD_THREADS) as pool:
        workers = [pool.submit(work) for _ in range(_DOWNLOAD_THREADS)]
    for worker in workers:
        try:
            worker.result()
        except _ConnectionLost as exc:
            if received:
                raise
            raise ValueError("nothing could be downloaded") from exc

    digest = hashlib.sha256()
    with open(partial, "rb") as f:
        while chunk := f.read(1024 * 1024):
            digest.update(chunk)
    os.remove(partial + ".json")
    if digest.hexdigest() != sha256:  # such as after a power cut
        os.remove(partial)
        raise ValueError("the downloaded file is damaged")
    os.replace(partial, path)


def _large_files(repo, patterns):
    """[(url, blob path, bytes, sha256, name)] of the model's files that take long."""
    import fnmatch
    from huggingface_hub import constants, hf_hub_url

    info = _model_info(repo)
    blobs = os.path.join(constants.HF_HUB_CACHE, "models--" + repo.replace("/", "--"), "blobs")
    return [(hf_hub_url(repo, f.rfilename, revision=info.sha), os.path.join(blobs, f.lfs.sha256), f.size, f.lfs.sha256, f.rfilename)
            for f in info.siblings or []
            if f.lfs and f.size and f.size > _PART_BYTES
            and (not patterns or any(fnmatch.fnmatch(f.rfilename, p) for p in patterns))]


def _put_in_model_folder(blob, target):
    """List a downloaded file in the model's folder like huggingface_hub does:
    as a link, or by moving it where links are not allowed (most Windows
    computers), because a copy would take the space twice."""
    from huggingface_hub import constants

    os.makedirs(os.path.dirname(target), exist_ok=True)
    if not getattr(constants, "HF_HUB_DISABLE_SYMLINKS", False):
        try:
            if os.path.lexists(target):
                os.remove(target)
            os.symlink(os.path.relpath(blob, os.path.dirname(target)), target)
            return
        except OSError:
            pass
    os.replace(blob, target)


def _download_large_files(repo, large):
    """Put the big files where huggingface_hub keeps them and looks for them."""
    from huggingface_hub import constants
    from huggingface_hub.utils import WeakFileLock, build_hf_headers

    locks = os.path.join(constants.HF_HUB_CACHE, ".locks", "models--" + repo.replace("/", "--"))
    os.makedirs(locks, exist_ok=True)
    revision = _model_info(repo).sha
    for url, path, size, sha256, name in large:
        target = os.path.join(os.path.dirname(os.path.dirname(path)), "snapshots", revision, *name.split("/"))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        # The lock huggingface_hub takes: two jobs never write the same file.
        with WeakFileLock(os.path.join(locks, f"{sha256}.lock")):
            if os.path.isfile(target) and os.path.getsize(target) == size:
                continue
            if not os.path.exists(path):
                _download_in_parts(url, build_hf_headers(), path, size, sha256)
            _put_in_model_folder(path, target)


def ensure_model_downloaded(selected, model_size="base"):
    """Download the engine's model files before transcribing, if they aren't
    on disk yet. Prints OPENSHORTS_MODEL_DOWNLOAD markers so the progress
    checklist shows a "Downloading transcription model" step only on first
    use, checks free space first, and turns a full disk into a clear error."""
    import errno

    src = _model_source(selected, model_size)
    if src is None:
        return
    if _verified_folder(selected, model_size):
        return
    repo, patterns, name = src
    try:
        from huggingface_hub import constants, snapshot_download
    except ImportError:
        return  # the engine's own loader will report what's missing
    _remove_abandoned_downloads(constants.HF_HUB_CACHE, repo)
    try:
        folder = snapshot_download(repo, allow_patterns=patterns, local_files_only=True)
    except Exception:
        folder = None
    # Offline, the sizes noted earlier still tell a damaged file from a good one.
    files = _remote_files(repo, patterns) or _verified_files(folder)
    if files is None:  # offline: judge from what's on disk
        if _snapshot_complete(folder, patterns):
            if selected not in COHERE_MODELS:  # Whisper's file list is known, so this is certain
                _save_verified(folder, {
                    f: os.path.getsize(os.path.join(folder, f)) for f in os.listdir(folder)
                    if os.path.isfile(os.path.join(folder, f))})
            return
        need = None
    else:
        # Compare against the exact file list, and budget only for what's
        # still missing (a retry after an interrupted download needs less).
        missing = _missing_files(folder, files)
        if not missing:
            _save_verified(folder, files)
            return  # already downloaded
        need = sum(missing.values()) or None

    cache = constants.HF_HUB_CACHE
    large = []
    if files:
        try:
            large = _large_files(repo, patterns)
        except Exception:
            pass  # huggingface_hub downloads them then
    saved = sum(_part_size(n, size) for _, path, size, _, _ in large for n in _saved_parts(path, size))
    if need and saved:
        need = max(1, need - saved)
        print(f"⏩ Going on with the earlier download: {_gb(saved)} is already here.", flush=True)
    print("📍 OPENSHORTS_MODEL_DOWNLOAD:start", flush=True)
    free = _free_space(cache)
    if need and free < need + _DISK_HEADROOM:
        raise _disk_full(name, need + _DISK_HEADROOM, free, cache)
    print(f"⬇️  Downloading {name}" + (f" ({_gb(need)})" if need else "")
          + " — first use only, it stays on this computer.", flush=True)
    try:
        if large:
            # Small files first: that asks Hugging Face for the file list, which
            # it can refuse. Better now than when everything else is here.
            folder = snapshot_download(repo, allow_patterns=patterns, ignore_patterns=[f[4] for f in large])
            try:
                _download_large_files(repo, large)
            except Exception as exc:
                if isinstance(exc, _ConnectionLost) or getattr(exc, "errno", None) == errno.ENOSPC:
                    raise
                print(f"   Downloading in the usual way instead ({exc}).", flush=True)
        if not large or _missing_files(folder, files):
            folder = snapshot_download(repo, allow_patterns=patterns)
        if files and not _missing_files(folder, files):
            _save_verified(folder, files)
        _remove_abandoned_downloads(cache)
    except OSError as exc:
        if exc.errno == errno.ENOSPC:
            raise _disk_full(name, need or 0, _free_space(cache), cache) from exc
        raise ModelDownloadError(
            f"Couldn't download {name} ({exc}). Check your internet connection and try again.") from exc
    except Exception as exc:
        raise ModelDownloadError(
            f"Couldn't download {name} ({exc}). Check your internet connection and try again.") from exc
    print(f"✅ {name} downloaded.", flush=True)
    print("📍 OPENSHORTS_MODEL_DOWNLOAD:done", flush=True)


def _transcribe_cohere(video_path, backend="cohere"):
    """Transcribe locally with Cohere Transcribe 2 (full or Nano). The weights
    download from Hugging Face on first use (~4 GB full, ~1 GB Nano), like
    Whisper's. Raises if the model can't run (no silent Whisper fallback, so
    the user knows which engine produced the transcript)."""
    repo = COHERE_MODELS[backend]

    def progress(ws):
        print(f"   [{ws[0]['start']:.2f}s -> {ws[-1]['end']:.2f}s] "
              + " ".join(str(w.get("word", "")).strip() for w in ws)[:200])

    words = None
    if _is_intel_mac():
        print(f"🎙️  Transcribing with Cohere '{repo}' (CrispASR, Intel Mac)...")
        words = _cohere_words_crispasr(backend, video_path)
        runtime = "crispasr"
    else:
        audio = _load_audio_16k(video_path)
        if _is_apple_silicon() and importlib.util.find_spec("mlx_audio"):
            print(f"🎙️  Transcribing with Cohere '{repo}' (MLX)...")
            try:
                words = _cohere_words_mlx(repo, audio, on_progress=progress)
                runtime = "mlx"
            except Exception as exc:
                print(f"⚠️  Cohere on MLX failed ({exc}); retrying with PyTorch.")
    if words is None:
        print(f"🎙️  Transcribing with Cohere '{repo}' (PyTorch)...")
        try:
            words = _cohere_words_torch(_verified_folder(backend) or repo, audio, on_progress=progress)
        except ImportError as exc:
            raise RuntimeError(
                "Cohere Transcribe 2 needs transformers>=5.27 and torchaudio. "
                "Run: pip install -r requirements.txt"
            ) from exc
        runtime = "torch"

    result = _cohere_words_to_transcript(words, f"cohere:{repo.split('/')[-1]}:{runtime}")
    if not result["segments"]:
        error = RuntimeError("Cohere Transcribe 2 heard no speech in this audio.")
        error.failure_code = "no_speech"
        raise error
    print(f"   {len(words)} words in {len(result['segments'])} segment(s)")
    return result


# Silence detection tuned to the editor's pause thresholds: gaps >= ~180ms show
# as pause chips, >= 400ms are cuttable. Detect a little below 180ms so a real
# pause is never missed; the frontend thresholds do the final filtering.
SILENCE_NOISE_DB = -30
SILENCE_MIN_S = 0.15


def detect_silences(video_path, noise_db=SILENCE_NOISE_DB, min_silence=SILENCE_MIN_S):
    """Silence intervals [(start_s, end_s)] from ffmpeg's silencedetect filter."""
    # -vn: silencedetect only needs the audio stream; decoding video here was
    # ~20x slower for no reason.
    cmd = [
        "ffmpeg", "-hide_banner", "-nostats", "-vn", "-i", video_path,
        "-af", f"silencedetect=noise={noise_db}dB:d={min_silence}",
        "-f", "null", "-",
    ]
    # errors="replace": ffmpeg stderr can carry non-UTF8 bytes (paths/metadata),
    # which would otherwise raise on non-UTF8 default encodings (e.g. Windows).
    proc = subprocess.run(cmd, capture_output=True, text=True, errors="replace")
    silences = []
    start = None
    for line in proc.stderr.splitlines():
        if "silence_start:" in line:
            try:
                start = float(line.split("silence_start:")[1].split()[0])
            except (ValueError, IndexError):
                start = None
        elif "silence_end:" in line and start is not None:
            try:
                end = float(line.split("silence_end:")[1].split("|")[0].split()[0])
                if end > start:
                    silences.append((start, end))
            except (ValueError, IndexError):
                pass
            start = None
    return silences


# Silero's speech probability below this counts as "surely silent": soft speech
# the normal 0.5 threshold misses still scores above it, real pauses don't.
SURE_SILENCE_THRESHOLD = 0.2


def detect_speech_gaps(video_path, min_silence=SILENCE_MIN_S, with_sure=False, audio=None):
    """Silence intervals [(start_s, end_s)] from the Silero voice detector that
    ships with faster-whisper. Unlike silencedetect it listens for a voice, not
    for quiet, so pauses under music, room noise or hum are still found.
    with_sure=True also returns the stricter "surely silent" intervals."""
    from faster_whisper.audio import decode_audio
    from faster_whisper.vad import VadOptions, get_speech_timestamps

    sr = 16000
    if audio is None:
        audio = decode_audio(video_path, sampling_rate=sr)

    def gaps(**opts):
        speech = get_speech_timestamps(audio, VadOptions(
            min_silence_duration_ms=int(min_silence * 1000),
            # No padding: it shrinks every gap (default 400ms hides short
            # pauses), and the editor already keeps a margin when it cuts.
            speech_pad_ms=0,
            **opts,
        ))
        edges = [0] + [x for s in speech for x in (s["start"], s["end"])] + [len(audio)]
        return [
            (s / sr, e / sr)
            for s, e in zip(edges[::2], edges[1::2])
            if (e - s) / sr >= min_silence
        ]

    silences = gaps()
    if not with_sure:
        return silences
    soft, quiet = detect_quiet_levels(audio, sr, min_silence)
    return silences, _merge_ranges([*gaps(threshold=SURE_SILENCE_THRESHOLD), *quiet]), soft


# Level-based quiet, measured against each recording's own background (idea
# from Scarlet's gap-sound.ts, MIT). Levels are read on 20 ms buckets.
LEVEL_STEP_S = 0.02
# A breath, lip smack or soft cough sits about 30 dB under the voice; a real
# (soft) word ending rarely drops 20 dB under the speaker's usual level.
SOFT_UNDER_SPEECH_DB = 20
# Never call anything more than this above the room "quiet".
SOFT_ABOVE_FLOOR_DB = 25
# "Room tone": within this of the room floor, nothing is being said.
QUIET_ABOVE_FLOOR_DB = 6
# Speech must sit at least this far above the room, or the room is too noisy
# to tell a breath from a word by level alone (then only Silero decides).
MIN_ROOM_SNR_DB = 12
# A blip this short between quiet stretches is a lip tick, not a word.
TICK_S = 0.04


def _merge_ranges(ranges):
    out = []
    for s, e in sorted(ranges):
        if out and s <= out[-1][1]:
            out[-1] = (out[-1][0], max(out[-1][1], e))
        else:
            out.append((s, e))
    return out


def _runs(mask, step, min_len, bridge=0.0):
    """[(start_s, end_s)] of True runs in mask, joining runs split by a False
    blip of at most `bridge` seconds, keeping runs of at least min_len."""
    runs, start = [], None
    for i, on in enumerate(mask):
        if on and start is None:
            start = i
        elif not on and start is not None:
            runs.append((start * step, i * step))
            start = None
    if start is not None:
        runs.append((start * step, len(mask) * step))
    joined = []
    for s, e in runs:
        if joined and s - joined[-1][1] <= bridge + 1e-9:
            joined[-1] = (joined[-1][0], e)
        else:
            joined.append((s, e))
    return [(round(s, 3), round(e, 3)) for s, e in joined if e - s >= min_len - 1e-9]


def detect_quiet_levels(audio, sr=16000, min_silence=SILENCE_MIN_S):
    """Quiet measured by loudness against this recording's own room floor.

    Returns (soft, quiet): `soft` holds stretches well under the speaker's usual
    level (breaths, lip smacks, room tone, with lip ticks bridged), `quiet` only
    stretches at room level. A voice detector hears a breath as voice, which
    split or hid pauses; these let the pause pass see through them. Both are
    empty when the room is too noisy to judge by level.
    """
    import numpy as np

    hop = int(sr * LEVEL_STEP_S)
    n = len(audio) // hop
    if n < 10:
        return [], []
    frames = np.asarray(audio[: n * hop], dtype=np.float32).reshape(n, hop)
    db = 20 * np.log10(np.sqrt(np.mean(frames * frames, axis=1)) + 1e-5)
    floor_db = max(float(np.percentile(db, 2)), -80.0)
    # The speaker's usual level: the median of buckets clearly above the room.
    loud = db[db > floor_db + MIN_ROOM_SNR_DB]
    if len(loud) < n * 0.1:
        return [], []
    speech_db = float(np.median(loud))
    if speech_db - floor_db < MIN_ROOM_SNR_DB + SOFT_UNDER_SPEECH_DB / 2:
        return [], []
    soft_ceiling = min(speech_db - SOFT_UNDER_SPEECH_DB, floor_db + SOFT_ABOVE_FLOOR_DB)
    quiet_ceiling = min(floor_db + QUIET_ABOVE_FLOOR_DB, soft_ceiling)
    soft = _runs(db <= soft_ceiling, LEVEL_STEP_S, min_silence, bridge=TICK_S)
    quiet = _runs(db <= quiet_ceiling, LEVEL_STEP_S, min_silence)
    return soft, quiet


# Two words closer than this count as "touching": Whisper's alignment artifact.
GAPLESS_S = 0.02


def _range_finder(ranges):
    """near(lo, hi) -> the ranges touching [lo, hi]. `ranges` is sorted, disjoint."""
    starts, ends = [r[0] for r in ranges], [r[1] for r in ranges]
    return lambda lo, hi: ranges[bisect_left(ends, lo):bisect_right(starts, hi)]


def _apply_silence_gaps(segments, silences, sure_silences=(), soft_silences=()):
    """Line the gap between each pair of words up with the silence the audio
    actually has there. Mutates word start/end in place; times in seconds.

    The transcript and the voice detector each make one kind of mistake, so a
    pause is only cut where BOTH agree nobody is talking:

    - The voice detector misses soft speech (quiet onsets, trailing-off words,
      an off-mic "yeah"). It must not move a word edge the transcript already
      knows, or the pause cut eats real speech. So when the transcript has its
      own gap (Soniox, often faster-whisper), the gap is only shrunk to the part
      the detector also hears as silent, never widened into the words.
    - Whisper word alignment often makes words touch (end == next start), and a
      transcript gap can hold speech it skipped. Touching words get the silence
      the detector hears between their midpoints (each keeps at least its first
      / last half), and a transcript gap with no silence in it is closed.
    - Whisper also pads word edges into pauses. Where even a much more
      sensitive pass (sure_silences) hears nothing, a word edge may be pulled
      back into the pause, again never past the word's midpoint.
    - Breaths, lip smacks and ticks make the voice detector hear "voice" in
      the middle of a pause. Inside a real transcript gap, stretches far under
      the speaker's level (soft_silences) count as pause too. Touching words
      don't get this: the dip between two words said in one breath is quiet.

    The silence lists are sorted and don't overlap, so each pair only looks at
    the few silences around it (bisect): a 3 h recording has ~30k words and
    ~5k silences, and scanning them all for every word took ~20 s.
    """
    words = [
        w
        for seg in segments
        for w in seg.get("words", [])
        if isinstance(w.get("start"), (int, float)) and isinstance(w.get("end"), (int, float))
    ]
    if len(words) < 2:
        return
    # Each word's transcribed middle, taken before any pair moves an edge: a
    # pulled-back edge must never pass it.
    mids = [(w["start"] + w["end"]) / 2 for w in words]
    with_soft = _merge_ranges([*silences, *soft_silences]) if soft_silences else silences
    near_soft, near_all = _range_finder(with_soft), _range_finder(silences)
    near_sure = _range_finder(sure_silences)
    for i, (a, b) in enumerate(zip(words, words[1:])):
        if b["start"] - a["end"] > GAPLESS_S:
            lo, hi = a["end"], b["start"]
            pool = near_soft(lo, hi)
        else:
            lo, hi = (a["start"] + a["end"]) / 2, (b["start"] + b["end"]) / 2
            pool = near_all(lo, hi)
        best = None
        for s, e in pool:
            s, e = max(s, lo), min(e, hi)
            if e > s and (best is None or e - s > best[1] - best[0]):
                best = (s, e)
        if best is None:
            # Nothing silent between them: close the gap so no cut lands here.
            best = (max(a["end"], b["start"]),) * 2
        end, start = best
        # Growing a filler would make "remove fillers" delete the extra speech
        # too, so let the other word cover it (no gap, so no pause cut either).
        if end > a["end"] and _is_filler(a):
            end, start = a["end"], (a["end"] if not _is_filler(b) else b["start"])
        elif start < b["start"] and _is_filler(b):
            end, start = (b["start"] if not _is_filler(a) else a["end"]), b["start"]
        a["end"], b["start"] = end, start
        if start - end > GAPLESS_S:
            for s, e in near_sure(min(a["end"], mids[i]) - GAPLESS_S,
                                  max(b["start"], mids[i + 1]) + GAPLESS_S):
                if s < a["end"] <= e + GAPLESS_S:
                    a["end"] = max(s, mids[i])
                if s - GAPLESS_S <= b["start"] < e:
                    b["start"] = min(e, mids[i + 1])


# Single-word fillers from the editor's FILLER_WORDS (speechCleanup.js).
_FILLERS = {"um", "uh", "uhh", "umm", "er", "ah", "hmm", "like", "so",
            "basically", "actually", "literally", "right"}


# Engines the Whisper worker doesn't serve: they run inline in the job.
INLINE_BACKENDS = {"soniox", *COHERE_MODELS}


def _is_filler(word):
    return re.sub(r"[^\w']", "", str(word.get("word", "")).lower()) in _FILLERS


def transcribe(video_path, model_size="base", exact_times=True):
    """exact_times=False leaves out the slow exact word timing;
    refine_word_times() can then do it later for just the parts used."""
    model = WHISPER_ALIASES.get(model_size, model_size)
    selected = resolve_backend()
    # First use: fetch the model here, in the job's own process, so the
    # download shows as its own step and a full disk gives a clear error.
    try:
        ensure_model_downloaded(selected, model)
    except ModelDownloadError as exc:
        if selected != "mlx-whisper":
            raise
        # MLX is optional: if its model can't be fetched, Faster-Whisper
        # (its own files, maybe already on disk) still can run the job.
        print(f"\u26a0\ufe0f  MLX Whisper model unavailable ({exc}); falling back to Faster-Whisper.")
        selected = "faster-whisper"
        ensure_model_downloaded(selected, model)

    # Fast path: ship the job to the persistent worker when one\'s running.
    # The worker keeps the Whisper model loaded across all callers in this
    # process lifetime, so we pay the model-load cost ONCE per app boot
    # instead of once per video. Falls through to the inline path below on
    # any failure but a timeout, so dev workflows (no FastAPI, no worker) keep working.
    worker = get_worker_client()
    if worker is not None and selected not in INLINE_BACKENDS:
        try:
            result = worker.request(video_path, model, selected, on_progress=print)
        except WorkerTimeout:
            raise
        except Exception as exc:
            print(
                f"\u26a0\ufe0f  Whisper worker call failed ({exc}); "
                f"falling back to inline transcription."
            )
        else:
            _finish_word_times(video_path, result, exact_times)
            return result

    result = None
    if selected == "soniox":
        # No silent fallback: if the user picked Soniox, surface its errors.
        result = _transcribe_soniox(video_path)
    if selected in COHERE_MODELS:
        result = _transcribe_cohere(video_path, selected)
    if selected == "mlx-whisper":
        try:
            result = _transcribe_mlx_whisper(video_path, model)
        except Exception as exc:
            # ponytail: MLX is optional; faster-whisper remains the portable path.
            print(f"\u26a0\ufe0f  MLX Whisper failed ({exc}); falling back to Faster-Whisper.")
    if result is None:
        result = _transcribe_faster_whisper(video_path, model)

    _finish_word_times(video_path, result, exact_times)
    return result


def _finish_word_times(video_path, result, exact_times):
    import word_align

    if exact_times or not word_align.enabled() or not word_align.is_english(result):
        _align_word_times(video_path, result)
        _recover_silence_gaps(video_path, result)
        return
    # Keep what refine_word_times() needs to give any part the same times a
    # full pass would have: the untouched times, the speech level, the pauses.
    global _rough_audio
    rough = {"times": [x for w in _timed_words(result) for x in (w["start"], w["end"])]}
    try:
        from faster_whisper.audio import decode_audio

        audio = decode_audio(video_path, sampling_rate=word_align.SAMPLE_RATE)
        rough["level"] = word_align.speech_level(audio)
        # It was 16-bit before decoding, so this loses nothing.
        _rough_audio = (video_path, (audio * 32768).astype("int16"))
    except Exception as exc:
        print(f"⚠️  Exact word timing skipped: {exc}")
        rough, audio = None, None
    gaps = _recover_silence_gaps(video_path, result, audio)
    if rough:
        result["rough_times"] = _pack({**rough, "gaps": gaps})


def _pack(facts):
    """As short text, so it adds a few percent to a project file, not a third."""
    return base64.b64encode(zlib.compress(json.dumps(facts).encode(), 9)).decode()


def _unpack(text):
    return json.loads(zlib.decompress(base64.b64decode(text)))


# (video path, 16 kHz samples) of the recording just transcribed, until its
# chosen parts are refined, so the job does not decode it again.
_rough_audio = None

# Words this close to a range are refined with it: the editor can pull a clip
# out by 3 s.
REFINE_PAD_S = 4.0


def _timed_words(transcript):
    return [w for seg in transcript.get("segments") or [] for w in seg.get("words") or []
            if isinstance(w.get("start"), (int, float)) and isinstance(w.get("end"), (int, float))]


def _near(word, ranges):
    return any(word["end"] > s - REFINE_PAD_S and word["start"] < e + REFINE_PAD_S for s, e in ranges)


def refine_word_times(video_path, transcript, ranges):
    """Exact word timing for only these [(start, end)] seconds of a transcript
    made with exact_times=False (in place; the rest is left alone). It aligns
    the same windows a full pass would use, so the times come out the same.
    Best-effort: on failure words keep the transcriber's times."""
    global _rough_audio
    kept, _rough_audio = _rough_audio, None
    words = _timed_words(transcript)
    if not transcript.get("rough_times") or not ranges:
        return
    import numpy as np
    import word_align

    try:
        rough = _unpack(transcript["rough_times"])
        times = rough["times"]
        if len(times) != 2 * len(words):
            return
        raw = [{"word": w.get("word", ""), "start": s, "end": e}
               for w, s, e in zip(words, times[::2], times[1::2])]
        groups = []  # neighbouring windows go together, so audio is read once
        for run in word_align._windows(raw):
            if not any(_near(raw[k], ranges) or _near(words[k], ranges) for k in run):
                continue
            if groups and groups[-1][-1][-1] + 1 == run[0]:
                groups[-1].append(run)
            else:
                groups.append([run])
        if not groups:
            return
        print("   🎯 Lining up the words of the chosen parts with the audio...", flush=True)
        for runs in groups:
            # One word more on each side: a window never reads into a neighbour.
            first, last = max(0, runs[0][0] - 1), runs[-1][-1] + 2
            # Whole seconds keep the 20 ms steps where a full pass has them.
            lo, hi = max(0, int(raw[runs[0][0]]["start"]) - 1), int(raw[runs[-1][-1]]["end"]) + 2
            if kept and kept[0] == video_path:
                audio = kept[1][lo * word_align.SAMPLE_RATE:hi * word_align.SAMPLE_RATE] / np.float32(32768)
            else:
                audio = _read_audio(video_path, lo, hi)
            part = [dict(w) for w in raw[first:last]]
            word_align.align_segments([{"words": part}], audio, level=rough["level"], offset=lo,
                                      runs=[[k - first for k in run] for run in runs])
            if rough["gaps"]:
                a, b = part[0]["start"], part[-1]["end"]
                _apply_silence_gaps([{"words": part}], *(
                    [g for g in gaps if g[1] > a and g[0] < b] for gaps in rough["gaps"]))
            for k in range(runs[0][0], runs[-1][-1] + 1):
                words[k]["start"], words[k]["end"] = part[k - first]["start"], part[k - first]["end"]
        _untangle(words)
    except Exception as exc:
        print(f"⚠️  Exact word timing skipped: {exc}")
    finally:
        word_align.unload()  # 380 MB: what follows is video work


# The AI is asked to start a clip 0.2-0.4 s before a word and end it 0.2-0.4 s
# after one; this is that range with some slack.
LEAD_S = (0.05, 0.55)
SENTENCE_END = (".", "?", "!", "\u2026")


def refine_ranges(video_path, transcript, ranges):
    """refine_word_times(), then the ranges moved so they are what the same
    choice would have been with exact times from the start. A time keeps its
    distance to the word it was chosen for; one near no word stays in its place
    between its neighbours. Ranges come back unchanged when the transcript was
    already exact."""
    if not transcript.get("rough_times"):
        return ranges
    import numpy as np

    words = _timed_words(transcript)
    before = [(w["start"], w["end"]) for w in words]
    refine_word_times(video_path, transcript, ranges)
    after = [(w["start"], w["end"]) for w in words]
    ends_sentence = [str(w.get("word", "")).rstrip(" \"'\u201d\u2019)").endswith(SENTENCE_END) for w in words]

    def follow(t, side):
        sign = -1 if side else 1  # a start comes before its word, an end after it
        best = None
        for i, times in enumerate(before):
            # The AI is shown times rounded to 0.01 s.
            lead = round(sign * (round(times[side], 2) - round(t, 2)), 2)
            if lead and not LEAD_S[0] <= lead <= LEAD_S[1]:
                continue
            boundary = i == len(words) - 1 or ends_sentence[i] if side else i == 0 or ends_sentence[i - 1]
            # Clips are chosen as whole sentences, then on a word, then with an
            # even lead such as 0.3. Where words touch, a start takes the later.
            rank = (not boundary, lead != 0, round(lead * 100) % 10 != 0, abs(lead - 0.3), -sign * i)
            if best is None or rank < best[0]:
                best = (rank, i)
        if best:
            i = best[1]
            return t + round(after[i][side], 2) - round(before[i][side], 2)
        old, new = (np.maximum.accumulate([0.0, *(x for w in times for x in w)]) for times in (before, after))
        if t > old[-1]:  # past the last word nothing moves
            return t
        # Read backwards, an end follows the earlier of two words that touch.
        return -np.interp(-t, -old[::-1], -new[::-1]) if side else np.interp(t, old, new)

    moved = []
    for start, end in ranges:
        s, e = max(0.0, round(float(follow(start, 0)), 3)), round(float(follow(end, 1)), 3)
        moved.append((s, e) if e > s else (start, end))
    return moved


def _read_audio(video_path, start, end):
    import numpy as np

    cut = subprocess.run(
        ["ffmpeg", "-loglevel", "error", "-ss", str(start), "-t", str(end - start), "-i", video_path,
         "-vn", "-ac", "1", "-ar", "16000", "-f", "s16le", "-"],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if cut.returncode != 0 or not cut.stdout:
        raise RuntimeError("the audio could not be read")
    return np.frombuffer(cut.stdout, dtype=np.int16) / np.float32(32768)


def copy_word_times(source, target, ranges):
    """Carry refined word times over to another copy of the same transcript."""
    if not source.get("rough_times"):
        return
    src, dst = _timed_words(source), _timed_words(target)
    if [w.get("word") for w in src] != [w.get("word") for w in dst]:
        return
    for a, b in zip(src, dst):
        if _near(a, ranges):
            b["start"], b["end"] = a["start"], a["end"]
    _untangle(dst)


def _untangle(words):
    """A refined word may now overlap an untouched neighbour: meet halfway."""
    for a, b in zip(words, words[1:]):
        if b["start"] < a["end"]:
            mid = round((a["end"] + b["start"]) / 2, 3)
            a["end"], b["start"] = max(a["start"], mid), min(b["end"], mid)


def _align_word_times(video_path, result):
    """Line each word up with the audio (word_align.py) so its start and end
    are exact, before the silence pass reads the gaps between words. English
    only; best-effort: never fail transcription over this."""
    try:
        import word_align

        if not word_align.enabled() or not word_align.is_english(result):
            return
        from faster_whisper.audio import decode_audio

        audio = decode_audio(video_path, sampling_rate=word_align.SAMPLE_RATE)
        print("   🎯 Lining words up with the audio for exact timing...", flush=True)
        moved = word_align.align_segments(result["segments"], audio)
        print(f"   🎯 Exact word timing: {moved} word(s) lined up with the audio.")
    except Exception as exc:
        print(f"⚠️  Exact word timing skipped: {exc}")


def _recover_silence_gaps(video_path, result, audio=None):
    """Recover real word gaps from the audio so pause/silence editing works
    regardless of backend. Best-effort: never fail transcription over this.
    Returns the silences it used, or None. `audio` is the 16 kHz sound when the
    caller already has it."""
    if not _silence_gaps_enabled():
        return
    try:
        try:
            silences, sure, soft = detect_speech_gaps(video_path, with_sure=True, audio=audio)
        except Exception as exc:
            print(f"⚠️  Voice detector unavailable ({exc}); using volume-based silence detection.")
            silences, sure, soft = detect_silences(video_path), (), ()
        if silences or soft:
            _apply_silence_gaps(result["segments"], silences, sure, soft)
            print(f"   \U0001f507 Recovered {len(silences)} silence gap(s) in word timings.")
            return silences, sure, soft
    except Exception as exc:
        print(f"\u26a0\ufe0f  Silence-gap pass skipped: {exc}")
