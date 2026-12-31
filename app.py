import os
import errno
import ssl
import tempfile
from contextlib import suppress
from fastapi.routing import APIRoute
import uuid
import subprocess
import threading
from concurrent.futures import ThreadPoolExecutor
import json
import shutil
import glob
import hmac
import re
import signal
import time
import asyncio
import sys
import queue as _queue
from datetime import datetime, timedelta
from dotenv import load_dotenv
from typing import Dict, List, Literal, Optional
from urllib.parse import quote, unquote, urlparse
from contextlib import asynccontextmanager
from http.cookiejar import CookieJar, DefaultCookiePolicy

import httpx
from fastapi import FastAPI, UploadFile, File, Form, Body, HTTPException, Request, Header, BackgroundTasks, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from ffmpeg_utils import RUN_LOCK_FILE, ffprobe_json, lock_folder, media_duration, sound_peaks
import transcription
from transcription import WHISPER_ALIASES, WHISPER_MODELS
import failures
import llm
import translate as translate_mod
import chatgpt_auth
import keep_awake

try:
    import keyring
except ImportError:  # Optional until the app environment is upgraded.
    keyring = None

load_dotenv()

# Windows pipes default to the system code page, where printing an emoji raises.
# The env var covers every child process; this process has already started.
os.environ.setdefault("PYTHONUTF8", "1")
for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        _stream.reconfigure(encoding="utf-8", errors="replace")

# Constants
# Overridable so the app can run inside a read-only packaged bundle (e.g. a
# desktop app) where "uploads"/"output" relative to cwd wouldn't be writable.
UPLOAD_DIR = os.getenv("OPENSHORTS_UPLOAD_DIR") or "uploads"
OUTPUT_DIR = os.getenv("OPENSHORTS_OUTPUT_DIR") or "output"
os.makedirs(UPLOAD_DIR, exist_ok=True)
os.makedirs(OUTPUT_DIR, exist_ok=True)

# Configuration
# One job at a time by default — safe for laptops. Set higher (e.g. 4-5) on
# servers with plenty of RAM/cores; each job is a full main.py subprocess.
JOB_POLL_SECONDS = 2.0  # how often run_job checks on a running job
MAX_CONCURRENT_JOBS = int(os.environ.get("MAX_CONCURRENT_JOBS", "1"))
MAX_FILE_SIZE_MB = 2048  # for uploads; the desktop app takes files of any size
# Set by the desktop app at every launch; empty (= no path hand-over) elsewhere.
# Popped so the job processes we start don't inherit it.
LOCAL_FILE_SECRET = os.environ.pop("OPENSHORTS_LOCAL_FILE_SECRET", "")
local_files: Dict[str, str] = {}  # one-time token -> our copy in UPLOAD_DIR
# Output projects are kept until the user deletes them by default. Set
# JOB_RETENTION_SECONDS > 0 to auto-purge finished projects older than that many
# seconds (0 / unset = permanent). Raw uploads are transient inputs and still get
# cleaned on their own (shorter) TTL.
JOB_RETENTION_SECONDS = int(os.environ.get("JOB_RETENTION_SECONDS", "0"))
UPLOAD_RETENTION_SECONDS = int(os.environ.get("UPLOAD_RETENTION_SECONDS", "3600"))
# Keep saved thumbnails from older versions safe during project cleanup.
RESERVED_OUTPUT_DIRS = {"thumbnails"}
DISABLE_YOUTUBE_URL = os.environ.get("DISABLE_YOUTUBE_URL", "false").lower() in ("1", "true", "yes")
YOUTUBE_COOKIES_FILE = os.environ.get("YOUTUBE_COOKIES_FILE")
MCP_KEYRING_SERVICE = os.environ.get("OPENOPUSCLIPS_KEYRING_SERVICE", "openopusclips")
MCP_KEYRING_USERNAME = "gemini"

# The worker subprocess emits these markers on stdout. Keep the protocol small
# and allowlisted: PostHog receives the stage/code/provider/model, while raw
# stderr remains in the job log for local debugging and is never promoted to
# analytics. Provider/model are optional so older workers remain compatible.
PIPELINE_STAGES = frozenset({
    "download", "transcribe", "analyze", "translate", "extract", "reframe", "finalize",
})
PIPELINE_FAILURE_CODES = frozenset({
    "input_missing", "download_error", "transcription_error",
    "disk_full", "model_download_error",
    "provider_missing_credentials", "provider_request_error",
    "provider_invalid_json", "provider_invalid_response",
    "provider_rate_limited", "provider_timeout", "provider_error",
    "provider_busy", "provider_offline", "provider_bad_key", "provider_no_credits",
    "provider_usage_limit", "provider_model_missing", "provider_too_long",
    "download_offline", "download_blocked", "video_unavailable",
    "no_speech", "soniox_bad_key", "soniox_no_credits", "transcription_offline", "app_closed",
    "clip_processing_error",
    "source_unreadable", "reframe_error", "ffmpeg_cut_error",
    "ffmpeg_reframe_error", "ffmpeg_concat_error", "ffmpeg_merge_error",
    "metadata_missing", "youtube_auth_required", "process_exit",
    "backend_execution_error", "no_speaker", "video_too_long", "unknown",
})
_PIPELINE_PROVIDER_VALUE = r"[A-Za-z0-9][A-Za-z0-9._/-]{0,63}"
_PIPELINE_MODEL_VALUE = r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}"
_PIPELINE_STAGE_NAMES = "|".join(sorted(PIPELINE_STAGES))
_PIPELINE_STAGE_RE = re.compile(
    rf"(?:📍\s*)?OPENSHORTS_STAGE:({_PIPELINE_STAGE_NAMES}):(start|done)\s*$"
)
_PIPELINE_FAILURE_RE = re.compile(
    rf"(?:📍\s*)?OPENSHORTS_FAILURE:({_PIPELINE_STAGE_NAMES}):([a-z0-9_]+)"
    rf"(?::({_PIPELINE_PROVIDER_VALUE})(?::({_PIPELINE_MODEL_VALUE}))?)?\s*$"
)


def _parse_pipeline_diagnostic(line):
    """Return a structured stage/failure marker, ignoring ordinary log text."""
    text = str(line or "").strip()
    failure = _PIPELINE_FAILURE_RE.fullmatch(text)
    if failure:
        stage, code, provider, model = failure.groups()
        if code in PIPELINE_FAILURE_CODES:
            diagnostic = {"kind": "failure", "stage": stage, "code": code}
            if provider:
                diagnostic["provider"] = provider
            if model:
                diagnostic["model"] = model
            return diagnostic
        return None

    stage = _PIPELINE_STAGE_RE.fullmatch(text)
    if stage:
        name, state = stage.groups()
        return {"kind": "stage", "stage": name, "state": state}
    return None


def _record_pipeline_diagnostic(job, line):
    """Update in-memory job diagnostics from one trusted marker line."""
    diagnostic = _parse_pipeline_diagnostic(line)
    if diagnostic is None:
        return

    if diagnostic["kind"] == "stage":
        stage = diagnostic["stage"]
        if diagnostic["state"] == "start":
            job["current_stage"] = stage
            job["last_started_stage"] = stage
        elif job.get("current_stage") == stage:
            job["current_stage"] = None
        return

    job["failure_stage"] = diagnostic["stage"]
    job["failure_code"] = diagnostic["code"]
    job["failure_provider"] = diagnostic.get("provider")
    job["failure_model"] = diagnostic.get("model")


def _set_job_failure(job, stage=None, code=None, exit_code=None):
    """Finalize a job's safe diagnostic fields without retaining raw errors."""
    resolved_stage = (
        stage
        or job.get("failure_stage")
        or job.get("current_stage")
        or job.get("last_started_stage")
        or "unknown"
    )
    job["failure_stage"] = resolved_stage if resolved_stage in PIPELINE_STAGES else "unknown"
    resolved_code = code or job.get("failure_code") or "process_exit"
    if resolved_code == "process_exit":
        for line in reversed(job.get("logs", [])):
            if re.search(r"falling back to|OPENSHORTS_STAGE:", line, re.I):
                break
            if re.search(r"\[Errno 28\]|: No space left on device\b|: There is not enough space on the disk", line, re.I):
                resolved_code = "disk_full"
                break
    if resolved_code == "disk_full" and not any(line.startswith("💾 Not enough free disk space") for line in job["logs"]):
        job["logs"].append(f"💾 OpenShorts ran out of disk space. {_SPACE_ACTION}")
    job["failure_code"] = resolved_code if resolved_code in PIPELINE_FAILURE_CODES else "unknown"
    # A terminal failure must not leave the status looking active.
    job["current_stage"] = None
    if exit_code is not None:
        job["failure_exit_code"] = exit_code

# Application State
job_queue = asyncio.Queue()
jobs: Dict[str, Dict] = {}
# "Extend a clip" background tasks: {task_id: {status, error?, result?}}. In-memory
# is fine — a task is short-lived and the frontend polls it immediately after start.
extend_tasks: Dict[str, Dict] = {}
extend_tasks_lock = threading.Lock()
concurrency_semaphore = keep_awake.Semaphore(MAX_CONCURRENT_JOBS)


def _request_ai(request: Request, allow_env_key: bool = False) -> "llm.LLMSettings":
    """The AI provider/model/key chosen in Settings (X-AI-*), Gemini by default."""
    try:
        ai = llm.settings_from_headers(request.headers)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    if allow_env_key and not ai.api_key and ai.provider == "gemini":
        ai.api_key = os.environ.get("GEMINI_API_KEY", "")
    if ai.provider == "chatgpt":
        _require_local(request)
        if not chatgpt_auth.status()["plan_usage"]:
            raise HTTPException(status_code=400, detail="Sign in with ChatGPT in Settings first.")
        return ai
    # Local servers (Ollama, LM Studio) behind "Custom" don't need a key.
    if not ai.api_key and ai.provider != "custom":
        raise HTTPException(status_code=400, detail=f"Missing API key for {ai.label}. Add it in Settings.")
    return ai


def _video_url(job_id: str, filename: str) -> str:
    """Build a /videos/ URL, percent-encoding the filename so a title with
    '?', '&', '#' or spaces (e.g. 'Why ... Hate Each Other?') doesn't truncate
    the path into a 404. job_id is a UUID and needs no encoding."""
    return f"/videos/{job_id}/{quote(filename)}"


def _reencode_url(url):
    """Re-encode the filename segment of a /videos/ URL. Idempotent
    (quote(unquote(...))): fixes legacy raw URLs persisted in result.json and
    leaves already-encoded ones unchanged."""
    if not isinstance(url, str) or not url.startswith("/videos/"):
        return url
    head, _, fname = url.rpartition("/")
    return f"{head}/{quote(unquote(fname))}"


def _normalize_clip_urls(result):
    """Ensure every clip URL is percent-encoded before it goes to the frontend,
    so old jobs whose result.json holds raw '?'/'&' filenames stop 404-ing."""
    if isinstance(result, dict):
        for clip in result.get("clips") or []:
            if isinstance(clip, dict):
                for key in ("video_url", "source_url", "framing_url"):
                    if key in clip:
                        clip[key] = _reencode_url(clip[key])
    return result


def _attach_editor_urls(clip: dict, job_id: str, output_dir: str, base_name: str, clip_number: int) -> None:
    """
    Attach source_url + framing_url to a clip dict when the non-destructive
    editor artifacts exist on disk (new jobs). Old jobs simply don't get the
    keys, and the frontend hides the Edit button.
    """
    source_filename = f"{base_name}_clip_{clip_number}_source.mp4"
    framing_filename = f"{base_name}_clip_{clip_number}.framing.json"
    if os.path.exists(os.path.join(output_dir, source_filename)):
        clip['source_url'] = _video_url(job_id, source_filename)
    if os.path.exists(os.path.join(output_dir, framing_filename)):
        clip['framing_url'] = _video_url(job_id, framing_filename)

def _safe_job_id(job_id: str) -> bool:
    """A job id must be a single, non-reserved path segment (rmtree/IO safety)."""
    return bool(job_id) and job_id not in (".", "..") and job_id not in RESERVED_OUTPUT_DIRS \
        and "/" not in job_id and "\\" not in job_id and os.path.basename(job_id) == job_id

def _job_dir(job_id: str) -> str:
    """The project's folder, refusing an id that is not a plain folder name."""
    if not _safe_job_id(job_id):
        raise HTTPException(status_code=400, detail="Invalid job id")
    return os.path.join(OUTPUT_DIR, job_id)


def _write_json(path: str, data, **dump_options) -> None:
    """Replace a JSON file in one step, so a crash can't leave it half written."""
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(data, f, **dump_options)
    os.replace(tmp, path)


def _load_metadata(output_dir: str):
    """(path, data) of the project's clip metadata, or (None, None) without one."""
    matches = glob.glob(os.path.join(output_dir, "*_metadata.json"))
    if not matches:
        return None, None
    with open(matches[0]) as f:
        return matches[0], json.load(f)


# What result.json keeps of a job, besides its status and retry_spec.
_SNAPSHOT_FIELDS = (
    "source_type", "result", "created_at", "started_at", "completed_at", "duration_seconds",
    "failure_stage", "failure_code", "failure_provider", "failure_model", "failure_exit_code",
)


def _persist_result(job_id: str) -> None:
    """Snapshot result or failure diagnostics so a restart does not erase them.

    Best-effort; never raises into the request path.
    """
    try:
        job = jobs.get(job_id)
        if not job or not _safe_job_id(job_id):
            return
        out_dir = os.path.join(OUTPUT_DIR, job_id)
        if not os.path.isdir(out_dir):
            return
        status = job.get("status", "completed")
        _write_json(os.path.join(out_dir, "result.json"), {
            "status": status,
            **{key: job.get(key) for key in _SNAPSHOT_FIELDS},
            "retry_spec": job.get("retry_spec") if status != "completed" else None,
        })
    except Exception as e:
        print(f"⚠️ Could not save the project's result ({job_id}): {e}")

def _still_running(output_dir: str) -> bool:
    """True while a main.py works in this folder, such as one that outlived a
    crashed server for a moment."""
    handle = lock_folder(output_dir)
    if handle is None:
        return True
    os.close(handle)
    return False


def _stopped_snapshot(job_id: str, output_dir: str, snap: dict):
    """What became of a job that was running when the app stopped."""
    if not snap.get("retry_spec"):
        return {**snap, "status": "completed"}  # a finished project making more clips
    if _still_running(output_dir):
        return None
    clips = []
    meta_path, data = _load_metadata(output_dir)
    if data:
        snap["result"] = _project_result(job_id, output_dir, meta_path, data, ready_only=True)
        clips = snap["result"]["clips"]
        if not any(not clip.get("pending") for clip in clips):
            snap["result"] = None
    # main.py removes its checkpoint as the very last thing.
    if clips and not any(clip.get("pending") for clip in clips) \
            and not os.path.exists(os.path.join(output_dir, RESUME_FILE)):
        return {**snap, "status": "completed", "retry_spec": None}
    _keep_source_for_retry(job_id, snap)
    return {**snap, "status": "failed", "failure_code": "app_closed",
            "logs": ["The app was closed while this project was being made."]}


def _load_persisted_result(job_id: str):
    """Load a persisted result snapshot from disk, or None."""
    if not _safe_job_id(job_id):
        return None
    path = os.path.join(OUTPUT_DIR, job_id, "result.json")
    try:
        if os.path.isfile(path):
            with open(path) as f:
                snap = json.load(f)
            clips = (snap.get("result") or {}).get("clips")
            if clips and snap.get("status") == "failed":
                # Older versions saved a failed project's finished clips without
                # the gaps, which points clip actions at the wrong clip.
                output_dir = os.path.dirname(path)
                meta_path, data = _load_metadata(output_dir)
                if data and len(clips) < len(data.get("shorts") or []):
                    snap["result"] = _project_result(job_id, output_dir, meta_path, data, ready_only=True)
            if snap.get("status") == "processing":
                return _stopped_snapshot(job_id, os.path.dirname(path), snap)
            return snap
    except Exception:
        return None
    return None

def _finished_job_folder_gone(job_id: str) -> bool:
    """True when a finished project's folder was deleted from disk (e.g. by
    hand in Finder) while the server still remembers it. Forget it then, so
    the app drops its card instead of opening a project with no files."""
    job = jobs.get(job_id)
    if not job or job.get("status") != "completed":
        return False
    if os.path.isdir(os.path.join(OUTPUT_DIR, job_id)):
        return False
    jobs.pop(job_id, None)
    return True

def _job_from_snapshot(snap: dict) -> dict:
    """Rebuild an in-memory job from its result.json snapshot (after a restart)."""
    return {
        "status": snap.get("status", "completed"),
        **{key: snap.get(key) for key in _SNAPSHOT_FIELDS},
        "logs": snap.get("logs") or [],
        "retry_spec": snap.get("retry_spec"),
    }

def _prune_uploads(now: float) -> None:
    """Delete raw uploads past their TTL, except those a job still reads."""
    in_use = {
        os.path.abspath(job["retry_spec"]["upload_path"])
        for job in list(jobs.values())
        if job.get("status") in ("queued", "processing") and (job.get("retry_spec") or {}).get("upload_path")
    }
    # Jobs that were running when the app last stopped and that nobody has opened since.
    for result_file in glob.glob(os.path.join(glob.escape(OUTPUT_DIR), "*", "result.json")):
        in_use.add(_read_resume(os.path.dirname(result_file)).get("input_video"))
    for filename in os.listdir(UPLOAD_DIR):
        file_path = os.path.join(UPLOAD_DIR, filename)
        try:
            if os.path.abspath(file_path) not in in_use and now - os.path.getmtime(file_path) > UPLOAD_RETENTION_SECONDS:
                os.remove(file_path)
        except OSError:
            pass

async def cleanup_jobs():
    """Background task to remove old raw uploads and (optionally) old projects.

    Output projects are kept permanently unless JOB_RETENTION_SECONDS > 0; raw
    uploads are always cleaned on UPLOAD_RETENTION_SECONDS since they're just the
    transient input to a job.
    """
    if JOB_RETENTION_SECONDS > 0:
        print(f"🧹 Cleanup task started (projects auto-purge after {JOB_RETENTION_SECONDS}s).")
    else:
        print("🧹 Cleanup task started (projects kept until deleted; only raw uploads are pruned).")
    while True:
        try:
            await asyncio.sleep(300) # Check every 5 minutes
            now = time.time()

            # Output projects: only time-purge when a positive retention is set.
            if JOB_RETENTION_SECONDS > 0:
                for job_id in os.listdir(OUTPUT_DIR):
                    if job_id in RESERVED_OUTPUT_DIRS:
                        continue  # shared dir (e.g. thumbnails), not a project
                    job_path = os.path.join(OUTPUT_DIR, job_id)
                    if os.path.isdir(job_path):
                        if now - os.path.getmtime(job_path) > JOB_RETENTION_SECONDS:
                            print(f"🧹 Purging old job: {job_id}")
                            shutil.rmtree(job_path, ignore_errors=True)
                            if job_id in jobs:
                                del jobs[job_id]

            # Cleanup raw uploads (transient inputs) on their own TTL.
            if UPLOAD_RETENTION_SECONDS > 0:
                _prune_uploads(now)

        except Exception as e:
            print(f"⚠️ Cleanup error: {e}")

async def process_queue():
    """Background worker to process jobs from the queue with concurrency limit."""
    print(f"🚀 Job Queue Worker started with {MAX_CONCURRENT_JOBS} concurrent slots.")
    while True:
        try:
            # Wait for a job
            job_id = await job_queue.get()
            
            # Acquire semaphore slot (waits if max jobs are running)
            await concurrency_semaphore.acquire()
            print(f"🔄 Acquired slot for job: {job_id}")

            # Process in background task to not block the loop (allowing other slots to fill)
            asyncio.create_task(run_job_wrapper(job_id))
            
        except Exception as e:
            print(f"❌ Queue dispatch error: {e}")
            await asyncio.sleep(1)

async def run_job_wrapper(job_id):
    """Wrapper to run job and release semaphore"""
    try:
        job = jobs.get(job_id)
        if job:
            await run_job(job_id, job)
    except Exception as e:
         print(f"❌ Job wrapper error {job_id}: {e}")
    finally:
        # Always release semaphore and mark queue task done
        concurrency_semaphore.release()
        job_queue.task_done()
        print(f"✅ Released slot for job: {job_id}")

# Persistent Whisper worker: started in lifespan, shared with the
# main.py subprocesses via env var. Keeps the model loaded once across every
# transcribe() call. See transcription_worker.py for the protocol.

_whisper_worker_proc = None
_whisper_worker_lock = threading.Lock()


# Cap how long we'll wait for a freshly spawned worker to announce READY.
# Model loading happens lazily on the first *job*, not at boot, so this only
# needs to cover process startup + socket bind -- a few seconds in practice.
# Bounded so a broken worker can't block whoever is waiting on it forever.
_WHISPER_WORKER_READY_TIMEOUT_S = 30.0


def _read_ready_line(stream, timeout_s):
    """Read one line from `stream` with a wall-clock timeout. Runs the actual
    (blocking) readline() in a helper thread so a stuck child can't hang the
    caller forever; the thread is daemonized so it doesn't block interpreter
    exit if the read never returns."""
    result: _queue.Queue = _queue.Queue(maxsize=1)

    def _read():
        try:
            result.put(stream.readline())
        except Exception:
            result.put(b"")

    threading.Thread(target=_read, daemon=True).start()
    try:
        return result.get(timeout=timeout_s)
    except _queue.Empty:
        return None  # caller distinguishes "timed out" from "EOF" (b"")


def _kill_and_reap(proc):
    """Terminate a subprocess and make sure it's actually gone -- SIGTERM
    first (graceful), SIGKILL if it ignores that, then wait() either way so
    it doesn't linger as a zombie. Shared by every failed-handshake path in
    _start_whisper_worker()."""
    proc.terminate()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            pass


def _start_whisper_worker():
    """Spawn the persistent worker; advertise its port via env so subprocesses
    (main.py) inherit it. Worker is best-effort: if it fails to boot we keep
    running with inline transcription rather than refuse to serve requests."""
    global _whisper_worker_proc
    with _whisper_worker_lock:
        if _whisper_worker_proc is not None and _whisper_worker_proc.poll() is None:
            return  # already running
        env = os.environ.copy()
        # 0 = the worker picks a free port and announces it. Set even on a
        # restart, when os.environ still holds the previous worker's port.
        env["OPENSHORTS_WHISPER_WORKER_PORT"] = "0"
        cmd = [sys.executable, "-u", "transcription_worker.py"]
        try:
            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,  # worker logs surface in uvicorn output
                env=env,
                cwd=os.getcwd(),
            )
        except Exception as exc:
            print(f"⚠️  Failed to start Whisper worker: {exc}; "
                  f"transcription will run inline.")
            return
        # Publish the process (still un-READY) under the lock immediately,
        # so _stop_whisper_worker()/the watchdog can see and kill it without
        # waiting on our READY handshake below -- that wait is bounded but
        # still synchronous, and holding the lock through it would make
        # shutdown (or a concurrent restart) block for up to
        # _WHISPER_WORKER_READY_TIMEOUT_S.
        _whisper_worker_proc = proc
    # Wait for "READY <port>" handshake so the first request doesn't race
    # the worker bind. Bounded (unlike a plain readline()) so a worker that
    # hangs during startup -- e.g. the same kind of stuck model download this
    # whole timeout/watchdog pair exists to catch -- can't block whoever
    # called us (including the watchdog, on the event loop) forever.
    line = _read_ready_line(proc.stdout, _WHISPER_WORKER_READY_TIMEOUT_S)
    announcement = (line or b"").decode("utf-8", errors="replace").strip()
    if not announcement.startswith("READY "):
        reason = (f"nothing announced within {_WHISPER_WORKER_READY_TIMEOUT_S:.0f}s" if line is None
                  else f"unexpected banner {announcement!r}" if line else "it exited early")
        print(f"⚠️  Whisper worker did not start ({reason}); transcription will run inline.")
        _kill_and_reap(proc)
        _clear_whisper_worker_proc(proc)
        return
    port = int(announcement.split()[1])
    # Subprocesses (main.py) inherit the worker address from here.
    os.environ["OPENSHORTS_WHISPER_WORKER_PORT"] = str(port)
    def drain_worker_output(stream):
        for output in iter(stream.readline, b""):
            sys.stdout.buffer.write(output)
            sys.stdout.buffer.flush()
    threading.Thread(target=drain_worker_output, args=(proc.stdout,), daemon=True).start()
    print(f"🎙️  Whisper worker ready on 127.0.0.1:{port} (pid {proc.pid})")


def _clear_whisper_worker_proc(proc):
    """Unpublish `proc` from _whisper_worker_proc, but only if nothing else
    (a concurrent _stop_whisper_worker/restart) already replaced or cleared
    it first -- avoids clobbering a newer worker with a stale None."""
    global _whisper_worker_proc
    with _whisper_worker_lock:
        if _whisper_worker_proc is proc:
            _whisper_worker_proc = None


def _stop_whisper_worker():
    """Terminate the worker subprocess if it's still alive. Safe to call
    multiple times and from signal handlers."""
    global _whisper_worker_proc
    with _whisper_worker_lock:
        proc = _whisper_worker_proc
        if proc is None:
            return
        _whisper_worker_proc = None
    if proc.poll() is None:
        _kill_and_reap(proc)


async def _watch_whisper_worker():
    """Poll the worker subprocess and respawn it if it ever exits on its
    own (crash, or transcription_worker.py's timeout self-exit). Idle
    polling only -- restart is cheap (model reloads lazily on next job)."""
    while True:
        await asyncio.sleep(5)
        proc = _whisper_worker_proc
        if proc is not None and proc.poll() is not None:
            print(f"⚠️  Whisper worker (pid {proc.pid}) exited unexpectedly "
                  f"(code {proc.returncode}); restarting.")
            # _start_whisper_worker() is blocking (subprocess spawn + a
            # bounded but still synchronous wait for READY) -- run it off
            # the event loop so a slow-to-start replacement can't stall
            # every other request being served while we wait for it.
            await asyncio.to_thread(_start_whisper_worker)


@asynccontextmanager
async def lifespan(app: FastAPI):
    _stop_finishing_on_quit()
    # Start worker and cleanup
    worker_task = asyncio.create_task(process_queue())
    cleanup_task = asyncio.create_task(cleanup_jobs())
    # Boot the persistent Whisper worker. It loads the model exactly ONCE
    # for the lifetime of this process; every transcribe() call from
    # subtitles and main.py subprocesses (which inherit the
    # env var we set below) reuses that loaded model.
    _start_whisper_worker()
    # Watch for the worker exiting (crash, or the self-imposed timeout exit
    # in transcription_worker.py when a job hangs past REQUEST_TIMEOUT_S) and
    # respawn it. Without this, one stuck job would permanently degrade every
    # later transcription to the slow "reload the model every time" inline
    # path instead of getting a fresh fast worker back.
    watchdog_task = asyncio.create_task(_watch_whisper_worker())
    try:
        yield
    finally:
        # Running jobs are in their own process group (run_job), so a Ctrl-C on
        # the server no longer reaches them. Stop them here instead of leaving
        # orphaned ffmpeg/yt-dlp behind.
        for running_id in {*jobs, *_transcript_processes}:
            kill_job_process(running_id)
        _closing.set()
        _finish_pool.shutdown(wait=False, cancel_futures=True)
        _stop_finishing(OUTPUT_DIR)
        _stop_whisper_worker()
        watchdog_task.cancel()
        await _close_zernio_client()

app = FastAPI(lifespan=lifespan)

# The dashboard is served from this server's own address (directly, or through
# the Vite proxy). Only a dashboard hosted somewhere else (VITE_API_URL) needs
# its origin listed here, comma separated: "https://clips.example.com".
ALLOWED_ORIGINS = [o.strip().rstrip("/") for o in os.environ.get("ALLOWED_ORIGINS", "").split(",") if o.strip()]


def _from_allowed_page(request: Request) -> bool:
    """False when a browser sent this request for some other website's page."""
    origin = request.headers.get("origin")
    if not origin or origin in ALLOWED_ORIGINS:
        return True  # No Origin: not a browser page (Electron, MCP, scripts).
    # Pages can set neither header, so both are safe to trust. Sec-Fetch-Site
    # covers reverse proxies that rewrite Host without X-Forwarded-Host.
    if request.headers.get("sec-fetch-site") == "same-origin":
        return True
    host = urlparse(origin).netloc
    return bool(host) and host in (request.headers.get("host"), request.headers.get("x-forwarded-host"))


# CORS only stops other sites from reading replies; a plain form POST still
# reaches the server, so writes check where they come from.
@app.middleware("http")
async def refuse_other_sites(request: Request, call_next):
    if request.method not in ("GET", "HEAD", "OPTIONS") and not _from_allowed_page(request):
        return JSONResponse(status_code=403, content={
            "detail": "Requests from this website are not allowed. Add its address to ALLOWED_ORIGINS on the server."})
    return await call_next(request)


if ALLOWED_ORIGINS:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=ALLOWED_ORIGINS,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

# Mount static files for serving videos


# One at a time: each run already uses the whole processor. Its own thread, so
# downloads that wait for their turn don't hold up the threads other requests need.
_finish_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="finish")
_finish_lock = threading.Lock()  # held while a clip's editor source is being read
_finishing = {"path": None, "process": None}
_closing = threading.Event()
FINISH_TIMEOUT_SECONDS = 30 * 60


def _has_video(path: str) -> bool:
    return os.path.isfile(path) and os.path.getsize(path) > 0


def _finish_plan(video_path: str) -> str:
    """Where main.py wrote down how to make this clip's finished video."""
    return os.path.splitext(video_path)[0] + ".finish.json"


def _finish_clip_file(video_path: str) -> bool:
    """Make a clip's finished video if it was never made. main.py only decides
    the framing of a clip: most are never downloaded or posted, and the video is
    most of the work. True when the file is there; raises when it can't be made."""
    with _finish_lock:
        if _has_video(video_path):
            return True
        if _closing.is_set():
            raise RuntimeError("The app is closing.")
        plan = _finish_plan(video_path)
        if not os.path.isfile(plan):
            return False
        base = os.path.splitext(video_path)[0]
        for left in glob.glob(glob.escape(base) + "_temp_*"):  # by a run that was killed
            with suppress(OSError):
                os.remove(left)
        source = base + "_source.mp4"
        process = subprocess.Popen(
            [sys.executable, "-u", os.path.join(os.path.dirname(os.path.abspath(__file__)), "main.py"),
             "-i", source, "--finish-plan", plan, "--finish-out", video_path],
            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, start_new_session=True)
        _finishing.update(path=os.path.abspath(video_path), process=process)
        if _closing.is_set():  # the app was closed while this run was starting
            kill_process_tree(process)
        try:
            log = process.communicate(timeout=FINISH_TIMEOUT_SECONDS)[1]
        except subprocess.TimeoutExpired:
            kill_process_tree(process)
            log = b"took too long"
        finally:
            _finishing.update(path=None, process=None)
        if process.returncode != 0 or not _has_video(video_path):
            log = log.decode(errors="replace")
            print(f"❌ Could not make {os.path.basename(video_path)}: {log[-2000:]}")
            raise RuntimeError("Your disk is full. Free up space and try again."
                               if "disk_full" in log or "No space left" in log
                               else "The clip's video could not be made. Please try again.")
        return True


async def _finished_clip_file(video_path: str) -> bool:
    if _has_video(video_path):
        return True
    return await asyncio.get_running_loop().run_in_executor(_finish_pool, _finish_clip_file, video_path)


def _stop_finishing_on_quit() -> None:
    """The web server lets open requests end before it runs its shutdown steps, so
    the app would stay open until every waiting download is made. Stop them as
    soon as it is told to quit; every other request still gets to finish."""
    for sig in (signal.SIGTERM, signal.SIGINT):
        before = signal.getsignal(sig)

        def quit_now(signum, frame, before=before):
            _closing.set()
            threading.Thread(target=_stop_finishing, args=(OUTPUT_DIR,)).start()
            if callable(before):
                before(signum, frame)

        with suppress(ValueError):  # not the main thread: tests
            signal.signal(sig, quit_now)


def _stop_finishing(folder: str, name_end: str = "") -> None:
    """Stop making a finished video in this folder, before its files are deleted."""
    path, process = _finishing["path"], _finishing["process"]
    if path and path.startswith(os.path.abspath(folder) + os.sep) and path.endswith(name_end):
        kill_process_tree(process)


class ProjectFiles(StaticFiles):
    """The project folders. A clip's finished video is made when it is first asked for."""

    async def get_response(self, path, scope):
        full = os.path.join(OUTPUT_DIR, path)
        if path.endswith(".mp4") and _inside(OUTPUT_DIR, full) and not _has_video(full) \
                and os.path.isfile(_finish_plan(full)):
            try:
                await _finished_clip_file(full)
            except RuntimeError as e:
                raise HTTPException(status_code=500, detail=str(e))
        return await super().get_response(path, scope)


app.mount("/videos", ProjectFiles(directory=OUTPUT_DIR), name="videos")

class YouTubeAccessRequest(BaseModel):
    cookie_file: Optional[str] = None


def _classify_failure(job):
    """Return the YouTube sign-in recovery category for a failed URL job."""
    if job.get('source_type') != 'youtube_url':
        return None
    return 'youtube_auth_required' if job.get('failure_code') == 'youtube_auth_required' else None


def enqueue_output(out, job_id):
    """Reads output from a subprocess and appends it to jobs logs."""
    try:
        for line in iter(out.readline, b''):
            decoded_line = line.decode('utf-8', errors='replace').strip()
            if decoded_line:
                print(f"📝 [Job Output] {decoded_line}")
                if job_id in jobs:
                    _record_pipeline_diagnostic(jobs[job_id], decoded_line)
                    jobs[job_id]['logs'].append(decoded_line)
    except Exception as e:
        print(f"Error reading output for job {job_id}: {e}")
    finally:
        out.close()

def _project_result(job_id: str, output_dir: str, meta_path: str, data: dict, ready_only: bool = False) -> dict:
    """The job result for a metadata file: one entry per clip, in metadata order.

    The browser and every clip endpoint address a clip by its position here, so
    a clip that can't be shown keeps its slot: {"deleted": True}, or with
    ready_only {"pending": True} while it is not ready to watch."""
    base_name = os.path.basename(meta_path).replace("_metadata.json", "")
    clips = []
    for i, clip in enumerate(data.get("shorts") or []):
        if clip.get("deleted"):
            clips.append({"deleted": True})
            continue
        clip_filename = f"{base_name}_clip_{i + 1}.mp4"
        clip_path = os.path.join(output_dir, clip_filename)
        # main.py moves the finished video into place, so a file that is there is complete.
        made = _has_video(clip_path)
        # The framing is written last: with it, the clip can be watched, edited and finished.
        unmade = not made and all(map(os.path.isfile, (
            _finish_plan(clip_path), os.path.splitext(clip_path)[0] + ".framing.json")))
        if ready_only and not made and not unmade:
            clips.append({"pending": True})
            continue
        if unmade and not clip.get("video_url"):
            # The app then plays the clip from its source and its framing.
            clip["unmade"] = True
            clip["cover_url"] = _video_url(job_id, f"{base_name}_clip_{i + 1}.cover.jpg")
        # apply_render stores the edited video's URL in the metadata: keep it.
        clip.setdefault("video_url", _video_url(job_id, clip_filename))
        _attach_editor_urls(clip, job_id, output_dir, base_name, i + 1)
        clips.append(clip)
    return {"clips": clips, "cost_analysis": data.get("cost_analysis")}


def _publish_ready_clips(job_id: str, output_dir: str) -> None:
    """Show the clips finished so far while the rest are still being made."""
    try:
        meta_path, data = _load_metadata(output_dir)
        if data:
            result = _project_result(job_id, output_dir, meta_path, data, ready_only=True)
            if any(not clip.get("pending") for clip in result["clips"]):
                jobs[job_id]["result"] = result
    except Exception:
        pass  # The metadata may be half written; the next pass reads it again.


def _fail_job(job_id: str, message: str, **failure) -> None:
    job = jobs[job_id]
    job['status'] = 'failed'
    job['completed_at'] = time.time()
    job['duration_seconds'] = job['completed_at'] - (job.get('started_at') or job.get('created_at') or job['completed_at'])
    _set_job_failure(job, **failure)
    job['logs'].append(message)
    _keep_source_for_retry(job_id)
    _persist_result(job_id)


async def run_job(job_id, job_data):
    """Executes the subprocess for a specific job."""
    
    cmd = job_data['cmd']
    env = job_data['env']
    output_dir = job_data['output_dir']
    
    jobs[job_id]['status'] = 'processing'
    jobs[job_id]['started_at'] = time.time()
    jobs[job_id]['logs'].append("Job started by worker.")
    _persist_result(job_id)  # so the project can be retried if the app stops meanwhile
    print(f"🎬 [run_job] Executing command for {job_id}: {' '.join(cmd)}")
    
    try:
        process = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT, # Merge stderr to stdout
            env=env,
            cwd=os.getcwd(),
            # Own process group: main.py spawns ffmpeg/yt-dlp, and signalling
            # only the direct child would leave those running (still burning
            # CPU, still writing into a directory we just deleted).
            start_new_session=True,
        )
        # Register the process so delete_job can cancel this run. If the job
        # is already gone, a cancel landed between Popen and here and found
        # nothing to kill — stop our own subprocess rather than orphan it.
        # (Both this and delete_job's jobs.pop run on the event loop with no
        # await between, so no cancel can slip in mid-registration.)
        job = jobs.get(job_id)
        if job is None:
            kill_process_tree(process)
            return
        job['process'] = process

        # The subprocess now has its own copy of env; scrub the BYO request keys
        # from the retained in-memory job object (jobs live ~1h) so they aren't
        # held server-side longer than the launch.
        for _secret in ("GEMINI_API_KEY", "LLM_API_KEY", "SONIOX_API_KEY"):
            env.pop(_secret, None)
        
        # We need to capture logs in a thread because Popen isn't async
        t_log = threading.Thread(target=enqueue_output, args=(process.stdout, job_id))
        t_log.daemon = True
        t_log.start()
        
        # Async wait for process with incremental updates
        while process.poll() is None:
            await asyncio.sleep(JOB_POLL_SECONDS)
            
            _publish_ready_clips(job_id, output_dir)

        # The child can exit before the reader thread has consumed its final
        # marker. Drain that tail before deciding which stage failed.
        t_log.join(timeout=5)
        returncode = process.returncode

        # Cancelled: delete_job already killed the process and removed the job
        # and its files. There is nothing left to record.
        if job_id not in jobs:
            return

        if returncode == 0:
            jobs[job_id]['status'] = 'completed'
            jobs[job_id]['completed_at'] = time.time()
            jobs[job_id]['duration_seconds'] = jobs[job_id]['completed_at'] - jobs[job_id].get('started_at', jobs[job_id]['completed_at'])
            jobs[job_id]['logs'].append(f"Process finished successfully in {jobs[job_id]['duration_seconds']:.1f}s.")
            
            # Translate jobs write subtitles.json instead of clip metadata.
            if os.path.isfile(os.path.join(output_dir, translate_mod.SUBTITLES_FILE)):
                jobs[job_id]['result'] = {'translation': True}
                jobs[job_id]['retry_spec'] = None
                _persist_result(job_id)
                return

            meta_path, data = _load_metadata(output_dir)
            if data is not None:
                jobs[job_id]['result'] = _project_result(job_id, output_dir, meta_path, data)
                jobs[job_id]['retry_spec'] = None
                _persist_result(job_id)  # snapshot so the project survives a restart
            else:
                _fail_job(job_id, "No metadata file generated.", stage='finalize', code='metadata_missing')
        else:
            _publish_ready_clips(job_id, output_dir)  # clips finished since the last pass
            _fail_job(job_id, f"Process failed with exit code {returncode}", exit_code=returncode)

    except Exception as e:
        if job_id not in jobs:
            return  # cancelled mid-run
        disk_full = isinstance(e, OSError) and e.errno == errno.ENOSPC
        _fail_job(job_id, f"Execution error: {str(e)}", code='disk_full' if disk_full else 'backend_execution_error')

@app.get("/api/config")
async def get_config():
    """Report whether this deployment accepts YouTube URL imports."""
    return {"youtubeUrlEnabled": not DISABLE_YOUTUBE_URL}


@app.put("/api/youtube/access")
async def set_youtube_access(req: YouTubeAccessRequest, request: Request):
    """Point newly queued local jobs at the Electron-managed cookie jar."""
    global YOUTUBE_COOKIES_FILE
    if not request.client or request.client.host not in {"127.0.0.1", "::1"}:
        raise HTTPException(status_code=403, detail="YouTube access can only be configured locally")

    if req.cookie_file:
        cookie_file = os.path.abspath(os.path.expanduser(req.cookie_file))
        if not os.path.isfile(cookie_file):
            raise HTTPException(status_code=400, detail="YouTube cookie file is unavailable")
        YOUTUBE_COOKIES_FILE = cookie_file
    else:
        YOUTUBE_COOKIES_FILE = None
    return {"configured": bool(YOUTUBE_COOKIES_FILE)}

@app.put("/api/mcp/credentials")
async def save_mcp_credentials(x_gemini_key: Optional[str] = Header(None, alias="X-Gemini-Key")):
    """Keep the local MCP in sync without returning or logging the key."""
    if not x_gemini_key:
        raise HTTPException(status_code=400, detail="Missing X-Gemini-Key header")
    if keyring is None:
        raise HTTPException(status_code=503, detail="Local credential storage is unavailable")
    try:
        keyring.set_password(MCP_KEYRING_SERVICE, MCP_KEYRING_USERNAME, x_gemini_key)
    except Exception:
        raise HTTPException(status_code=503, detail="Local credential storage is unavailable")
    return {"saved": True}

@app.delete("/api/mcp/credentials")
async def delete_mcp_credentials():
    """Forget the key the local MCP uses, when the user removes it in Settings."""
    if keyring is None:
        return {"removed": False}
    try:
        keyring.delete_password(MCP_KEYRING_SERVICE, MCP_KEYRING_USERNAME)
    except keyring.errors.PasswordDeleteError:
        return {"removed": False}
    except Exception:
        raise HTTPException(status_code=503, detail="Local credential storage is unavailable")
    return {"removed": True}

def _job_env(ai, transcription_engine, soniox_key=None):
    """Subprocess env for a main.py run: AI key/model, cookies, transcriber."""
    env = os.environ.copy()
    llm.settings_to_env(ai, env)  # Override with the key/model from the request
    if YOUTUBE_COOKIES_FILE:
        env["YOUTUBE_COOKIES_FILE"] = YOUTUBE_COOKIES_FILE
    else:
        env.pop("YOUTUBE_COOKIES_FILE", None)
    if transcription_engine == "soniox":
        # transcription.resolve_backend() reads WHISPER_BACKEND; Soniox key is
        # bring-your-own and only lives in this subprocess env, never on disk.
        env["WHISPER_BACKEND"] = "soniox"
        if soniox_key:
            env["SONIOX_API_KEY"] = soniox_key
    elif transcription_engine in {"cohere", "cohere-nano"}:
        # Local Cohere Transcribe 2 (open weights, no key).
        env["WHISPER_BACKEND"] = transcription_engine
    return env


# --- Retry a failed job from where it stopped --------------------------------
# main.py writes resume.json into the job folder: the source video it already
# has on disk and, once transcription is done, the saved transcript. Retry
# reruns main.py on those, so a failed AI step does not download or
# transcribe the video again.
RESUME_FILE = "resume.json"


def _read_resume(output_dir: str) -> dict:
    try:
        with open(os.path.join(output_dir, RESUME_FILE)) as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _inside(root: str, path: str) -> bool:
    root, path = os.path.abspath(root), os.path.abspath(path)
    return os.path.commonpath([root, path]) == root


def _resume_source(output_dir: str, resume: dict):
    """The kept source video, only if it still exists inside the job folder."""
    video = resume.get("input_video")
    if isinstance(video, str) and _inside(output_dir, video) and os.path.isfile(video):
        return video
    return None


def _resume_transcript(output_dir: str, resume: dict):
    name = resume.get("transcript")
    if not isinstance(name, str) or os.path.basename(name) != name:
        return None
    path = os.path.join(output_dir, name)
    return path if os.path.isfile(path) else None


def _retry_point(job_id: str, job: dict):
    """Which stage Retry would start from, or None if it cannot retry.

    'clips'      the clips are chosen: only the unfinished ones are made
    'analyze'    video + transcript kept: only the AI step and later rerun
    'transcribe' video kept: transcribe again, no download
    'download'   nothing kept, but the job came from a URL: start over
    """
    spec = job.get("retry_spec")
    if not spec or not _safe_job_id(job_id):
        return None
    output_dir = os.path.join(OUTPUT_DIR, job_id)
    resume = _read_resume(output_dir)
    if _resume_source(output_dir, resume):
        options = spec.get("option_args") or []
        if not {"trailer", "translate", "style"} & set(options) \
                and glob.glob(os.path.join(glob.escape(output_dir), "*_metadata.json")):
            return "clips"
        if _retry_has_saved_data(output_dir, job):
            return None  # retry_job refuses this, so don't offer it
        return "analyze" if _resume_transcript(output_dir, resume) else "transcribe"
    if (spec.get("input_args") or [None])[0] == "-u":
        return "download"
    return None


def _keep_source_for_retry(job_id: str, job: Optional[dict] = None) -> None:
    """Move a failed job's uploaded video into its folder.

    Raw uploads are pruned after UPLOAD_RETENTION_SECONDS; a failed job's
    upload is the only copy Retry can use, so it moves next to the job's
    other files (and resume.json is pointed at it). Best-effort.
    """
    job = job or jobs.get(job_id) or {}
    upload = (job.get("retry_spec") or {}).get("upload_path")
    if not upload or not os.path.isfile(upload) or not _inside(UPLOAD_DIR, upload):
        return
    output_dir = os.path.join(OUTPUT_DIR, job_id)
    if not os.path.isdir(output_dir):
        return
    dest = os.path.join(output_dir, os.path.basename(upload))
    try:
        shutil.move(upload, dest)
        resume = _read_resume(output_dir)
        resume["input_video"] = os.path.abspath(dest)
        resume["input_owned"] = True
        _write_json(os.path.join(output_dir, RESUME_FILE), resume)
    except (OSError, ValueError) as e:
        print(f"⚠️ Could not keep the upload for retry ({job_id}): {e}")


_SPACE_ACTION = "Free up disk space on the computer running OpenShorts, then try again."


def _check_upload_space(size, *, before_upload):
    if size > MAX_FILE_SIZE_MB * 1024**2:
        raise HTTPException(413, f"File too large. Max size {MAX_FILE_SIZE_MB}MB")
    _check_free_space(size, before_upload=before_upload)


def _check_free_space(size, *, before_upload=False):
    # Large uploads are temporarily stored by the form reader before we copy them.
    paths = [UPLOAD_DIR]
    if before_upload and size > 1024**2:
        paths.append(tempfile.gettempdir())
    required = {}
    for path in paths:
        try:
            device = os.stat(path).st_dev
            free = shutil.disk_usage(path).free
        except OSError:
            continue  # The actual write still reports any failure.
        required[device] = required.get(device, 0) + size
        if free < required[device]:
            need = (required[device] + 1024**2 - 1) // 1024**2
            raise HTTPException(507, f"Saving this video needs about {need:,} MiB of free space "
                                f"including temporary copies. Only {free // 1024**2:,} MiB is available. "
                                + _SPACE_ACTION)


@app.get("/api/process/space")
async def upload_space(size: int):
    if size < 0:
        raise HTTPException(400, "Invalid file size")
    _check_upload_space(size, before_upload=True)
    return {"ok": True}


class _ProcessRoute(APIRoute):
    def get_route_handler(self):
        handle = super().get_route_handler()

        async def process(request):
            # FastAPI saves the whole upload before calling the endpoint, so
            # refuse here what the headers alone can rule out (no key, too large).
            _request_ai(request)
            length = request.headers.get("content-length", "")
            # 1 MB of slack for the other form fields around the file.
            if length.isdigit() and int(length) > (MAX_FILE_SIZE_MB + 1) * 1024**2:
                raise HTTPException(413, f"File too large. Max size {MAX_FILE_SIZE_MB}MB")
            try:
                return await handle(request)
            except Exception as exc:
                # FastAPI wraps errors while reading the form in an HTTP 400.
                cause = exc
                while cause is not None:
                    if isinstance(cause, OSError) and cause.errno == errno.ENOSPC:
                        raise HTTPException(507, f"OpenShorts ran out of disk space. {_SPACE_ACTION} "
                                            f"[Errno {errno.ENOSPC}]") from exc
                    cause = cause.__cause__
                raise
        return process


async def _save_upload(file, path):
    if file.size is not None:
        _check_upload_space(file.size, before_upload=False)
    target = open(path, "xb")
    try:
        with target:
            size = 0
            while content := await file.read(1024**2):
                size += len(content)
                if size > MAX_FILE_SIZE_MB * 1024**2:
                    raise HTTPException(413, f"File too large. Max size {MAX_FILE_SIZE_MB}MB")
                target.write(content)
    except BaseException:
        with suppress(OSError):
            os.unlink(path)
        raise



async def process_endpoint(
    request: Request,
    file: Optional[UploadFile] = File(None),
    local_file: Optional[str] = Form(None),
    url: Optional[str] = Form(None),
    acknowledged: Optional[str] = Form(None),
    whisper_model: Optional[str] = Form("base"),
    transcription_engine: Optional[str] = Form("whisper"),
    min_clip_length: Optional[int] = Form(None),
    max_clip_length: Optional[int] = Form(None),
    moment_prompt: Optional[str] = Form(None),
    skip_analysis: Optional[str] = Form(None),
    trim_start: Optional[float] = Form(None),
    trim_end: Optional[float] = Form(None),
    aspect_ratio: Optional[str] = Form("9:16"),
    mode: Optional[str] = Form("normal"),
    trailer_pace: Optional[str] = Form("standard"),
    smart_placement: Optional[str] = Form(None),
    trailer_title: Optional[str] = Form(None),
    trailer_count: Optional[str] = Form("1"),
    source_language: Optional[str] = Form("auto"),
    target_language: Optional[str] = Form("English"),
    translate_notes: Optional[str] = Form(None),
    translate_clips: Optional[str] = Form(None),
    editing_style: Optional[str] = Form("editorial-grid"),
):
    """Validate a media job request and enqueue its isolated worker process."""
    ai = _request_ai(request)

    ack_flag = str(acknowledged).lower() in ("1", "true", "yes")

    # Handle JSON body manually for URL payload
    content_type = request.headers.get("content-type", "")
    if "application/json" in content_type:
        body = await request.json()
        url = body.get("url")
        ack_flag = bool(body.get("acknowledged"))
        whisper_model = body.get("whisper_model", whisper_model)
        transcription_engine = body.get("transcription_engine", transcription_engine)
        min_clip_length = body.get("min_clip_length", min_clip_length)
        max_clip_length = body.get("max_clip_length", max_clip_length)
        moment_prompt = body.get("moment_prompt", moment_prompt)
        skip_analysis = body.get("skip_analysis", skip_analysis)
        trim_start = body.get("trim_start", trim_start)
        trim_end = body.get("trim_end", trim_end)
        aspect_ratio = body.get("aspect_ratio", aspect_ratio)
        mode = body.get("mode", mode)
        trailer_pace = body.get("trailer_pace", trailer_pace)
        smart_placement = body.get("smart_placement", smart_placement)
        trailer_title = body.get("trailer_title", trailer_title)
        trailer_count = body.get("trailer_count", trailer_count)
        source_language = body.get("source_language", source_language)
        target_language = body.get("target_language", target_language)
        translate_notes = body.get("translate_notes", translate_notes)
        translate_clips = body.get("translate_clips", translate_clips)
        editing_style = body.get("editing_style", editing_style)

    skip_flag = str(skip_analysis).lower() in ("1", "true", "yes")
    # Keep in sync with main.ASPECT_PRESETS. Intentionally NOT importing main here:
    # it would pull torch/mediapipe/cv2 into the API process for a 4-key dict.
    allowed_aspect_ratios = {"9:16", "1:1", "4:5", "16:9"}
    if aspect_ratio not in allowed_aspect_ratios:
        aspect_ratio = "9:16"

    # Keep in sync with main.py's --mode choices.
    mode = str(mode or "normal").strip().lower()
    if mode not in {"normal", "trailer", "translate", "style"}:
        mode = "normal"

    # Keep in sync with main.TRAILER_PACE_PRESETS keys.
    trailer_pace = str(trailer_pace or "standard").strip().lower()
    if trailer_pace not in {"punchy", "standard", "extended"}:
        trailer_pace = "standard"

    # Keep in sync with edit_style.STYLES.
    if editing_style not in ("editorial-grid", "amber-studio", "teal-dusk", "crimson-noir", "marigold"):
        editing_style = "editorial-grid"

    smart_placement_flag = str(smart_placement).lower() in ("1", "true", "yes", "on")
    # Clip generator: translate each clip's captions (moments are still found
    # on the original speech).
    translate_clips_flag = mode == "normal" and str(translate_clips).lower() in ("1", "true", "yes", "on")

    # Cast first: a JSON body may send a non-string (int/bool) for the engine.
    transcription_engine = str(transcription_engine or "whisper").strip().lower()
    if transcription_engine not in {"whisper", "soniox", "cohere", "cohere-nano"}:
        raise HTTPException(status_code=400, detail="Invalid transcription engine")

    soniox_key = request.headers.get("X-Soniox-Key")
    if transcription_engine == "soniox" and not soniox_key:
        raise HTTPException(status_code=400, detail="Missing X-Soniox-Key header")

    if transcription_engine == "whisper":
        whisper_model = WHISPER_ALIASES.get(whisper_model, whisper_model)
        if whisper_model not in WHISPER_MODELS:
            raise HTTPException(status_code=400, detail="Invalid Whisper model")
    else:
        # Soniox/Cohere ignore the Whisper model, but main.py's argparse still validates
        # --whisper-model against its choices — coerce to a valid placeholder so a
        # junk/legacy value can't make the job exit before the engine runs.
        whisper_model = "base"

    if not url and not file and not local_file:
        raise HTTPException(status_code=400, detail="Must provide URL or File")

    if not ack_flag:
        raise HTTPException(status_code=400, detail="You must confirm you own the content or have rights to process it.")

    if url and DISABLE_YOUTUBE_URL:
        raise HTTPException(status_code=403, detail="YouTube URL ingest is disabled on this deployment. Please upload a file you own.")

    local_path = None
    if local_file and not url:
        local_path = local_files.pop(local_file, None)
        if not local_path or not os.path.isfile(local_path):
            # The dashboard answers a 410 by uploading the file normally.
            raise HTTPException(status_code=410, detail="The file is no longer available. Please add it again.")

    client_ip = request.client.host if request.client else "unknown"
    fwd = request.headers.get("x-forwarded-for")
    if fwd:
        client_ip = fwd.split(",")[0].strip()

    # A handed-over file is already named after its token, so the job takes it as its id.
    job_id = local_file if local_path else str(uuid.uuid4())
    job_output_dir = os.path.join(OUTPUT_DIR, job_id)
    cmd = [sys.executable, "-u", "main.py"]
    env = _job_env(ai, transcription_engine, soniox_key)
    input_path = None

    os.mkdir(job_output_dir)
    if url:
        cmd.extend(["-u", url])
    elif local_path:
        input_path = local_path
        cmd.extend(["-i", input_path])
    else:
        input_path = os.path.join(UPLOAD_DIR, f"{job_id}_{os.path.basename(file.filename or 'video')}")
        try:
            await _save_upload(file, input_path)
        except BaseException:
            with suppress(OSError):
                os.rmdir(job_output_dir)  # Only if still empty.
            raise
        cmd.extend(["-i", input_path])

    cmd.extend(["--whisper-model", whisper_model])
    # Optional clip controls. subprocess runs a list (no shell), so user text
    # is passed as a single argv entry — no injection risk.
    def _num_arg(flag, val, cast, lo):
        # Tolerate empty strings / junk from form or JSON bodies — just skip the flag.
        if val is None:
            return
        try:
            cmd.extend([flag, str(max(lo, cast(val)))])
        except (ValueError, TypeError):
            pass
    _num_arg("--min-clip-length", min_clip_length, int, 1)
    _num_arg("--max-clip-length", max_clip_length, int, 1)
    if moment_prompt and str(moment_prompt).strip():
        cmd.extend(["--moment-prompt", str(moment_prompt).strip()[:500]])
    if skip_flag:
        cmd.append("--skip-analysis")
    _num_arg("--trim-start", trim_start, float, 0.0)
    _num_arg("--trim-end", trim_end, float, 0.0)
    cmd.extend(["--aspect-ratio", aspect_ratio])
    cmd.extend(["--mode", mode])
    cmd.extend(["--trailer-pace", trailer_pace])
    if smart_placement_flag:
        cmd.append("--smart-placement")
    if mode == "trailer" and str(trailer_count).strip() in ("2", "3"):
        cmd.extend(["--trailers", str(trailer_count).strip()])
    if mode == "trailer" and trailer_title and str(trailer_title).strip():
        cmd.extend(["--trailer-title", str(trailer_title).strip()[:200]])
    if mode == "style":
        cmd.extend(["--editing-style", editing_style])
    if mode == "translate":
        # The editor plays and exports from original.mp4, so always keep it.
        env["OPENSHORTS_KEEP_ORIGINAL"] = "1"
    elif translate_clips_flag:
        cmd.append("--translate-clips")
    if mode == "translate" or translate_clips_flag:
        # Free text from the form, passed as single argv entries (no shell).
        cmd.extend(["--source-language", _language_arg(source_language, "auto")])
        cmd.extend(["--target-language", _language_arg(target_language, "English")])
        if translate_notes and str(translate_notes).strip():
            cmd.extend(["--translate-notes", str(translate_notes).strip()[:2000]])
    cmd.extend(["-o", job_output_dir])

    print(f"[attestation] job={job_id} ip={client_ip} source={'url' if url else 'file'} ack=true")

    # What Retry needs to rebuild this command later with fresh keys. cmd is
    # [python, -u, main.py, <-u url | -i path>, ...options..., -o dir]. No
    # secrets here: keys only ever travel in env.
    retry_spec = {
        "input_args": cmd[3:5],
        "option_args": cmd[5:-2],
        "transcription_engine": transcription_engine,
        "upload_path": input_path,
    }

    # Enqueue Job
    jobs[job_id] = {
        'status': 'queued',
        'source_type': 'youtube_url' if url else 'local_file',
        'logs': [f"Job {job_id} queued."],
        'cmd': [*cmd, "--claim-folder"],
        'env': env,
        'output_dir': job_output_dir,
        'created_at': time.time(),
        'retry_spec': retry_spec,
    }

    await job_queue.put(job_id)

    return {"job_id": job_id, "status": "queued"}

app.router.add_api_route("/api/process", process_endpoint, methods=["POST"], route_class_override=_ProcessRoute)


def _copy_local_file(src: str, dest: str) -> None:
    """Copy a user's file, instantly where the disk supports it.

    Never a hard link: original.mp4 stays in the project for good, so it would
    change or break whenever the user saved over their own file.
    """
    if sys.platform == "darwin":
        # -c clones on APFS (no data copied). It can refuse a file on another
        # drive, which then gets a normal copy.
        if subprocess.run(["/bin/cp", "-c", src, dest], capture_output=True).returncode:
            _check_free_space(os.path.getsize(src))
            shutil.copyfile(src, dest)
        os.chflags(dest, 0)  # a Finder-locked source must not make our copy undeletable
        os.utime(dest)  # the upload sweep goes by age, and a clone keeps the old date
    else:
        _check_free_space(os.path.getsize(src))
        shutil.copyfile(src, dest)


@app.post("/api/local-file")
def hand_over_local_file(request: Request, path: str = Body(..., embed=True)):
    """Desktop app only: take a picked video by path instead of uploading it.

    Reading a path off the wire is only safe from our own Electron process, so
    this needs the secret it generated at launch (never given to the page).
    Without that secret (Docker, browser) the endpoint is off. The reply is a
    one-time token for /api/process, not the path.
    """
    if not LOCAL_FILE_SECRET:
        raise HTTPException(status_code=404)
    sent = request.headers.get("X-Local-File-Secret", "")
    if not hmac.compare_digest(sent.encode(), LOCAL_FILE_SECRET.encode()):
        raise HTTPException(status_code=403)
    token = str(uuid.uuid4())
    dest = os.path.join(UPLOAD_DIR, f"{token}_{os.path.basename(path)}")
    try:
        if not os.path.isabs(path) or not os.path.isfile(path):
            raise HTTPException(status_code=400, detail="Not a file")
        _copy_local_file(path, dest)
    except (HTTPException, OSError, ValueError) as e:
        if os.path.lexists(dest):
            os.remove(dest)
        if isinstance(e, HTTPException):
            raise
        if isinstance(e, OSError) and e.errno == errno.ENOSPC:
            raise HTTPException(507, f"OpenShorts ran out of disk space. {_SPACE_ACTION}") from e
        raise HTTPException(status_code=400, detail=f"Could not copy the file ({type(e).__name__})")
    local_files[token] = dest
    return {"token": token}


@app.get("/api/status/all")
async def get_all_status():
    """List active jobs plus completed projects persisted on disk."""
    for job_id in os.listdir(OUTPUT_DIR):
        if not _safe_job_id(job_id) or job_id in jobs:
            continue
        snap = _load_persisted_result(job_id)
        if snap is not None:
            jobs[job_id] = _job_from_snapshot(snap)

    for job_id in [j for j in jobs if _safe_job_id(j)]:
        _finished_job_folder_gone(job_id)

    projects = []
    for job_id, job in jobs.items():
        if not _safe_job_id(job_id):
            continue
        result = job.get("result") or {}
        projects.append({
            "job_id": job_id,
            "status": job.get("status", "unknown"),
            "clip_count": sum(not (c.get("deleted") or c.get("pending")) for c in result.get("clips") or []),
            "created_at": job.get("created_at"),
            "completed_at": job.get("completed_at"),
        })
    projects.sort(key=lambda item: item.get("created_at") or 0, reverse=True)
    return {"jobs": projects}

@app.get("/api/status/{job_id}")
async def get_status(job_id: str):
    """Return live or persisted job status, including safe failure metadata."""
    if _safe_job_id(job_id) and _finished_job_folder_gone(job_id):
        raise HTTPException(status_code=404, detail="Job not found")
    if job_id not in jobs:
        # Projects persist on disk; rehydrate a finished one whose in-memory
        # state was lost (e.g. server restart) so it stays openable, not "expired".
        # Populate `jobs` (not just return the snapshot) so follow-up edit
        # endpoints — which gate on `job_id in jobs` — keep working on it.
        snap = _load_persisted_result(job_id)
        if snap is None:
            raise HTTPException(status_code=404, detail="Job not found")
        jobs[job_id] = _job_from_snapshot(snap)

    job = jobs[job_id]
    now = time.time()
    started_at = job.get('started_at') or job.get('created_at')
    completed_at = job.get('completed_at')
    duration_seconds = job.get('duration_seconds')
    return {
        "status": job['status'],
        "logs": job['logs'],
        "failure_category": _classify_failure(job),
        "result": _normalize_clip_urls(job.get('result')),
        "created_at": job.get('created_at'),
        "started_at": started_at,
        "completed_at": completed_at,
        "elapsed_seconds": (completed_at or now) - started_at if started_at else None,
        "duration_seconds": duration_seconds,
        "current_stage": job.get("current_stage"),
        "failure_stage": job.get("failure_stage"),
        "failure_code": job.get("failure_code"),
        "failure_provider": job.get("failure_provider"),
        "failure_model": job.get("failure_model"),
        "failure_exit_code": job.get("failure_exit_code"),
        "failure": failures.explain_job(job) if job['status'] == 'failed' else None,
        "retry_from": _retry_point(job_id, job) if job['status'] == 'failed' else None,
    }

def _group_alive(pgid: int) -> bool:
    """Is anything still in this process group? (Signal 0 = liveness probe.)"""
    try:
        os.killpg(pgid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True  # exists, just not ours to signal
    except OSError:
        return False


def kill_process_tree(process, grace_seconds: float = 5.0) -> bool:
    """Stop a job subprocess and everything it spawned. True if it was running.

    The job runs in its own process group (see run_job), so one signal to the
    group reaches main.py AND its ffmpeg/yt-dlp children — which stay in the
    group even after main.py dies and they are reparented.

    Escalation is driven by the GROUP, not by our direct child: main.py can
    exit on SIGTERM while a descendant ignores it, and waiting only on the
    child would return success with that descendant still writing into a
    directory we are about to delete. We reap the child (a zombie is still a
    group member) and keep probing until the group is empty or the grace
    period runs out, then SIGKILL.
    """
    if process is None or process.poll() is not None:
        return False
    if sys.platform == "win32":  # no process groups there; taskkill walks the tree
        subprocess.run(["taskkill", "/T", "/F", "/PID", str(process.pid)],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        with suppress(subprocess.TimeoutExpired):
            process.wait(timeout=grace_seconds)
        return True
    try:
        pgid = os.getpgid(process.pid)
    except (ProcessLookupError, PermissionError, OSError):
        return False
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(pgid, sig)
        except (ProcessLookupError, PermissionError, OSError):
            return True  # already gone
        deadline = time.monotonic() + grace_seconds
        while time.monotonic() < deadline:
            try:
                process.wait(timeout=0.1)  # reap, so it leaves the group
            except subprocess.TimeoutExpired:
                pass
            if not _group_alive(pgid):
                return True
    return True


def kill_job_process(job_id: str) -> bool:
    """kill_process_tree for a job id. Safe on a job that never started."""
    writing = kill_process_tree(_transcript_processes.get(job_id))
    return kill_process_tree((jobs.get(job_id) or {}).get('process')) or writing


@app.delete("/api/jobs/{job_id}")
async def delete_job(job_id: str):
    """Permanently delete a project: its output files + in-memory state. Projects
    are kept until this is called (see cleanup_jobs / JOB_RETENTION_SECONDS)."""
    # rmtree is destructive: only accept a plain, non-reserved single path
    # segment, and verify the resolved path is really inside OUTPUT_DIR.
    if not _safe_job_id(job_id):
        raise HTTPException(status_code=400, detail="Invalid job id")
    out_root = os.path.abspath(OUTPUT_DIR)
    job_path = os.path.abspath(os.path.join(OUTPUT_DIR, job_id))
    if os.path.commonpath([out_root, job_path]) != out_root or job_path == out_root:
        raise HTTPException(status_code=400, detail="Invalid job id")
    # Deleting a running job cancels it. Kill the worker FIRST, then remove
    # the job from `jobs` — otherwise it keeps writing into the directory we
    # are about to delete. A job still sitting in the queue needs no kill:
    # run_job_wrapper looks it up in `jobs` and skips it once it is gone.
    # Blocking waits (up to ~10s worst case) go to a thread so the event loop
    # keeps serving other requests.
    if job_id in jobs:
        # A stopped "more clips" run must not save its finished clips into the
        # folder while it is being removed.
        jobs[job_id]["deleting"] = True
    cancelled = await asyncio.to_thread(kill_job_process, job_id)
    await asyncio.to_thread(_stop_finishing, job_path)
    # `missing`: there was no folder to delete (e.g. it was deleted in Finder /
    # Explorer). The app then asks before dropping the card, since a missing
    # folder can also mean the server is looking in the wrong place.
    missing = not os.path.lexists(job_path)
    removed = os.path.isdir(job_path)
    if removed:
        shutil.rmtree(job_path, ignore_errors=True)
        removed = not os.path.lexists(job_path)
    jobs.pop(job_id, None)
    return {"success": True, "removed": removed, "missing": missing, "cancelled": cancelled}

def _clip_file_names(output_dir: str, base_name: str, clip_number: int, clip: dict) -> list:
    """Every file in a job folder that belongs to one clip: the clip itself, its
    editor source, its framing, any rendered version, uploaded audio or assets.

    Matching is on the "<base>_clip_<n>" stem followed by a non-digit (or the
    end), so clip 1 never picks up clip 10's files. The clip's own URLs are
    added on top, in case an edit renamed something off the pattern."""
    names = set()
    stem = f"{base_name}_clip_{clip_number}"
    pattern = re.compile(rf"^{re.escape(stem)}(\D.*)?$")
    try:
        for name in os.listdir(output_dir):
            if pattern.match(name):
                names.add(name)
    except OSError:
        pass
    for key in ("video_url", "source_url", "framing_url"):
        url = clip.get(key)
        if isinstance(url, str) and "/" in url:
            names.add(unquote(url.rsplit("/", 1)[-1]))
    # Never step outside the job folder, whatever a persisted URL claims.
    return sorted(n for n in names if n and os.path.basename(n) == n)


@app.delete("/api/jobs/{job_id}/clips/{clip_index}")
async def delete_clip(job_id: str, clip_index: int):
    """Permanently delete ONE clip: its files on disk and its entry
    in the project.

    The clip's SLOT is kept (as a tombstone) instead of closing the gap: the
    posting service, the editor and the browser all refer to a clip by its
    position, so renumbering the survivors would quietly point them at the
    wrong video."""
    output_dir = _job_dir(job_id)

    if job_id not in jobs:
        snap = _load_persisted_result(job_id)
        if snap is None:
            raise HTTPException(status_code=404, detail="Job not found")
        jobs[job_id] = _job_from_snapshot(snap)

    result = jobs[job_id].get("result") or {}
    clips = result.get("clips")
    if not isinstance(clips, list) or not (0 <= clip_index < len(clips)):
        raise HTTPException(status_code=404, detail="Clip not found")

    clip = clips[clip_index] or {}
    if clip.get("deleted"):
        return {"success": True, "already_deleted": True, "removed_files": 0}

    if clip.get("pending"):
        raise HTTPException(status_code=409, detail="This clip isn't ready yet.")
    await asyncio.to_thread(_stop_finishing, output_dir, f"_clip_{clip_index + 1}.mp4")

    # 1. The metadata file is the durable record — a "more clips" run rebuilds
    #    the project from it, so the tombstone has to live there too. Written
    #    before any file goes: if this fails, nothing has been deleted.
    names = []
    try:
        with _metadata_lock:
            meta_path, data = _load_metadata(output_dir)
            if data:
                base_name = os.path.basename(meta_path).replace("_metadata.json", "")
                names = _clip_file_names(output_dir, base_name, clip_index + 1, clip)
                shorts = data.get("shorts") or []
                if clip_index < len(shorts) and isinstance(shorts[clip_index], dict):
                    shorts[clip_index]["deleted"] = True
                    _write_json(meta_path, data, indent=2)
    except (OSError, ValueError) as e:
        raise HTTPException(status_code=500, detail=f"Could not delete this clip: {e}")

    # 2. Files on disk.
    out_root = os.path.abspath(output_dir)
    removed = 0
    for name in names:
        path = os.path.abspath(os.path.join(output_dir, name))
        if os.path.commonpath([out_root, path]) != out_root or not os.path.isfile(path):
            continue
        try:
            os.remove(path)
            removed += 1
        except OSError:
            pass

    # 3. In-memory + snapshot.
    clips[clip_index] = {"deleted": True}
    _persist_result(job_id)

    return {"success": True, "removed_files": removed}


# --- Generate more clips (post-hoc, on a COMPLETED job) ---------------------
def _recover_aspect_ratio(output_dir: str, pattern: str = "*.framing.json") -> str:
    """Recover the project's output aspect ratio from an existing clip's
    framing.json (outputWidth/outputHeight -> nearest preset). Defaults to
    '9:16' when nothing readable is found — new clips just use the standard.
    Keep the preset ratios in sync with main.ASPECT_PRESETS."""
    presets = {"9:16": 1080 / 1920, "1:1": 1.0, "4:5": 1080 / 1350, "16:9": 1920 / 1080}
    for fp in sorted(glob.glob(os.path.join(output_dir, pattern))):
        try:
            with open(fp) as f:
                fr = json.load(f)
            w, h = float(fr["outputWidth"]), float(fr["outputHeight"])
            if w > 0 and h > 0:
                target = w / h
                return min(presets, key=lambda k: abs(presets[k] - target))
        except (OSError, ValueError, KeyError, TypeError, ZeroDivisionError, json.JSONDecodeError):
            continue
    return "9:16"


def _clip_finished(scratch_dir: str, stem: str, short: dict) -> bool:
    """True when a "more clips" run completed this clip. main.py writes the
    framing file last (a translated clip then gets its subtitles in it), so a
    whole one means the clip's videos are whole too."""
    path = os.path.join(scratch_dir, stem)
    if not os.path.isfile(path + "_source.mp4") or not (os.path.isfile(path + ".mp4") or os.path.isfile(path + ".finish.json")):
        return False
    try:
        with open(os.path.join(scratch_dir, stem + ".framing.json")) as f:
            framing = json.load(f)
    except (OSError, ValueError):
        return False
    return "subtitles" in framing or not (short.get("translation") or {}).get("cues")


def _merge_more_clips(job_id: str, output_dir: str, meta_path: str, scratch_dir: str) -> tuple:
    """Append the finished clips in scratch_dir to a completed job's results.
    Returns (clips added, clips the run set out to make).

    A clip that did not finish is left out and the ones after it move up, so
    clip N of the metadata is always the file numbered N. The new files are in
    place BEFORE the metadata is rewritten (atomically); if that fails they are
    removed again, so the original clips stay as they were."""
    base_name = os.path.basename(meta_path).replace("_metadata.json", "")

    with open(meta_path) as f:
        data = json.load(f)
    existing = data.get("shorts", [])

    scratch_meta_path, scratch_data = _load_metadata(scratch_dir)
    if scratch_meta_path is None:
        return 0, 0  # stopped before any moment was chosen
    scratch_base = os.path.basename(scratch_meta_path).replace("_metadata.json", "")
    planned = scratch_data.get("shorts", [])
    new_shorts = []
    moves = []  # (src, dest)
    for i, short in enumerate(planned):
        stem = f"{scratch_base}_clip_{i + 1}"
        if not _clip_finished(scratch_dir, stem, short):
            continue
        new_shorts.append(short)
        dest_stem = f"{base_name}_clip_{len(existing) + len(new_shorts)}"
        for suffix in (".mp4", "_source.mp4", ".finish.json", ".cover.jpg", ".framing.json"):
            if os.path.isfile(os.path.join(scratch_dir, stem + suffix)):
                moves.append((os.path.join(scratch_dir, stem + suffix), os.path.join(output_dir, dest_stem + suffix)))
    if not new_shorts:
        return 0, len(planned)

    data["shorts"] = existing + new_shorts
    # The run worked out exact word times around its new clips: keep them.
    if data.get("transcript") and scratch_data.get("transcript"):
        transcription.copy_word_times(
            scratch_data["transcript"], data["transcript"],
            [(float(s["start"]), float(s["end"])) for s in new_shorts])
    # Sum token cost when both runs reported it in the expected shape.
    ec, nc = data.get("cost_analysis"), scratch_data.get("cost_analysis")
    if isinstance(nc, dict):
        if not isinstance(ec, dict):
            # Legacy/failed original had no cost block — adopt the new run's
            # rather than dropping it on the floor.
            data["cost_analysis"] = nc
        else:
            for k in ("input_tokens", "output_tokens", "input_cost", "output_cost", "total_cost"):
                if k in nc:
                    try:
                        ec[k] = ec.get(k, 0) + nc[k]
                    except TypeError:
                        pass

    try:
        for src, dest in moves:
            shutil.move(src, dest)
        # What is left is unfinished: on a full disk this makes room to save.
        shutil.rmtree(scratch_dir, ignore_errors=True)
        _write_json(meta_path, data, indent=2)
    except Exception:
        for _, dest in moves:
            with suppress(OSError):
                os.remove(dest)
        raise

    # Rebuild the in-memory result from the full (merged) shorts list — robust
    # even if the job was resurrected from disk with a partial/empty one.
    job = jobs.get(job_id)
    if job is not None:
        job["result"] = _project_result(job_id, output_dir, meta_path, data)

    return len(new_shorts), len(planned)


# A "more clips" run that shows no progress for this long has hung. There is no
# limit on the whole run: 10 long clips can take hours on a slow computer. The
# longest silence of a healthy run is one AI request (llm.TIMEOUT, 10 minutes).
MORE_CLIPS_STALL_SECONDS = 30 * 60


def _more_clips_progress(job_id: str, scratch_dir: str):
    """A value that changes for as long as the run is getting somewhere: new log
    lines, or files that appear and grow. "still running" lines don't count,
    main.py prints those for a hung ffmpeg too."""
    logs = (jobs.get(job_id) or {}).get("logs") or []
    lines = sum(1 for line in logs if " still running (" not in line)
    sizes = []
    for path in glob.glob(os.path.join(glob.escape(scratch_dir), "*")):
        with suppress(OSError):  # a temporary file that was just removed
            sizes.append((path, os.path.getsize(path)))
    return lines, sorted(sizes)


def _more_clips_summary(added: int, planned: int, code: Optional[str], stalled: bool,
                        provider: Optional[str] = None) -> str:
    """The last log line of a run, also shown above the clips (App.jsx)."""
    if added and added == planned:
        return f"Added {added} new clip(s)."
    if stalled:
        why = f" because the work stood still for {MORE_CLIPS_STALL_SECONDS // 60} minutes"
    elif code == "disk_full":
        why = " because the disk is full"
    elif code == "provider_invalid_response":
        why = " because the AI found no usable new moments"
    else:
        cause = failures.reason(code, provider)
        why = f". {cause}" if cause else ""
    if added:
        return f"Added {added} new clip(s). {planned - added} more could not be finished{why}."
    return f"No new clips were added{why}. Your existing clips are unchanged."


def _is_trailer_project(meta: dict) -> bool:
    return any("trailer_captions" in short for short in meta.get("shorts") or [])


def _another_trailer_args(meta: dict) -> list:
    """main.py options for one more trailer, made like the project's first ones."""
    asked = meta.get("trailer") or {}  # missing in projects made before this existed
    made = []
    for short in meta.get("shorts") or []:
        topic = ((short.get("trailer_debug") or {}).get("notes") or {}).get("topic")
        if topic:
            opening = short.get("trailer_opening")
            made.append(f'{topic} (opens with "{opening}")' if opening else topic)
    args = ["--mode", "trailer", "--trailers-made", json.dumps(made, ensure_ascii=False)]
    if asked.get("pace"):
        args += ["--trailer-pace", asked["pace"]]
    if asked.get("title"):
        args += ["--trailer-title", asked["title"]]
    if asked.get("notes"):
        args += ["--moment-prompt", asked["notes"]]
    if asked.get("smart_placement", True):
        args.append("--smart-placement")
    return args


def _more_clips_worker(job_id: str, ai: "llm.LLMSettings"):
    """Blocking worker (runs in an executor thread): spawn main.py in more-clips
    mode, stream its logs into the job, then merge the clips it finished, also
    when the run failed or was stopped partway. Always lands the job back on
    'completed' — a failed run must never damage existing results."""
    output_dir = os.path.join(OUTPUT_DIR, job_id)
    original_path = os.path.join(output_dir, "original.mp4")
    scratch_dir = os.path.join(output_dir, f"more_{uuid.uuid4().hex[:8]}")

    def _log(msg):
        j = jobs.get(job_id)
        if j is not None:
            j.setdefault("logs", []).append(msg)
        print(f"📝 [more-clips {job_id}] {msg}")

    if job_id not in jobs:
        return  # deleted while waiting for a slot
    try:
        # Left behind when the app was killed during an earlier run.
        for leftover in glob.glob(os.path.join(glob.escape(output_dir), "more_" + "[0-9a-f]" * 8)):
            shutil.rmtree(leftover, ignore_errors=True)
        os.makedirs(scratch_dir, exist_ok=True)
        meta_path, meta = _load_metadata(output_dir)
        if meta is None:
            _log("No metadata found; keeping existing clips unchanged.")
            return
        transcript = meta.get("transcript")
        if transcript and transcript.get("partial"):
            _log("Transcribing the rest of the video first...")
            _complete_transcript(job_id)
            meta_path, meta = _load_metadata(output_dir)
            transcript = meta.get("transcript")
        # Parse defensively: one malformed clip shouldn't abort the whole run.
        # A range we fail to parse just isn't excluded (the overlap post-filter
        # in main.py is the backstop).
        exclude_ranges = []
        for s in meta.get("shorts", []):
            try:
                exclude_ranges.append([float(s["start"]), float(s["end"])])
            except (KeyError, TypeError, ValueError):
                continue

        transcript_path = os.path.join(scratch_dir, "transcript.json")
        exclude_path = os.path.join(scratch_dir, "exclude_ranges.json")
        with open(transcript_path, "w") as f:
            json.dump(transcript, f)
        with open(exclude_path, "w") as f:
            json.dump(exclude_ranges, f)

        aspect_ratio = _recover_aspect_ratio(output_dir)
        cmd = [
            sys.executable, "-u", "main.py",
            "-i", original_path,
            "-o", scratch_dir,
            "--transcript-file", transcript_path,
            "--exclude-ranges", exclude_path,
            "--aspect-ratio", aspect_ratio,
        ]
        # A project made with translated captions gets translated new clips too.
        tr = meta.get("translate_clips") or {}
        if tr.get("target_language"):
            cmd += ["--translate-clips",
                    "--source-language", _language_arg(tr.get("source_language"), "auto"),
                    "--target-language", _language_arg(tr.get("target_language"), "English")]
            if tr.get("notes"):
                cmd += ["--translate-notes", tr["notes"]]
        is_trailer = _is_trailer_project(meta)
        if is_trailer:
            cmd += _another_trailer_args(meta)
        env = os.environ.copy()
        llm.settings_to_env(ai, env)

        _log("Looking for a different trailer in the episode..." if is_trailer else
             f"Analyzing the transcript for new viral moments (excluding {len(exclude_ranges)} existing range(s))...")
        # Own process group and registered on the job, so a cancel stops it and
        # its ffmpeg children (see run_job).
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env, cwd=os.getcwd(),
                                start_new_session=True)
        job = jobs.get(job_id)
        if job is None:
            kill_process_tree(proc)
            return
        job["process"] = proc
        job["failure_code"] = None  # set again from this run's own log
        # Reuse the run_job log pump: reads the child's merged stdout into logs.
        t_log = threading.Thread(target=enqueue_output, args=(proc.stdout, job_id))
        t_log.daemon = True
        t_log.start()

        # Counts seconds awake, so a computer that slept is not taken for a hang.
        progress, quiet, stalled = None, 0, False
        while proc.poll() is None:
            time.sleep(1)
            latest = _more_clips_progress(job_id, scratch_dir)
            quiet = quiet + 1 if latest == progress else 0
            progress = latest
            if quiet >= MORE_CLIPS_STALL_SECONDS:
                stalled = True
                kill_process_tree(proc)
        t_log.join(timeout=5)
        if job.get("deleting"):
            return

        added, planned = _merge_more_clips(job_id, output_dir, meta_path, scratch_dir)
        summary = _more_clips_summary(added, planned, job.get("failure_code"), stalled, job.get("failure_provider"))
        _log(summary.replace("clip", "trailer") if is_trailer else summary)
    except Exception as e:
        full = isinstance(e, OSError) and e.errno == errno.ENOSPC
        _log(f"⚠️ {e}")
        _log(_more_clips_summary(0, 0, "disk_full" if full else None, False))
    finally:
        job = jobs.get(job_id)
        if job is not None:
            job["status"] = "completed"
            job["completed_at"] = time.time()
        # Before the snapshot: on a full disk this makes room for it.
        shutil.rmtree(scratch_dir, ignore_errors=True)
        if not (job or {}).get("deleting"):
            _persist_result(job_id)


async def _run_more_clips_task(job_id: str, ai: "llm.LLMSettings"):
    # Same semaphore as run_job: this is just as heavy, so it counts against MAX_CONCURRENT_JOBS.
    async with concurrency_semaphore:
        await asyncio.to_thread(_more_clips_worker, job_id, ai)


RETRY_STAGE_LABELS = {
    "clips": "Retrying the clips that are not finished (keeping the finished ones)...",
    "analyze": "Retrying from clip detection (reusing the downloaded video and transcript)...",
    "transcribe": "Retrying from transcription (reusing the downloaded video)...",
    "download": "Retrying from the start (the video was not downloaded yet)...",
}


def _retry_has_saved_data(output_dir: str, job: dict) -> bool:
    """Fail closed when a retry could replace anything beyond its checkpoints."""
    if job.get("result") is not None:
        return True

    snapshot_path = os.path.join(output_dir, "result.json")
    if os.path.lexists(snapshot_path):
        try:
            with open(snapshot_path) as f:
                snapshot = json.load(f)
            if not isinstance(snapshot, dict) or snapshot.get("result") is not None:
                return True
        except (OSError, ValueError):
            return True

    allowed = {"result.json", RESUME_FILE, "resume_transcript.json", RUN_LOCK_FILE}
    source = _resume_source(output_dir, _read_resume(output_dir))
    if source and os.path.dirname(os.path.abspath(source)) == os.path.abspath(output_dir):
        name = os.path.basename(source)
        # These names may also be written by the clip or trailer pipeline.
        if "_clip_" not in name and not name.startswith(("clip_", "trailer_seg_")):
            allowed.add(name)

    # A reply saved during a failed AI request is diagnostic, not an edit, and
    # an interrupted yt-dlp download leaves partial and not yet merged files.
    # A .json.tmp never replaced the file it was written for.
    disposable = re.compile(r"ai_reply_attempt_\d+\.txt|.*\.json\.tmp|.*\.(part|part-Frag\d+|ytdl|f\d+\.\w+)")
    try:
        return any(
            name not in allowed and not disposable.fullmatch(name)
            for name in os.listdir(output_dir)
        )
    except OSError:
        return True


# What main.py may leave behind of a clip it did not finish.
_UNFINISHED_CLIP_FILES = (".mp4", "_source.mp4", "_temp_video.mp4", "_temp_audio.aac",
                          "_temp_merged.mp4", "_temp_framing.json", "_temp_framing.json.tmp",
                          ".finish.json", ".cover.jpg", "_cutout.webm", "_room.jpg")


def _clips_to_make(output_dir: str):
    """(metadata path, numbers of the clips a failed job still has to make), or
    None when anything about its saved clips is unclear and Retry must not run.

    main.py writes a clip's framing file last, so a clip that has one is
    finished, and may have been edited since. Only clips without one, and
    without any sign of an edit, are made again."""
    try:
        if len(glob.glob(os.path.join(glob.escape(output_dir), "*_metadata.json"))) != 1:
            return None
        meta_path, data = _load_metadata(output_dir)
        if not data["shorts"] or not isinstance(data["transcript"], dict):
            return None
        base_name = os.path.basename(meta_path).removesuffix("_metadata.json")
        source = os.path.basename(_resume_source(output_dir, _read_resume(output_dir)))
        numbers = []
        for number, clip in enumerate(data["shorts"], 1):
            if clip.get("deleted"):
                continue
            stem = f"{base_name}_clip_{number}"
            path = os.path.join(output_dir, stem)
            if os.path.lexists(path + ".framing.json"):
                with open(path + ".framing.json") as f:
                    framing = json.load(f)
                # The editor saves "clips" in place of "segments".
                if not (framing.get("clips") or framing.get("segments")) \
                        or not media_duration(path + "_source.mp4") \
                        or not (media_duration(path + ".mp4") or os.path.isfile(path + ".finish.json")):
                    return None
                continue
            leftovers = {stem + suffix for suffix in _UNFINISHED_CLIP_FILES} - {source}
            if clip.get("video_url") or not set(_clip_file_names(output_dir, base_name, number, clip)) <= leftovers:
                return None
            numbers.append(number)
        return meta_path, numbers
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return None


@app.post("/api/jobs/{job_id}/retry")
async def retry_job(job_id: str, request: Request):
    """Rerun a FAILED job from the stage it reached, with the AI key/model in
    this request's headers (so a fixed key or a different model applies).
    Returns {status: queued}; the frontend polls /api/status."""
    output_dir = _job_dir(job_id)
    ai = _request_ai(request)
    if not os.path.isdir(output_dir):
        raise HTTPException(status_code=404, detail="Job not found")

    job = jobs.get(job_id)
    if job is None:
        await get_status(job_id)  # rehydrates jobs[job_id] from result.json
        job = jobs[job_id]
    if job.get("status") in ("queued", "processing"):
        raise HTTPException(status_code=409, detail="This project is already processing.")
    if job.get("status") != "failed":
        raise HTTPException(status_code=400, detail="Only a failed project can be retried.")

    point = _retry_point(job_id, job)
    to_make = await asyncio.to_thread(_clips_to_make, output_dir) if point == "clips" else None
    if jobs.get(job_id) is not job or job.get("status") != "failed":
        raise HTTPException(status_code=409, detail="This project is already processing.")
    if _still_running(output_dir):
        raise HTTPException(status_code=409, detail="This project is still being worked on. Try again in a few minutes.")
    if to_make is None and _retry_has_saved_data(output_dir, job):
        raise HTTPException(
            status_code=409,
            detail=("Retry was stopped to protect this project's saved clips and edits. "
                    f"Your files are still in: {os.path.abspath(output_dir)}. "
                    "Keep this folder, and start a new project with the original video to try again."),
        )

    if point is None:
        raise HTTPException(status_code=400, detail="This project can't be retried: its video is no longer on this computer. Start a new job instead.")

    spec = job["retry_spec"]
    engine = spec.get("transcription_engine") or "whisper"
    soniox_key = request.headers.get("X-Soniox-Key")
    if point not in ("clips", "analyze") and engine == "soniox" and not soniox_key:
        raise HTTPException(status_code=400, detail="Missing X-Soniox-Key header")

    cmd = [sys.executable, "-u", "main.py", "--claim-folder"]
    if point == "download":
        cmd.extend(spec["input_args"])
    else:
        resume = _read_resume(output_dir)
        cmd.extend(["-i", _resume_source(output_dir, resume)])
        if resume.get("video_title"):
            cmd.extend(["--video-title", str(resume["video_title"])])
        if resume.get("input_owned"):
            cmd.append("--input-owned")
        if to_make:
            meta_path, numbers = to_make
            cmd.extend(["--finish-clips", meta_path, "--clip-numbers", ",".join(map(str, numbers))])
        elif point == "analyze":
            cmd.extend(["--transcript-file", _resume_transcript(output_dir, resume)])
    cmd.extend(spec.get("option_args") or [])
    cmd.extend(["-o", output_dir])
    retry_env = _job_env(ai, engine, soniox_key)
    if "translate" in (spec.get("option_args") or []):
        # The Translate editor plays and burns from the kept original.
        retry_env["OPENSHORTS_KEEP_ORIGINAL"] = "1"

    job.update({
        "status": "queued",
        "logs": [RETRY_STAGE_LABELS[point]],
        "result": job.get("result") if to_make else None,
        "current_stage": None,
        "last_started_stage": None,
        "failure_stage": None,
        "failure_code": None,
        "failure_provider": None,
        "failure_model": None,
        "failure_exit_code": None,
        "cmd": cmd,
        "env": retry_env,
        "output_dir": output_dir,
        "created_at": job.get("created_at") or time.time(),
        "started_at": None,
        "completed_at": None,
        "duration_seconds": None,
    })
    await job_queue.put(job_id)
    return {"job_id": job_id, "status": "queued", "retry_from": point}


@app.post("/api/jobs/{job_id}/more-clips")
async def more_clips(job_id: str, request: Request):
    """Generate additional viral clips for a COMPLETED job from its saved
    transcript, excluding ranges already used, and append them to the results.
    Returns immediately; the frontend polls /api/status as usual."""
    ai = _request_ai(request)
    output_dir = _job_dir(job_id)
    if not os.path.isdir(output_dir):
        raise HTTPException(status_code=404, detail="Job not found")

    if not os.path.isfile(os.path.join(output_dir, "original.mp4")):
        raise HTTPException(status_code=400, detail="The original video is no longer available for this project. Process the video again to generate more clips.")

    try:
        _, meta = _load_metadata(output_dir)
    except (OSError, ValueError):
        raise HTTPException(status_code=400, detail="Could not read this project's clip metadata.")
    if meta is None:
        raise HTTPException(status_code=400, detail="This project has no saved clip metadata to build on.")
    if not meta.get("transcript"):
        raise HTTPException(status_code=400, detail="This project was created before transcripts were saved, so more clips can't be generated. Process the video again.")

    # Reject a second run while one is in flight. Two concurrent workers would
    # both renumber new clips from the same existing count and clobber each
    # other's files/metadata — the frontend button guards one tab, but this is
    # the trust boundary (two tabs, a retry, or a direct API call).
    job = jobs.get(job_id)
    if job is not None and job.get("status") in ("queued", "processing"):
        raise HTTPException(status_code=409, detail="This project is already processing. Wait for it to finish, then try again.")

    # Resurrect / patch the in-memory job (it may be gone after a restart) so it
    # keeps showing the existing clips while the new ones are generated.
    if job is None:
        job = jobs[job_id] = _job_from_snapshot(_load_persisted_result(job_id) or {})
    elif job.get("result") is None:
        snap = _load_persisted_result(job_id)
        if snap:
            job["result"] = snap.get("result")
    job.setdefault("logs", [])
    job["status"] = "processing"
    job["logs"].append("Generating more clips...")

    asyncio.create_task(_run_more_clips_task(job_id, ai))
    return {"status": "processing"}


from editor import VideoEditor
# --- "Extend a clip": pull an arbitrary section of the full original into a short ---

def _probe_media(path: str) -> dict:
    """Video + audio stream parameters of a media file, for matching an
    extension segment to the clip's editor source before concatenation."""
    info = ffprobe_json(path)
    v = next((s for s in info.get("streams", []) if s.get("codec_type") == "video"), {})
    a = next((s for s in info.get("streams", []) if s.get("codec_type") == "audio"), {})
    # fps from "num/den" avg_frame_rate (fall back to r_frame_rate).
    fps = 30.0
    for key in ("avg_frame_rate", "r_frame_rate"):
        rate = v.get(key)
        if rate and "/" in rate:
            num, den = rate.split("/")
            try:
                if float(den) != 0:
                    fps = float(num) / float(den)
                    break
            except ValueError:
                pass
    duration = 0.0
    try:
        duration = float(info.get("format", {}).get("duration") or 0.0)
    except (ValueError, TypeError):
        pass
    return {
        "width": int(v.get("width") or 0),
        "height": int(v.get("height") or 0),
        "fps": fps,
        "audio_rate": int(a.get("sample_rate") or 48000) if a else 48000,
        "audio_channels": int(a.get("channels") or 2) if a else 2,
        "duration": duration,
    }


def _probe_frame_count(path: str, fps: float) -> int:
    """Number of video frames in a file. Prefers the container's nb_frames, then
    an exact decoded count, then duration×fps — so the appended clip's source
    range lands on the real concat boundary."""
    info = ffprobe_json(path)
    v = next((s for s in info.get("streams", []) if s.get("codec_type") == "video"), {})
    nb = v.get("nb_frames")
    if nb and str(nb).isdigit() and int(nb) > 0:
        return int(nb)
    # Exact decoded count (slower, but _source clips are short).
    try:
        out = subprocess.check_output([
            "ffprobe", "-v", "quiet", "-select_streams", "v:0",
            "-count_frames", "-show_entries", "stream=nb_read_frames",
            "-of", "default=nokey=1:noprint_wrappers=1", path,
        ], stderr=subprocess.DEVNULL).decode().strip()
        if out.isdigit() and int(out) > 0:
            return int(out)
    except (subprocess.CalledProcessError, OSError):
        pass
    dur = _probe_media(path)["duration"]
    return max(1, round(dur * (fps or 30.0)))


def _load_framing(output_dir: str, clip_index: int) -> dict:
    """The clip's saved framing, or {} when it is missing or unreadable."""
    for path in glob.glob(os.path.join(output_dir, f"*_clip_{clip_index + 1}.framing.json")):
        try:
            with open(path) as f:
                framing = json.load(f)
            return framing if isinstance(framing, dict) else {}
        except (OSError, ValueError):
            break
    return {}


def _clip_caption_origin(output_dir: str, clip_index: int):
    """(captionsOriginFrame, source fps) for a clip, read from its framing.json.
    captionsOriginFrame is the padded-source frame that the clip's absolute start
    maps to — the anchor caption ms are measured against."""
    framing = _load_framing(output_dir, clip_index)
    origin = framing.get("captionsOriginFrame", framing.get("clipInFrame", 0)) or 0
    fps = (framing.get("source") or {}).get("fps") or 30.0
    return int(origin), float(fps)


def _caption_words(transcript: dict, start_sec: float, end_sec: float, to_ms) -> list:
    """Caption words spoken in [start_sec, end_sec); to_ms maps an absolute second
    to the caption's own time."""
    captions = []
    for w in translate_mod.clip_transcript(transcript, start_sec, end_sec)["segments"][0]["words"]:
        cap = {"text": w.get("word", "").strip(), "startMs": to_ms(w["start"]), "endMs": to_ms(w["end"])}
        # Only Soniox tags each word with its language.
        if w.get("language"):
            cap["language"] = w["language"]
        captions.append(cap)
    return captions


def _extension_caption_words(ext: dict, transcript: dict, captions_origin: int, src_fps: float):
    """Caption words for one appended section, timed in the SAME ms axis the
    editor uses (relative to captionsOriginFrame). An extension's audio sits at
    padded-source frame `frameOffset`, so a transcript word at absolute time t
    (start_sec ≤ t < end_sec) lands at frame `frameOffset + (t - start_sec)*fps`;
    inverting the editor's frame↔ms formula gives its startMs/endMs, so the word
    highlights exactly when it is spoken in the appended footage."""
    start_sec = float(ext.get("start_sec", 0.0))
    end_sec = float(ext.get("end_sec", 0.0))
    frame_offset = int(ext.get("frameOffset", 0))

    def to_ms(t):
        frame = frame_offset + round((t - start_sec) * src_fps)
        return int((frame - captions_origin) / src_fps * 1000)
    return _caption_words(transcript, start_sec, end_sec, to_ms)


class ExtendClipRequest(BaseModel):
    start_sec: float
    end_sec: float


EXTEND_MAX_SECONDS = 120.0


@app.get("/api/waveform")
def get_waveform(url: str, buckets: int = Query(240, ge=1, le=5000)):
    """Loudness of a project's video or sound file, for the editor's timeline.
    `url` is its /videos/ path."""
    path = os.path.join(OUTPUT_DIR, unquote(url).removeprefix("/videos/"))
    try:
        if not url.startswith("/videos/") or not _inside(OUTPUT_DIR, path) or not os.path.isfile(path):
            raise HTTPException(status_code=404, detail="File not found")
        return {"peaks": sound_peaks(path, buckets)}
    except (OSError, ValueError) as e:
        raise HTTPException(status_code=422, detail=f"Could not read the sound: {e}")


# "Don't clip" with a short trim transcribes only the trimmed part of a long
# video (main.transcribe_part). The rest is written down here, once, the first
# time something needs it: the Extend picker, or "Generate more clips".
_transcript_fills: Dict[str, Dict] = {}  # job_id -> {"status": "running"|"error", ...}
_transcript_processes: Dict[str, subprocess.Popen] = {}
_transcript_fill_lock = threading.Lock()
# Held while a project's metadata file is read, changed and written back, so an
# edit saved while the rest is being written down is never lost.
_metadata_lock = threading.Lock()


def _complete_transcript(job_id: str) -> None:
    """Make sure the project's saved transcript covers the whole video.
    Blocking (minutes on a long video). Raises when it could not be done; the
    partial transcript then stays as it was."""
    output_dir = os.path.join(OUTPUT_DIR, job_id)
    with _transcript_fill_lock:
        transcript = _load_metadata(output_dir)[1].get("transcript") or {}
        partial = transcript.get("partial")
        if not partial:
            return
        out = os.path.join(output_dir, ".full_transcript.json")
        env = os.environ.copy()
        if partial.get("backend"):
            env["WHISPER_BACKEND"] = partial["backend"]
        try:
            _write_json(out, transcript)
            proc = subprocess.Popen(
                [sys.executable, "-u", os.path.join(os.path.dirname(os.path.abspath(__file__)), "main.py"),
                 "-i", os.path.join(output_dir, "original.mp4"),
                 "--complete-transcript", out],
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env, start_new_session=True)
            _transcript_processes[job_id] = proc  # deleting the project stops it
            if not os.path.isdir(output_dir):  # deleted just now
                kill_process_tree(proc)
            log, _ = proc.communicate()
            if proc.returncode != 0:
                raise RuntimeError(f"transcription failed: {log.decode(errors='replace')[-500:]}")
            with open(out) as f:
                full = json.load(f)
            # Read again: the project may have been edited meanwhile.
            with _metadata_lock:
                meta_path, meta = _load_metadata(output_dir)
                meta["transcript"] = full
                _write_json(meta_path, meta, indent=2)
        finally:
            _transcript_processes.pop(job_id, None)
            with suppress(OSError):
                os.remove(out)


@app.post("/api/source-transcript/{job_id}/complete")
async def complete_source_transcript(job_id: str):
    """Start writing down the rest of a partly transcribed video. Poll
    GET /api/source-transcript/{job_id} until "partial" is null."""
    if not _safe_job_id(job_id):
        raise HTTPException(status_code=400, detail="Invalid job id")
    if not os.path.isfile(os.path.join(OUTPUT_DIR, job_id, "original.mp4")):
        raise HTTPException(status_code=409, detail="Original video not available for this project.")
    if (_transcript_fills.get(job_id) or {}).get("status") == "running":
        return {"status": "running"}
    _transcript_fills[job_id] = {"status": "running"}

    async def work():
        try:
            async with concurrency_semaphore:  # heavy work: takes a job's place
                await asyncio.get_running_loop().run_in_executor(None, _complete_transcript, job_id)
            _transcript_fills.pop(job_id, None)
        except Exception as e:  # noqa: BLE001 - shown in the picker
            print(f"⚠️ Could not finish the transcript of job {job_id}: {e}")
            _transcript_fills[job_id] = {"status": "error"}

    asyncio.create_task(work())
    return {"status": "running"}


@app.get("/api/source-transcript/{job_id}")
async def get_source_transcript(job_id: str):
    """Full-video transcript (segments with word-level, ABSOLUTE-second timings)
    plus the original duration and whether original.mp4 is available — powers the
    Extend-a-clip picker."""
    output_dir = _job_dir(job_id)
    _, data = _load_metadata(output_dir)
    if data is None:
        raise HTTPException(status_code=404, detail="Metadata not found")
    transcript = data.get("transcript")
    if not transcript:
        raise HTTPException(status_code=400, detail="Transcript not found in metadata")

    original_path = os.path.join(output_dir, "original.mp4")
    has_original = os.path.exists(original_path)
    duration = 0.0
    if has_original:
        duration = (await asyncio.to_thread(_probe_media, original_path))["duration"]
    if not duration:
        # Fall back to the last transcript word so the picker still renders a range
        # even if the original probe is momentarily unavailable.
        for segment in transcript.get("segments", []):
            for w in segment.get("words", []):
                duration = max(duration, float(w.get("end", 0.0)))

    segments = []
    for segment in transcript.get("segments", []):
        words = [
            {"text": w.get("word", "").strip(), "start": float(w["start"]), "end": float(w["end"])}
            for w in segment.get("words", [])
            if w.get("start") is not None and w.get("end") is not None
        ]
        if words:
            segments.append({
                "start": words[0]["start"],
                "end": words[-1]["end"],
                "words": words,
            })

    return {
        "hasOriginal": has_original,
        "duration": duration,
        "language": transcript.get("language", "en"),
        "segments": segments,
        # {start, end} when only the trimmed part (and its surroundings) is
        # written down so far.
        "partial": transcript.get("partial"),
        "completing": (_transcript_fills.get(job_id) or {}).get("status"),
    }


def _clip_translation(output_dir: str, clip_index: int):
    """The clip's translation settings ({target_language, ...}) when it was made
    with "Translate captions", else None."""
    try:
        _, data = _load_metadata(output_dir)
    except (OSError, ValueError):
        return None
    if data is None:
        return None
    shorts = data.get("shorts") or []
    if not (0 <= clip_index < len(shorts)) or not shorts[clip_index].get("translation"):
        return None
    return {**(data.get("translate_clips") or {}), **shorts[clip_index]["translation"]}


def _translated_extension_words(ext: dict, cues: list, captions_origin: int, src_fps: float):
    """Translated subtitle words for an appended section, on the editor's ms
    axis (see _extension_caption_words). Cue numbers are offset by the section's
    frame position so they never join a subtitle already in the clip."""
    frame_offset = int(ext.get("frameOffset", 0))
    words = []
    for w in translate_mod.cue_caption_words(cues):
        fs = frame_offset + round(w["startMs"] / 1000 * src_fps)
        fe = frame_offset + round(w["endMs"] / 1000 * src_fps)
        words.append({
            "text": w["text"],
            "startMs": int((fs - captions_origin) / src_fps * 1000),
            "endMs": int((fe - captions_origin) / src_fps * 1000),
            "cue": frame_offset * 1000 + w["cue"],
        })
    return words


def _run_extend_task(task_id: str, job_id: str, clip_index: int, start_sec: float, end_sec: float,
                     ai: Optional["llm.LLMSettings"] = None):
    """Cut [start_sec, end_sec) from original.mp4, re-encode it to match the
    clip's editor source exactly, append it to the end of that _source.mp4, and
    record the extension so captions/framing can reference the appended frames.
    Runs in a BackgroundTask; updates extend_tasks[task_id]."""
    def _fail(msg):
        with extend_tasks_lock:
            prev = extend_tasks.get(task_id, {})
            extend_tasks[task_id] = {**prev, "status": "error", "error": msg}

    tmp_paths = []
    try:
        from ffmpeg_utils import concat_command, video_codec_args, write_concat_list  # matches how _source.mp4 was encoded

        output_dir = os.path.join(OUTPUT_DIR, job_id)
        original_path = os.path.join(output_dir, "original.mp4")
        source_matches = glob.glob(os.path.join(output_dir, f"*_clip_{clip_index + 1}_source.mp4"))
        if not source_matches:
            return _fail("Editor source for this clip was not found.")
        source_path = source_matches[0]

        src = _probe_media(source_path)
        width, height, fps = src["width"], src["height"], src["fps"]
        if not width or not height:
            return _fail("Could not read the clip source video parameters.")

        old_frames = _probe_frame_count(source_path, fps)

        # The picker only offers what is written down, but never add a section
        # without its captions.
        partial = None
        if glob.glob(os.path.join(output_dir, "*_metadata.json")):
            partial = (_load_metadata(output_dir)[1].get("transcript") or {}).get("partial")
        if partial and not (partial["start"] <= start_sec and end_sec <= partial["end"]):
            try:
                _complete_transcript(job_id)
            except Exception as e:  # noqa: BLE001 - nothing changed yet
                return _fail(f"Could not transcribe the added part: {str(e)[-200:]}")

        # 0. A translated clip gets the added part translated too. Done first,
        # so a translation problem fails before the clip's source is changed.
        cues = None
        refined = (_load_metadata(output_dir)[1] or {}).get("transcript") or {}
        # Only the clips' own words have exact times so far. Work out the added
        # ones first: the cut has to follow them, or it can lose half a word.
        start_sec, end_sec = transcription.refine_ranges(original_path, refined, [(start_sec, end_sec)])[0]
        translation = _clip_translation(output_dir, clip_index)
        if translation and ai is not None:
            try:
                cues = translate_mod.translate_clip(
                    refined, start_sec, end_sec, llm.make_client(ai), ai.model,
                    source=translation.get("source_language") or "auto",
                    target=translation.get("target_language") or "English",
                    max_wait=translate_mod.INTERACTIVE_MAX_WAIT,
                )
            except Exception as e:  # noqa: BLE001 — surface it; nothing changed yet
                return _fail(f"Could not translate the added part: {str(e)[:200]}")

        # 1. Cut + re-encode the requested section to match the editor source.
        seg_path = os.path.join(output_dir, f".extend_{task_id}_seg.mp4")
        tmp_paths.append(seg_path)
        vf = (
            f"scale={width}:{height}:force_original_aspect_ratio=decrease,"
            f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps={fps}"
        )
        seg_cmd = [
            "ffmpeg", "-y",
            "-ss", str(start_sec), "-to", str(end_sec),
            "-i", original_path,
            "-vf", vf,
            *video_codec_args("intermediate", keyframe_interval=15),
            "-c:a", "aac", "-ar", str(src["audio_rate"]), "-ac", str(src["audio_channels"]),
            seg_path,
        ]
        res = subprocess.run(seg_cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        if res.returncode != 0 or not os.path.exists(seg_path) or os.path.getsize(seg_path) == 0:
            return _fail("Failed to cut the selected section from the original video.")

        # 2. Concat the segment onto the end of the editor source.
        list_path = os.path.join(output_dir, f".extend_{task_id}_list.txt")
        tmp_paths.append(list_path)
        write_concat_list(list_path, [source_path, seg_path])
        combined_path = os.path.join(output_dir, f".extend_{task_id}_out.mp4")
        tmp_paths.append(combined_path)

        def _concat(reencode):
            cmd = concat_command(list_path, combined_path, reencode)
            return subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)

        cat = _concat(reencode=False)
        if cat.returncode != 0 or not os.path.exists(combined_path) or os.path.getsize(combined_path) == 0:
            cat = _concat(reencode=True)
            if cat.returncode != 0 or not os.path.exists(combined_path) or os.path.getsize(combined_path) == 0:
                return _fail("Failed to append the selected section to the clip.")

        # 3. Swap the combined file in for the editor source, atomically.
        with _finish_lock:  # Windows can't replace a file that is being read
            os.replace(combined_path, source_path)
        tmp_paths.remove(combined_path)
        new_frames = _probe_frame_count(source_path, fps)
        if new_frames <= old_frames:
            return _fail("The extended source did not grow — nothing was added.")

        # 4. Record the extension + build caption words for the appended range.
        origin, src_fps = _clip_caption_origin(output_dir, clip_index)
        words = []
        ext_record = {
            "start_sec": start_sec,
            "end_sec": end_sec,
            "frameOffset": old_frames,
            "frames": new_frames - old_frames,
        }
        with _metadata_lock:
            meta_path, data = _load_metadata(output_dir)
            transcription.copy_word_times(refined, (data or {}).get("transcript") or {}, [(start_sec, end_sec)])
            shorts = (data or {}).get("shorts", [])
            if 0 <= clip_index < len(shorts):
                shorts[clip_index].setdefault("extensions", []).append(ext_record)
                _write_json(meta_path, data, indent=2)
        if data is not None:
            transcript = data.get("transcript") or {}
            if cues is not None:
                words = _translated_extension_words(ext_record, cues, origin, src_fps)
            else:
                words = _extension_caption_words(ext_record, transcript, origin, src_fps)

        # 5. Reframe the appended frames the same way the pipeline framed the
        # original clip (scene detection + face tracking + smoothed camera),
        # via an analysis-only subprocess. On any failure the editor falls
        # back to inserting a plain fill clip, as before.
        analysis = None
        try:
            aspect = _recover_aspect_ratio(output_dir, f"*_clip_{clip_index + 1}.framing.json")
            analysis_path = os.path.join(output_dir, f".extend_{task_id}_analysis.json")
            tmp_paths.append(analysis_path)
            cmd = [
                sys.executable, "-u", os.path.join(os.path.dirname(os.path.abspath(__file__)), "main.py"),
                "-i", source_path,
                "--analyze-start", str(old_frames), "--analyze-end", str(new_frames),
                "--aspect-ratio", aspect, "--analysis-out", analysis_path,
            ]
            proc = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=540)
            if proc.returncode == 0 and os.path.exists(analysis_path):
                with open(analysis_path) as f:
                    analysis = json.load(f)
            else:
                print(
                    f"⚠️ Reframe analysis failed (exit code {proc.returncode}) for job {job_id} "
                    f"clip {clip_index}: {proc.stderr.decode(errors='replace')[-2000:]}"
                )
        except Exception as e:  # noqa: BLE001 — log and fall back to a plain clip
            print(f"⚠️ Reframe analysis raised for job {job_id} clip {clip_index}: {e}")
            analysis = None

        new_clips = None
        if analysis and analysis.get("segments"):
            new_clips = [
                {
                    "sourceStart": max(old_frames, int(seg["startFrame"])),
                    "sourceEnd": min(new_frames, int(seg["endFrame"])),
                    "layout": seg.get("layout", "fill"),
                    "trackedFaceIds": seg.get("trackedFaceIds", []),
                    "cameraKeyframes": seg.get("cameraKeyframes", []),
                    "manualCrop": None,
                }
                for seg in analysis["segments"]
                if min(new_frames, int(seg["endFrame"])) > max(old_frames, int(seg["startFrame"]))
            ] or None

        with extend_tasks_lock:
            prev = extend_tasks.get(task_id, {})
            extend_tasks[task_id] = {
                **prev,
                "status": "done",
                "result": {
                    "newDurationFrames": new_frames,
                    "insertStart": old_frames,
                    "insertEnd": new_frames,
                    "words": words,
                    "clips": new_clips,
                    "faceTracks": (analysis or {}).get("faceTracks") or [],
                },
            }
    except Exception as e:  # noqa: BLE001 — surface any failure to the poller
        _fail(f"Extend failed: {e}")
    finally:
        for p in tmp_paths:
            try:
                if os.path.exists(p):
                    os.remove(p)
            except OSError:
                pass


@app.post("/api/clips/{job_id}/{clip_index}/extend")
async def extend_clip(job_id: str, clip_index: int, req: ExtendClipRequest, background_tasks: BackgroundTasks,
                      request: Request):
    """Kick off appending a section [start_sec, end_sec) of the full original
    video onto the end of this clip's editor source. Returns a task_id to poll."""
    output_dir = _job_dir(job_id)
    original_path = os.path.join(output_dir, "original.mp4")
    if not os.path.exists(original_path):
        raise HTTPException(
            status_code=409,
            detail="Original video not available for this project — process the video again to enable Extend.",
        )
    if glob.glob(os.path.join(output_dir, f"*_clip_{clip_index + 1}_cutout.webm")):
        # The whole video is in the project already, and the cut-out speaker would stop short.
        raise HTTPException(status_code=409, detail="A video made with an editing style cannot be extended.")
    start_sec, end_sec = float(req.start_sec), float(req.end_sec)
    duration = (await asyncio.to_thread(_probe_media, original_path))["duration"] or 0.0
    if not (0 <= start_sec < end_sec):
        raise HTTPException(status_code=422, detail="start_sec must be >= 0 and less than end_sec")
    if duration and end_sec > duration + 0.5:
        raise HTTPException(status_code=422, detail="Selected range extends past the end of the video")
    if end_sec - start_sec > EXTEND_MAX_SECONDS:
        raise HTTPException(status_code=422, detail=f"Selection is too long (max {int(EXTEND_MAX_SECONDS)}s)")
    if not glob.glob(os.path.join(output_dir, f"*_clip_{clip_index + 1}_source.mp4")):
        raise HTTPException(status_code=404, detail="Editor source for this clip was not found")

    # A clip made with "Translate captions" needs the AI provider to translate
    # the added part; ask for the key now rather than after the cut.
    ai = _request_ai(request) if _clip_translation(output_dir, clip_index) else None

    task_id = str(uuid.uuid4())
    with extend_tasks_lock:
        # Prune finished tasks older than an hour so this dict can't grow forever.
        now = time.time()
        for tid, t in list(extend_tasks.items()):
            if now - t.get("created_at", 0) > 3600:
                extend_tasks.pop(tid, None)
        # Two at once would each build on the same source; the last one to finish
        # would drop the other's footage.
        if any(t["status"] == "pending" and t["clip"] == (job_id, clip_index) for t in extend_tasks.values()):
            raise HTTPException(status_code=409, detail="This clip is already being extended. Wait for it to finish, then try again.")
        extend_tasks[task_id] = {"status": "pending", "created_at": now, "clip": (job_id, clip_index)}
    background_tasks.add_task(_run_extend_task, task_id, job_id, clip_index, start_sec, end_sec, ai)
    return {"task_id": task_id}


@app.get("/api/clips/{job_id}/{clip_index}/extend/{task_id}")
async def extend_clip_status(job_id: str, clip_index: int, task_id: str):
    with extend_tasks_lock:
        task = extend_tasks.get(task_id)
    if not task:
        raise HTTPException(status_code=404, detail="Extend task not found")
    return task


@app.get("/api/clip/{job_id}/{clip_index}/transcript")
async def get_clip_transcript(job_id: str, clip_index: int):
    """Return word-level captions for a specific clip, formatted for Remotion."""
    # No in-memory job check: everything below reads from disk, and the editor
    # must keep working for jobs that survived a backend restart.
    output_dir = _job_dir(job_id)
    _, data = _load_metadata(output_dir)
    if data is None:
        raise HTTPException(status_code=404, detail="Metadata not found")

    transcript = data.get('transcript')
    if not transcript:
        raise HTTPException(status_code=400, detail="Transcript not found in metadata")

    clips = data.get('shorts', [])
    if clip_index >= len(clips):
        raise HTTPException(status_code=404, detail="Clip not found")

    clip_data = clips[clip_index]
    clip_start = clip_data.get('start', 0)
    clip_end = clip_data.get('end', 0)

    # If this clip's framing.json already carries captions (saved by the editor,
    # or pre-written by a trailer or a translation, whose order/length differ
    # from the original transcript), return THOSE verbatim. The editor edits
    # captions by index into framing.subtitles.captions, so the transcript panel
    # must show the same list — re-deriving from the original transcript would
    # misalign indices and corrupt the captions on edit.
    injected = (_load_framing(output_dir, clip_index).get('subtitles') or {}).get('captions')
    if injected:
        return {"captions": injected, "durationSec": clip_end - clip_start}
    # A trailer whose captions were switched off: its 0..end is trailer time, so
    # the episode's words there would be the wrong ones.
    if clip_data.get('trailer_captions'):
        return {"captions": clip_data['trailer_captions'], "durationSec": clip_end - clip_start}

    captions = _caption_words(transcript, clip_start, clip_end,
                              lambda t: int(max(0, t - clip_start) * 1000))

    # Append caption words for any sections the user pulled in via "Extend a clip".
    # These live at the END of the padded _source.mp4, so their timings can't be
    # derived from the clip window above — they're recomputed from the recorded
    # extension frame offsets so a full editor reload keeps captions on the beat.
    extensions = clip_data.get('extensions') or []
    if extensions:
        origin, src_fps = _clip_caption_origin(output_dir, clip_index)
        for ext in extensions:
            captions.extend(_extension_caption_words(ext, transcript, origin, src_fps))

    return {"captions": captions, "durationSec": clip_end - clip_start}


# --- Translate section --------------------------------------------------------
# A translate job (mode=translate) keeps original.mp4 and writes subtitles.json
# (see translate.py). The Translate editor reads and saves that file, and
# exports SRT/VTT or an MP4 with the subtitles burned in.

_LANGUAGE_RE = re.compile(r"^[^\x00-\x1f]{1,40}$")
translate_exports: Dict[str, Dict] = {}
translate_exports_lock = threading.Lock()


def _language_arg(value, default):
    value = str(value or "").strip()
    return value if _LANGUAGE_RE.fullmatch(value) else default


def _translation_dir(job_id: str) -> str:
    out = _job_dir(job_id)
    if not os.path.isfile(os.path.join(out, translate_mod.SUBTITLES_FILE)):
        raise HTTPException(status_code=404, detail="No translation for this project")
    return out


def _clean_cues(raw) -> list:
    if not isinstance(raw, list) or len(raw) > 20000:
        raise HTTPException(status_code=400, detail="cues must be a list")
    cues = []
    for c in raw:
        if not isinstance(c, dict):
            continue
        try:
            start, end = float(c.get("start")), float(c.get("end"))
        except (TypeError, ValueError):
            continue
        if not (start >= 0 and end > start):
            continue
        source = str(c.get("source") or "")
        text = str(c.get("text") or "").replace("\r", "")
        # Refuse rather than cut, so the editor shows "Not saved" instead of
        # silently losing words.
        if len(source) > 20000 or len(text) > 20000:
            raise HTTPException(status_code=400, detail="A subtitle is too long (over 20,000 characters). Split it first.")
        cues.append({"start": round(start, 3), "end": round(end, 3), "source": source, "text": text})
    cues.sort(key=lambda c: c["start"])
    for i, c in enumerate(cues, 1):
        c["id"] = i
    return cues


def _clean_style(raw) -> dict:
    raw = raw if isinstance(raw, dict) else {}
    preset = raw.get("preset") if raw.get("preset") in translate_mod.STYLES else "netflix"
    try:
        size = min(2.0, max(0.5, float(raw.get("size", 1.0))))
    except (TypeError, ValueError):
        size = 1.0
    position = raw.get("position") if raw.get("position") in ("bottom", "top", "middle") else "bottom"
    return {"preset": preset, "size": size, "position": position, "show_source": bool(raw.get("show_source"))}


def _opt_time(value):
    if value in (None, ""):
        return None
    try:
        v = float(value)
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="Invalid time")
    return max(0.0, v)


@app.get("/api/translate/{job_id}")
async def get_translation(job_id: str):
    out = _translation_dir(job_id)
    data = translate_mod.load(out)
    data["video_url"] = _video_url(job_id, data.get("video") or "original.mp4")
    return data


@app.put("/api/translate/{job_id}")
async def save_translation(job_id: str, request: Request):
    out = _translation_dir(job_id)
    body = await request.json()
    data = translate_mod.load(out)
    if "cues" in body:
        data["cues"] = _clean_cues(body.get("cues"))
    if "style" in body:
        data["style"] = _clean_style(body.get("style"))
    if isinstance(body.get("range"), dict):
        data["range"] = {"start": _opt_time(body["range"].get("start")),
                         "end": _opt_time(body["range"].get("end"))}
    translate_mod.save(out, data)
    with open(os.path.join(out, "subtitles.srt"), "w", encoding="utf-8") as f:
        f.write(translate_mod.to_srt(data["cues"]))
    return {"ok": True, "cue_count": len(data["cues"])}


@app.get("/api/translate/{job_id}/download")
async def download_translation(job_id: str, format: str = "srt", original: str = "0",
                               start: Optional[str] = None, end: Optional[str] = None):
    out = _translation_dir(job_id)
    data = translate_mod.load(out)
    include = {"1": True, "only": "only"}.get(original, False)
    s, e = _opt_time(start), _opt_time(end)
    if format == "vtt":
        body, mime = translate_mod.to_vtt(data["cues"], include, s, e), "text/vtt"
    else:
        format, body, mime = "srt", translate_mod.to_srt(data["cues"], include, s, e), "application/x-subrip"
    base = re.sub(r"[^\w\-]+", "_", str(data.get("title") or "subtitles"))[:60] or "subtitles"
    lang_label = {"only": "original", True: "bilingual"}.get(include) or str(data.get("target_language") or "")
    lang = re.sub(r"[^\w\-]+", "_", lang_label)
    name = f"{base}.{lang}.{format}" if lang else f"{base}.{format}"
    # Titles can be Arabic etc.; headers are Latin-1, so send an ASCII
    # fallback plus the real name UTF-8 encoded (RFC 6266 filename*).
    ascii_name = name.encode("ascii", "ignore").decode() or f"subtitles.{format}"
    ascii_name = re.sub(r"_+", "_", ascii_name).strip("._") or f"subtitles.{format}"
    disposition = f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(name)}"
    return Response(content=body.encode("utf-8"), media_type=f"{mime}; charset=utf-8",
                    headers={"Content-Disposition": disposition})


@app.post("/api/translate/{job_id}/retranslate")
async def retranslate_cue(job_id: str, request: Request):
    """Translate one subtitle again (optionally with an instruction like
    'shorter'), using its neighbours as context. Returns the new text only;
    the editor decides whether to keep it."""
    ai = _request_ai(request)
    out = _translation_dir(job_id)
    body = await request.json()
    raw = body.get("cues") if body.get("cues") else translate_mod.load(out)["cues"]
    # Pick the line from the list the editor sent, before cleaning sorts or
    # drops anything, so the index means the line the person clicked.
    try:
        index = int(body.get("index"))
        if not isinstance(raw, list) or not 0 <= index < len(raw):
            raise IndexError
        picked = _clean_cues([raw[index]])
        if not picked:
            raise IndexError
        cue = picked[0]
    except (TypeError, ValueError, IndexError):
        raise HTTPException(status_code=400, detail="Invalid subtitle index")
    cues = [c for c in _clean_cues(raw[:index]) if c["start"] <= cue["start"]] + [cue]
    index = len(cues) - 1
    data = translate_mod.load(out)
    instruction = str(body.get("instruction") or "").strip()[:300]
    notes = "\n".join(x for x in [data.get("notes") or "", instruction and f"For this line: {instruction}"] if x)
    event = {"start": cue["start"], "end": cue["end"], "source": cue["source"]}
    context = [{"start": c["start"], "end": c["end"], "source": c["source"], "text": translate_mod._clean(c["text"])}
               for c in cues[max(0, index - 6):index]]

    def work():
        client = llm.make_client(ai)
        translate_mod.translate_events(
            [event], client, ai.model, prior=context,
            source=data.get("source_language") or "the spoken language",
            target=data.get("target_language") or "English", notes=notes, log=lambda *_: None,
            max_wait=translate_mod.INTERACTIVE_MAX_WAIT)
        return event.get("text", "")

    try:
        text = await asyncio.to_thread(work)
    except Exception as e:
        raise HTTPException(status_code=502, detail=failures.explain_ai_error(e, ai))
    return {"text": translate_mod.wrap(text)}


@keep_awake.while_running()
def _translate_export_worker(task_id: str, job_id: str, out: str, params: dict):
    def update(**kw):
        with translate_exports_lock:
            translate_exports[task_id] = {**translate_exports.get(task_id, {}), **kw}
    try:
        data = translate_mod.load(out)
        # The task id keeps two exports running at once from sharing a file.
        name = f"translated_{task_id[:12]}.mp4"
        style = params["style"]
        began = time.time()

        def progress(frac):
            # Time left from the pace so far; skip the first few seconds, when
            # the pace is still mostly start-up.
            spent = time.time() - began
            left = spent * (1 - frac) / frac if frac > 0.02 and spent > 3 else None
            update(progress=round(frac, 3), eta_seconds=None if left is None else round(left))

        translate_mod.burn(
            os.path.join(out, data.get("video") or "original.mp4"), data["cues"],
            os.path.join(out, name), style=style["preset"], size=style["size"],
            position=style["position"], show_source=style["show_source"],
            aspect=params["aspect"], start=params["start"], end=params["end"],
            on_progress=progress,
        )
        srt_name = name.replace(".mp4", ".srt")
        with open(os.path.join(out, srt_name), "w", encoding="utf-8") as f:
            f.write(translate_mod.to_srt(data["cues"], bool(style["show_source"]), params["start"], params["end"]))
        update(status="done", video_url=_video_url(job_id, name), srt_url=_video_url(job_id, srt_name))
    except Exception as e:
        update(status="error", error=str(e)[:400])


@app.post("/api/translate/{job_id}/export")
async def export_translation(job_id: str, request: Request):
    out = _translation_dir(job_id)
    body = await request.json()
    aspect = body.get("aspect") if body.get("aspect") in translate_mod.ASPECTS else "original"
    s, e = _opt_time(body.get("start")), _opt_time(body.get("end"))
    if s is not None and e is not None and e <= s:
        raise HTTPException(status_code=400, detail="The end must be after the start")
    params = {"style": _clean_style(body.get("style")), "aspect": aspect, "start": s, "end": e}
    task_id = uuid.uuid4().hex
    with translate_exports_lock:
        now = time.time()
        for tid, t in list(translate_exports.items()):
            if now - t.get("created_at", now) > 6 * 3600:
                translate_exports.pop(tid, None)
        translate_exports[task_id] = {"status": "running", "created_at": now, "job_id": job_id}
    threading.Thread(target=_translate_export_worker, args=(task_id, job_id, out, params), daemon=True).start()
    return {"task_id": task_id}


@app.get("/api/translate/{job_id}/export/{task_id}")
async def translation_export_status(job_id: str, task_id: str):
    with translate_exports_lock:
        task = dict(translate_exports.get(task_id) or {})
    if not task or task.get("job_id") != job_id:
        raise HTTPException(status_code=404, detail="Export not found")
    task.pop("job_id", None)
    return task


# --- Remotion Render Proxy ---
# Default suits running everything on one machine; docker-compose overrides
# this with the container hostname (http://renderer:3100).
RENDER_SERVICE_URL = os.getenv("RENDER_SERVICE_URL", "http://localhost:3100")

@app.post("/api/render")
async def proxy_render(request: Request):
    """Proxy render requests to the Node.js Remotion render service."""
    body = await request.json()
    try:
        async with httpx.AsyncClient(timeout=30.0) as client:
            resp = await client.post(f"{RENDER_SERVICE_URL}/render", json=body)
            # Pass the renderer's status code through — wrapping errors in a
            # 200 would make the editor treat failures as progress forever.
            return JSONResponse(content=resp.json(), status_code=resp.status_code)
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Render service unavailable: {e}")

@app.get("/api/render/{render_id}")
async def proxy_render_status(render_id: str):
    """Proxy render status polling to the Node.js Remotion render service."""
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.get(f"{RENDER_SERVICE_URL}/render/{render_id}")
            return JSONResponse(content=resp.json(), status_code=resp.status_code)
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Render service unavailable: {e}")

@app.get("/api/ai/models")
async def list_ai_models(request: Request):
    """Live model list for the chosen provider, so new models appear without an update."""
    try:
        ai = llm.settings_from_headers(request.headers, require_model=False)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    if ai.provider == "chatgpt":
        _require_local(request)
    try:
        models = await asyncio.to_thread(llm.list_models, ai)
    except chatgpt_auth.NotSignedIn as e:
        raise HTTPException(status_code=401, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Couldn't load models from {ai.label}: {str(e)[:300]}")
    return {"provider": ai.provider, "models": models}


def _require_local(request: Request):
    # The ChatGPT tokens belong to whoever runs this computer; a public deployment
    # must not let visitors sign the server into (or out of) someone's plan, use it,
    # or read its email. uvicorn takes the client address from X-Forwarded-For when a
    # local proxy (the Vite dev server) sends it, so phones on the network are not local.
    host = ((request.client.host if request.client else "") or "").removeprefix("::ffff:")
    if host not in ("127.0.0.1", "::1", "localhost") and not os.environ.get("CHATGPT_ALLOW_REMOTE"):
        raise HTTPException(status_code=403, detail="Sign in with ChatGPT only works on the computer running OpenShorts.")


@app.post("/api/ai/chatgpt/login")
async def chatgpt_login(request: Request):
    """Start Sign in with ChatGPT; the dashboard opens the returned URL."""
    _require_local(request)
    try:
        url = await asyncio.to_thread(chatgpt_auth.start_login)
    except OSError as e:
        raise HTTPException(status_code=500, detail=f"Couldn't start the sign-in listener: {e}")
    return {"url": url}


@app.get("/api/ai/chatgpt/status")
async def chatgpt_status(request: Request):
    _require_local(request)
    return chatgpt_auth.status()


@app.post("/api/ai/chatgpt/logout")
async def chatgpt_logout(request: Request):
    _require_local(request)
    await asyncio.to_thread(chatgpt_auth.logout)
    return chatgpt_auth.status()


class CaptionEnhanceRequest(BaseModel):
    words: List[str]

@app.post("/api/captions/enhance")
async def enhance_captions(
    req: CaptionEnhanceRequest,
    request: Request,
):
    """AI emoji + keyword highlight pass over caption words (text-only Gemini).

    Returns {"emojis": {index: emoji, ...}, "highlights": [index, ...]} that the
    frontend merges into the subtitle captions by index. No video upload — the
    captions are text, so this is fast and cheap.
    """
    ai = _request_ai(request, allow_env_key=True)

    try:
        return await asyncio.to_thread(lambda: VideoEditor(ai=ai).get_caption_enhancements(req.words))
    except Exception as e:
        print(f"❌ Caption Enhancement Error: {e}")
        raise HTTPException(status_code=500, detail=failures.explain_ai_error(e, ai))


class BrollWord(BaseModel):
    text: str
    startMs: int

class BrollSuggestRequest(BaseModel):
    words: List[BrollWord]

@app.post("/api/broll/suggest")
async def suggest_broll(
    req: BrollSuggestRequest,
    request: Request,
):
    """AI b-roll auto-placement pass over caption words (text-only Gemini).

    Returns {"suggestions": [{keyword, startMs, durationMs}, ...]} (up to 3).
    The frontend turns each keyword into a Pexels stock clip and inserts it at
    the suggested moment. No video upload — captions are text, so this is fast.
    """
    ai = _request_ai(request, allow_env_key=True)

    words = [{"text": w.text, "startMs": w.startMs} for w in req.words]
    try:
        return {"suggestions": await asyncio.to_thread(lambda: VideoEditor(ai=ai).get_broll_suggestions(words))}
    except Exception as e:
        print(f"❌ B-roll Suggestion Error: {e}")
        raise HTTPException(status_code=500, detail=failures.explain_ai_error(e, ai))

# --- Clip framing (non-destructive editor, schema: remotion/src/lib/types.ts) ---

FRAMING_LAYOUTS = {"fill", "fit", "split", "three", "four", "screenshare", "gameplay"}

def _find_framing_path(job_id: str, clip_index: int) -> str:
    output_dir = _job_dir(job_id)
    matches = glob.glob(os.path.join(output_dir, f"*_clip_{clip_index + 1}.framing.json"))
    if not matches:
        raise HTTPException(status_code=404, detail="Framing data not found for this clip")
    return matches[0]

def _crop_rect_valid(rect) -> bool:
    if not isinstance(rect, dict):
        return False
    for key in ("x", "y", "w", "h"):
        v = rect.get(key)
        if not isinstance(v, (int, float)) or v < 0 or v > 1:
            return False
    return True

def _panel_crops_valid(panel_crops) -> bool:
    """Per-tile crops: null, or a list (max 6) of null-or-crop-rect entries."""
    if panel_crops is None:
        return True
    if not isinstance(panel_crops, list) or len(panel_crops) > 6:
        return False
    return all(pc is None or _crop_rect_valid(pc) for pc in panel_crops)

def _validate_framing_features(framing: dict) -> Optional[str]:
    """Optional feature payloads — light shape
    checks (the composition tolerates missing fields, so only reject obviously
    malformed types)."""
    if "textOverlays" in framing and not isinstance(framing["textOverlays"], list):
        return "textOverlays must be a list"
    if len(framing.get("textOverlays", [])) > 5:
        return "at most 5 text overlays are allowed"
    transitions = framing.get("transitions")
    if transitions is not None and not isinstance(transitions, dict):
        return "transitions must be an object"
    subtitles = framing.get("subtitles")
    if subtitles is not None and not isinstance(subtitles, dict):
        return "subtitles must be an object or null"
    return None

def _validate_framing_clips(framing: dict, duration: int) -> Optional[str]:
    """v3: the main track is an ordered clips[] list (decoupled from source order)."""
    clips = framing.get("clips")
    if not isinstance(clips, list) or not clips:
        return "clips must be a non-empty list"
    for i, clip in enumerate(clips):
        if not isinstance(clip, dict):
            return f"clips[{i}] must be an object"
        if clip.get("layout") not in FRAMING_LAYOUTS:
            return f"clips[{i}].layout must be one of {sorted(FRAMING_LAYOUTS)}"
        start, end = clip.get("sourceStart"), clip.get("sourceEnd")
        if isinstance(start, bool) or isinstance(end, bool) or not isinstance(start, int) or not isinstance(end, int):
            return f"clips[{i}] sourceStart/sourceEnd must be integers"
        if not (0 <= start < end <= duration):
            return f"clips[{i}] source range is out of bounds"
        tracked = clip.get("trackedFaceIds")
        if not isinstance(tracked, list) or not all(isinstance(x, int) and not isinstance(x, bool) for x in tracked):
            return f"clips[{i}].trackedFaceIds must be a list of integers"
        keyframes = clip.get("cameraKeyframes")
        if not isinstance(keyframes, list):
            return f"clips[{i}].cameraKeyframes must be a list"
        for kf in keyframes:
            if not _crop_rect_valid(kf):
                return f"clips[{i}] has an out-of-bounds camera keyframe"
        manual = clip.get("manualCrop")
        if manual is not None and not _crop_rect_valid(manual):
            return f"clips[{i}].manualCrop is out of bounds"
        if not _panel_crops_valid(clip.get("panelCrops")):
            return f"clips[{i}].panelCrops is invalid"
    return None

def _validate_framing(framing: dict) -> Optional[str]:
    """Returns an error message, or None if the framing config is valid."""
    if not isinstance(framing, dict):
        return "Framing must be an object"
    if framing.get("version") != 3:  # the editor upgrades older files when it loads them
        return "Unsupported framing version"
    source = framing.get("source")
    if not isinstance(source, dict):
        return "Missing source"
    for key in ("file", "fps", "width", "height", "durationFrames"):
        if key not in source:
            return f"source.{key} is required"
    duration = source["durationFrames"]
    if isinstance(duration, bool) or not isinstance(duration, int) or duration <= 0:
        return "source.durationFrames must be a positive integer"

    origin = framing.get("captionsOriginFrame")
    if origin is not None and (isinstance(origin, bool) or not isinstance(origin, int) or not (0 <= origin <= duration)):
        return "captionsOriginFrame out of range"
    if not isinstance(framing.get("faceTracks"), list):
        return "faceTracks must be a list"

    return _validate_framing_clips(framing, duration) or _validate_framing_features(framing)

@app.put("/api/clips/{job_id}/{clip_index}/framing")
async def save_clip_framing(job_id: str, clip_index: int, request: Request):
    framing_path = _find_framing_path(job_id, clip_index)
    framing = await request.json()
    error = _validate_framing(framing)
    if error:
        raise HTTPException(status_code=422, detail=error)
    _write_json(framing_path, framing)
    return {"success": True}

class ApplyRenderRequest(BaseModel):
    job_id: str
    clip_index: int
    filename: str
    edited_at: Optional[str] = None

@app.post("/api/clips/apply-render")
async def apply_render(req: ApplyRenderRequest):
    """
    Promote a render-service output file to be the clip's video. Mirrors the
    subtitle endpoint's bookkeeping: updates the in-memory job (when present)
    and the on-disk metadata so the results grid and downloads pick it up.
    Also stores edited_at (the editedAt of the edits that were rendered) as
    rendered_edited_at, so clients can skip re-rendering when the burn already
    matches the latest edit. The client sends it because the saved framing may
    have changed since the render started.
    """
    output_dir = _job_dir(req.job_id)
    filename = os.path.basename(req.filename)
    if filename in ("", ".", ".."):
        raise HTTPException(status_code=400, detail="Invalid filename")
    rendered_path = os.path.join(output_dir, filename)
    if not os.path.isfile(rendered_path) or os.path.getsize(rendered_path) == 0:
        raise HTTPException(status_code=404, detail=f"Rendered file not found: {filename}")

    new_video_url = _video_url(req.job_id, filename)

    try:
        with _metadata_lock:
            meta_path, data = _load_metadata(output_dir)
            clips = (data or {}).get('shorts', [])
            if req.clip_index < len(clips):
                clips[req.clip_index]['video_url'] = new_video_url
                if req.edited_at:
                    clips[req.clip_index]['rendered_edited_at'] = req.edited_at
                _write_json(meta_path, data, indent=2)
    except Exception as e:
        print(f"⚠️ apply-render: failed to update metadata.json: {e}")

    job = jobs.get(req.job_id)
    if job and job.get('result') and req.clip_index < len(job['result'].get('clips', [])):
        job['result']['clips'][req.clip_index]['video_url'] = new_video_url
        job['result']['clips'][req.clip_index].pop('unmade', None)
        if req.edited_at:
            job['result']['clips'][req.clip_index]['rendered_edited_at'] = req.edited_at
        _persist_result(req.job_id)  # keep the on-disk snapshot in sync with edits

    out = {"success": True, "new_video_url": new_video_url}
    if req.edited_at:
        out["rendered_edited_at"] = req.edited_at
    return out

# Generic asset upload (B4): the editor's Audio and B-Roll panels post their own
# uploaded sound effects, images, and video clips here. Extension -> kind is the
# authority; the filename is NEVER used on disk (we mint our own), so a crafted
# "../" name can't escape the job dir. Both extension AND content-type are
# validated as a trust boundary.
_ASSET_KIND_BY_EXT = {
    ".mp3": "audio", ".m4a": "audio", ".wav": "audio", ".aac": "audio", ".ogg": "audio",
    ".png": "image", ".jpg": "image", ".jpeg": "image", ".webp": "image", ".gif": "image",
    ".mp4": "video", ".mov": "video", ".webm": "video",
}
_ASSET_CT_PREFIX = {"audio": "audio/", "image": "image/", "video": "video/"}
# curl and some browsers send a generic/empty content-type; accept those, but
# still reject a positively-wrong major type (e.g. a .mp3 sent as video/mp4).
_ASSET_CT_GENERIC = {"", "application/octet-stream", "binary/octet-stream"}
_ASSET_MAX_BYTES = 200 * 1024 * 1024  # 200 MB

@app.post("/api/clips/{job_id}/{clip_index}/asset")
async def upload_clip_asset(job_id: str, clip_index: int, file: UploadFile = File(...)):
    """Store an uploaded b-roll/SFX asset (audio | image | video) in the job dir."""
    output_dir = _job_dir(job_id)
    if not os.path.isdir(output_dir):
        raise HTTPException(status_code=404, detail="Job not found")
    ext = os.path.splitext(file.filename or "")[1].lower()
    kind = _ASSET_KIND_BY_EXT.get(ext)
    if kind is None:
        raise HTTPException(status_code=415, detail="Unsupported asset type")
    ct = (file.content_type or "").lower().split(";")[0].strip()
    if ct not in _ASSET_CT_GENERIC and not ct.startswith(_ASSET_CT_PREFIX[kind]):
        raise HTTPException(status_code=415, detail="Content type does not match file extension")
    filename = f"clip_{clip_index}_asset_{uuid.uuid4().hex[:8]}{ext}"
    dest = os.path.join(output_dir, filename)
    # Stream to disk in chunks, enforcing the cap as we go — reading the whole
    # body first would let an oversized upload exhaust memory before the check.
    written = 0
    try:
        with open(dest, "wb") as out:
            while chunk := await file.read(1024 * 1024):
                written += len(chunk)
                if written > _ASSET_MAX_BYTES:
                    raise HTTPException(status_code=413, detail="Asset exceeds the 200MB limit")
                out.write(chunk)
    except Exception:
        # Too big, disk full, disconnect, etc. — never leave a half-written asset.
        if os.path.exists(dest):
            os.remove(dest)
        raise
    return {"url": _video_url(job_id, filename), "kind": kind}

# --- Zernio social integration (https://docs.zernio.com) ---
ZERNIO_API = "https://zernio.com/api/v1"


def _zernio_headers(api_key: str) -> dict:
    return {"Authorization": f"Bearer {api_key}"}


# Zernio uploads sit in temporary storage that expires 7 days after upload; a post that
# publishes after that references expired media and fails silently. Reject far-future
# schedules/reschedules up front with a clear message.
# ponytail: hard 7-day cap. Lift it only by uploading permanent media closer to publish time.
def _reject_if_beyond_media_window(scheduled_date: Optional[str], uploaded_at: Optional[str] = None):
    """uploaded_at: when an existing post's media was uploaded; default is now."""
    if not scheduled_date:
        return

    def parse(value):
        return datetime.fromisoformat(value.replace("Z", "+00:00")).replace(tzinfo=None)
    try:
        when = parse(scheduled_date)
    except (ValueError, AttributeError):
        raise HTTPException(status_code=400, detail=f"Invalid scheduled date: {scheduled_date}")
    try:
        uploaded = parse(uploaded_at)
    except (ValueError, AttributeError):
        uploaded = datetime.now()
    # Compare naively; hours of timezone slop don't matter at a 7-day boundary.
    latest = uploaded + timedelta(days=7)
    if when > latest:
        raise HTTPException(
            status_code=400,
            detail="Zernio deletes uploaded media after 7 days, so this post can't go out later than "
                   f"{latest:%b %d, %H:%M}. Pick a sooner time.",
        )


# One client shared by all Zernio reads, so they skip the connection setup. Tied to the event
# loop that made it: its sockets can't be used (or closed) from another one.
_zernio_client: Optional[httpx.AsyncClient] = None
_zernio_client_loop = None


def _zernio_read_client() -> httpx.AsyncClient:
    global _zernio_client, _zernio_client_loop
    loop = asyncio.get_running_loop()
    if _zernio_client is None or _zernio_client_loop is not loop:
        _zernio_client = httpx.AsyncClient(
            timeout=60.0,
            limits=httpx.Limits(max_keepalive_connections=20, keepalive_expiry=60.0),
            # Accept no cookies: requests with different API keys share this client.
            cookies=CookieJar(DefaultCookiePolicy(allowed_domains=[])),
        )
        _zernio_client_loop = loop
    return _zernio_client


async def _close_zernio_client():
    global _zernio_client, _zernio_client_loop
    client, loop = _zernio_client, _zernio_client_loop
    _zernio_client = _zernio_client_loop = None
    if client is not None and loop is asyncio.get_running_loop():
        await client.aclose()


async def _zernio_request(method: str, path: str, api_key: str, params: dict = None, json_body: dict = None):
    """Forward a request to Zernio and return its JSON, mapping errors to HTTP errors."""
    def send(client):
        return client.request(
            method, f"{ZERNIO_API}{path}",
            headers=_zernio_headers(api_key),
            params={k: v for k, v in (params or {}).items() if v is not None},
            json=json_body,
        )

    resp = None
    if method == "GET":
        try:
            resp = await send(_zernio_read_client())
        except (httpx.RemoteProtocolError, httpx.ReadError, httpx.WriteError):
            pass  # most likely an idle connection dropped by the other side: retry once below
    # Writes always get a fresh connection and are never retried, so a dropped idle
    # connection can't leave us unsure whether a post was published.
    if resp is None:
        async with httpx.AsyncClient(timeout=60.0) as client:
            resp = await send(client)
    if resp.status_code >= 400:
        print(f"❌ Zernio {method} {path} -> {resp.status_code}: {resp.text[:500]}")
        raise HTTPException(status_code=resp.status_code, detail=f"Zernio API error: {resp.text}")
    return resp.json() if resp.text else {}


def _zernio_upload_media(api_key: str, file_path: str, content_type: str) -> str:
    """Upload a local file to Zernio storage (presign + PUT), return its public URL.

    Sync on purpose: called from a thread.
    """
    filename = os.path.basename(file_path)
    # A long upload over a flaky link dies with transport errors (TLS "bad record mac",
    # reset connections, read timeouts). Those are retryable; HTTP errors are not.
    # ponytail: 3 fixed-delay tries. Add backoff/resumable uploads only if this still fails.
    size_mb = os.path.getsize(file_path) / 1024 / 1024
    last_err = last_stage = None
    for attempt in range(3):
        stage = "presign"
        try:
            with httpx.Client(timeout=600.0) as client:
                presign = client.post(
                    f"{ZERNIO_API}/media/presign",
                    headers=_zernio_headers(api_key),
                    json={"filename": filename, "contentType": content_type},
                )
                if presign.status_code >= 400:
                    raise HTTPException(status_code=presign.status_code, detail=f"Zernio presign failed: {presign.text}")
                info = presign.json()
                stage = f"upload of {size_mb:.0f}MB to {urlparse(info['uploadUrl']).hostname}"
                with open(file_path, "rb") as f:
                    put = client.put(info["uploadUrl"], content=f, headers={"Content-Type": content_type})  # stream, don't buffer 2GB
                if put.status_code >= 400:
                    raise HTTPException(status_code=put.status_code, detail=f"Zernio media upload failed: {put.text}")
            return info["publicUrl"]
        except (httpx.TransportError, ssl.SSLError) as e:
            last_err, last_stage = e, stage
            print(f"⚠️  Zernio {stage} failed on attempt {attempt + 1}/3 — {type(e).__name__}: {e}")
            time.sleep(2)
    raise HTTPException(
        status_code=502,
        detail=f"Couldn't reach Zernio — {last_stage} failed 3 times ({type(last_err).__name__}: {last_err}). "
               "This is a network problem between you and Zernio, not your API key.",
    )


class SocialAccountTarget(BaseModel):
    accountId: str
    platform: str
    # Per-account platform options (per-account, not per-platform: a user can
    # connect two YouTube channels and want different settings for each).
    visibility: Optional[Literal["public", "private", "unlisted"]] = None  # youtube
    thumbOffset: Optional[int] = None  # instagram: ms into the clip for the Reel cover


class SocialPostRequest(BaseModel):
    job_id: str
    clip_index: int
    api_key: str
    accounts: List[SocialAccountTarget]
    # Optional overrides if frontend wants to edit them
    title: Optional[str] = None
    description: Optional[str] = None
    scheduled_date: Optional[str] = None # ISO-8601 string
    timezone: Optional[str] = "UTC"
    # Optional render output filename (captions-only burns that were not applied
    # to clip.video_url). Basename only — path traversal is stripped.
    filename: Optional[str] = None


@app.post("/api/social/post")
async def post_to_socials(req: SocialPostRequest):
    """Publish or schedule a rendered clip to social accounts via Zernio."""
    if req.job_id not in jobs:
        raise HTTPException(status_code=404, detail="Job not found")

    job = jobs[req.job_id]
    if 'result' not in job or 'clips' not in job['result']:
        raise HTTPException(status_code=400, detail="Job result not available")
    if not req.accounts:
        raise HTTPException(status_code=400, detail="No social accounts selected")

    # Reject far-future schedules before the (potentially large) upload.
    _reject_if_beyond_media_window(req.scheduled_date)

    # Pinterest needs a board id per post, which we don't collect yet — reject clearly
    # so a defaulted-on Pinterest account can't silently fail the whole post.
    # ponytail: drop this guard once the modals collect a board per Pinterest account.
    if any(acc.platform == "pinterest" for acc in req.accounts):
        raise HTTPException(
            status_code=400,
            detail="Pinterest posting isn't supported yet (it needs a board). Deselect the Pinterest account and try again.",
        )

    try:
        clip = job['result']['clips'][req.clip_index]
        if clip.get("pending") or clip.get("deleted"):
            raise HTTPException(status_code=404, detail="This clip isn't available")
        # Prefer an explicit render filename (e.g. captions burn not applied to
        # video_url); otherwise use the clip's current "/videos/{job_id}/{filename}".
        filename = os.path.basename(req.filename or unquote(clip['video_url']))
        file_path = os.path.join(OUTPUT_DIR, req.job_id, filename)
        if not await _finished_clip_file(file_path):
            raise HTTPException(status_code=404, detail=f"Video file not found: {filename}")

        final_title = req.title or clip.get('title') or clip.get('video_title_for_youtube_short') or 'Viral Short'
        final_description = req.description
        if final_description is None:  # "" means the person cleared the caption
            final_description = clip.get('video_description_for_instagram') or clip.get('video_description_for_tiktok') or ""

        media_url = await asyncio.to_thread(_zernio_upload_media, req.api_key, file_path, "video/mp4")

        platforms = []
        for acc in req.accounts:
            entry = {"platform": acc.platform, "accountId": acc.accountId}
            if acc.platform == "youtube":
                entry["platformSpecificData"] = {
                    "title": final_title,
                    "visibility": acc.visibility or "public",
                }
            elif acc.platform == "instagram":
                # Only send it when the user actually picked a cover frame — a
                # payload without it stays byte-identical to what we sent before.
                offset = max(0, acc.thumbOffset or 0)
                if offset:
                    entry["platformSpecificData"] = {"thumbOffset": offset}
            platforms.append(entry)

        post_payload = {
            "title": final_title,
            "platforms": platforms,
            "mediaItems": [{"type": "video", "url": media_url}],
        }
        if final_description:
            post_payload["content"] = final_description
        if req.scheduled_date:
            post_payload["scheduledFor"] = req.scheduled_date
            post_payload["timezone"] = req.timezone or "UTC"
        else:
            post_payload["publishNow"] = True

        print(f"📡 Sending to Zernio for {[a.platform for a in req.accounts]} (scheduled: {bool(req.scheduled_date)})")
        return await _zernio_request("POST", "/posts", req.api_key, json_body=post_payload)

    except HTTPException:
        raise
    except Exception as e:
        print(f"❌ Social Post Exception: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/api/social/accounts")
async def get_social_accounts(api_key: str = Header(..., alias="X-Zernio-Key")):
    """List social accounts connected to the user's Zernio workspace."""
    data = await _zernio_request("GET", "/accounts", api_key)
    raw = data.get("accounts", data) if isinstance(data, dict) else data
    accounts = []
    for a in raw if isinstance(raw, list) else []:
        accounts.append({
            "id": a.get("_id"),
            "platform": a.get("platform"),
            "username": a.get("username"),
            "displayName": a.get("displayName") or a.get("username"),
            "profileUrl": a.get("profileUrl"),
            "isActive": a.get("isActive", True),
        })
    return {"accounts": accounts}


@app.get("/api/social/connect/{platform}")
async def get_social_connect_url(platform: str, api_key: str = Header(..., alias="X-Zernio-Key")):
    """Get the OAuth URL to connect a social account of the given platform."""
    # Zernio groups accounts under profiles; use the default (first) profile.
    # A brand-new key has none, so create one on demand rather than dead-ending the connect flow.
    profiles = await _zernio_request("GET", "/profiles", api_key)
    raw = profiles.get("profiles", profiles) if isinstance(profiles, dict) else profiles
    if not isinstance(raw, list) or not raw:
        created = await _zernio_request("POST", "/profiles", api_key, json_body={"name": "OpenOpusClips"})
        default = created.get("profile", created) if isinstance(created, dict) else created
    else:
        default = next((p for p in raw if p.get("isDefault")), raw[0])
    data = await _zernio_request("GET", f"/connect/{platform}", api_key, params={"profileId": default.get("_id")})
    return {"authUrl": data.get("authUrl")}


@app.get("/api/social/posts")
async def list_social_posts(
    api_key: str = Header(..., alias="X-Zernio-Key"),
    status: Optional[str] = None,
    dateFrom: Optional[str] = None,
    dateTo: Optional[str] = None,
    page: int = 1,
    limit: int = 100,
):
    """List posts (scheduled/published/failed) for the calendar view."""
    return await _zernio_request("GET", "/posts", api_key, params={
        "status": status, "dateFrom": dateFrom, "dateTo": dateTo, "page": page, "limit": limit,
    })


@app.put("/api/social/posts/{post_id}")
async def update_social_post(post_id: str, body: dict, api_key: str = Header(..., alias="X-Zernio-Key")):
    """Update a scheduled post (e.g. reschedule: {scheduledFor, timezone})."""
    if body.get("scheduledFor"):
        # The media was uploaded when the post was created, so its 7 days run from then.
        try:
            data = await _zernio_request("GET", f"/posts/{post_id}", api_key)
            created_at = (data.get("post") or data).get("createdAt")
        except HTTPException:
            created_at = None
        _reject_if_beyond_media_window(body["scheduledFor"], created_at)
    return await _zernio_request("PUT", f"/posts/{post_id}", api_key, json_body=body)


@app.delete("/api/social/posts/{post_id}")
async def delete_social_post(post_id: str, api_key: str = Header(..., alias="X-Zernio-Key")):
    """Delete a scheduled post."""
    return await _zernio_request("DELETE", f"/posts/{post_id}", api_key)


@app.get("/api/social/analytics")
async def get_social_analytics(
    api_key: str = Header(..., alias="X-Zernio-Key"),
    accountId: Optional[str] = None,
    platform: Optional[str] = None,
    postId: Optional[str] = None,
    fromDate: Optional[str] = None,
    toDate: Optional[str] = None,
    sortBy: Optional[str] = None,
    page: int = 1,
    limit: int = 50,
):
    """Per-post + overview analytics from Zernio (filterable by account/platform)."""
    return await _zernio_request("GET", "/analytics", api_key, params={
        "accountId": accountId, "platform": platform, "postId": postId,
        "fromDate": fromDate, "toDate": toDate, "sortBy": sortBy, "page": page, "limit": limit,
    })

# Serve the built dashboard (must be registered last — Starlette matches routes
# in registration order, and a "/" mount would shadow every @app.get route
# defined above it). Hash-based routing (#app, #trailer) means index.html at
# "/" is sufficient; no catch-all fallback route is needed.
_DASHBOARD_DIST = os.path.join(os.path.dirname(os.path.abspath(__file__)), "dashboard", "dist")
if os.path.isdir(_DASHBOARD_DIST):
    # index.html has no content hash in its URL, so without this the desktop
    # app's Chromium can keep serving a cached copy across an auto-update —
    # the .app on disk is the new version but the window still shows the old
    # page until a manual reload. /assets/* files are safe to cache normally
    # since their filenames change on every build (Vite content hashing).
    @app.middleware("http")
    async def no_cache_index(request: Request, call_next):
        response = await call_next(request)
        if not request.url.path.startswith("/assets/"):
            response.headers["Cache-Control"] = "no-cache"
        return response

    app.mount("/", StaticFiles(directory=_DASHBOARD_DIST, html=True), name="dashboard")
else:
    print("🚀 No dashboard/dist found — skipping static UI mount (run `npm run build` in dashboard/ to enable it).")
