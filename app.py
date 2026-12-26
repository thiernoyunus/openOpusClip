import os
import errno
import tempfile
from contextlib import suppress
from fastapi.routing import APIRoute
import uuid
import subprocess
import threading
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
from typing import Dict, Optional, List
from urllib.parse import quote, unquote, urlparse
from contextlib import asynccontextmanager
from fastapi import FastAPI, UploadFile, File, Form, Body, HTTPException, Request, Header, BackgroundTasks
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from s3_uploader import upload_job_artifacts, delete_job_files, upload_job_file
import transcription
from transcription import WHISPER_ALIASES, WHISPER_MODELS
from gemini_models import DEFAULT_GEMINI_MODEL, get_gemini_model
import llm
import translate as translate_mod
import chatgpt_auth

try:
    import keyring
except ImportError:  # Optional until the app environment is upgraded.
    keyring = None

load_dotenv()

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
MAX_FILE_SIZE_MB = 2048  # 2GB limit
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
    "clip_processing_error",
    "source_unreadable", "reframe_error", "ffmpeg_cut_error",
    "ffmpeg_reframe_error", "ffmpeg_concat_error", "ffmpeg_merge_error",
    "metadata_missing", "youtube_auth_required", "process_exit",
    "backend_execution_error", "unknown",
})
PIPELINE_FAILURE_CODE_ALIASES = {
    # Accept markers from a worker that was started just before an app update.
    "gemini_missing_api_key": "provider_missing_credentials",
    "gemini_request_error": "provider_request_error",
    "gemini_invalid_json": "provider_invalid_json",
    "gemini_invalid_response": "provider_invalid_response",
    "gemini_error": "provider_error",
}
_PIPELINE_PROVIDER_VALUE = r"[A-Za-z0-9][A-Za-z0-9._/-]{0,63}"
_PIPELINE_MODEL_VALUE = r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}"
_PIPELINE_STAGE_RE = re.compile(
    r"(?:📍\s*)?OPENSHORTS_STAGE:(download|transcribe|analyze|extract|reframe|finalize):(start|done)\s*$"
)
_PIPELINE_FAILURE_RE = re.compile(
    rf"(?:📍\s*)?OPENSHORTS_FAILURE:(download|transcribe|analyze|extract|reframe|finalize):([a-z0-9_]+)"
    rf"(?::({_PIPELINE_PROVIDER_VALUE})(?::({_PIPELINE_MODEL_VALUE}))?)?\s*$"
)


def _parse_pipeline_diagnostic(line):
    """Return a structured stage/failure marker, ignoring ordinary log text."""
    text = str(line or "").strip()
    failure = _PIPELINE_FAILURE_RE.fullmatch(text)
    if failure:
        stage, code, provider, model = failure.groups()
        code = PIPELINE_FAILURE_CODE_ALIASES.get(code, code)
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
        job["last_stage"] = stage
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


def _safe_diagnostic_context(value):
    """Keep provider/model values bounded even when set outside marker parsing."""
    if value is None:
        return None
    value = str(value).strip()
    return value if re.fullmatch(_PIPELINE_MODEL_VALUE, value) else "unknown"


def _set_job_failure(job, stage=None, code=None, exit_code=None, provider=None, model=None):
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
    resolved_code = PIPELINE_FAILURE_CODE_ALIASES.get(resolved_code, resolved_code)
    if resolved_code == "disk_full" and not any(line.startswith("💾 Not enough free disk space") for line in job["logs"]):
        job["logs"].append(f"💾 OpenShorts ran out of disk space. {_SPACE_ACTION}")
    job["failure_code"] = resolved_code if resolved_code in PIPELINE_FAILURE_CODES else "unknown"
    # A terminal failure must not leave the status looking active. Keep
    # last_stage and failure_stage intact for the diagnostic summary.
    job["current_stage"] = None
    if provider is not None:
        job["failure_provider"] = _safe_diagnostic_context(provider)
    if model is not None:
        job["failure_model"] = _safe_diagnostic_context(model)
    if exit_code is not None:
        job["failure_exit_code"] = exit_code

# Application State
job_queue = asyncio.Queue()
jobs: Dict[str, Dict] = {}
# "Extend a clip" background tasks: {task_id: {status, error?, result?}}. In-memory
# is fine — a task is short-lived and the frontend polls it immediately after start.
extend_tasks: Dict[str, Dict] = {}
extend_tasks_lock = threading.Lock()
# Semester to limit concurrency to MAX_CONCURRENT_JOBS
concurrency_semaphore = asyncio.Semaphore(MAX_CONCURRENT_JOBS)


def _request_gemini_model(request: Request) -> str:
    """Validate the model selected by the browser at the API boundary."""
    try:
        return get_gemini_model(
            request.headers.get("X-Gemini-Model") or DEFAULT_GEMINI_MODEL
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


def _request_ai(request: Request, allow_env_key: bool = False) -> "llm.LLMSettings":
    """The AI provider/model/key chosen in Settings (X-AI-*), Gemini by default."""
    try:
        ai = llm.settings_from_headers(request.headers)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    if allow_env_key and not ai.api_key and ai.provider == "gemini":
        ai.api_key = os.environ.get("GEMINI_API_KEY", "")
    if ai.provider == "chatgpt":
        if not chatgpt_auth.status()["plan_usage"]:
            raise HTTPException(status_code=400, detail="Sign in with ChatGPT in Settings first.")
        return ai
    # Local servers (Ollama, LM Studio) behind "Custom" don't need a key.
    if not ai.api_key and ai.provider != "custom":
        raise HTTPException(status_code=400, detail=f"Missing API key for {ai.label}. Add it in Settings.")
    return ai


def _relocate_root_job_artifacts(job_id: str, job_output_dir: str) -> bool:
    """
    Backward-compat rescue:
    If main.py accidentally wrote metadata/clips into OUTPUT_DIR root (e.g. output/<jobid>_...),
    move them into output/<job_id>/ so the API can find and serve them.
    """
    try:
        os.makedirs(job_output_dir, exist_ok=True)
        root = OUTPUT_DIR
        pattern = os.path.join(root, f"{job_id}_*_metadata.json")
        meta_candidates = sorted(glob.glob(pattern), key=lambda p: os.path.getmtime(p), reverse=True)
        if not meta_candidates:
            return False

        # Move the newest metadata and its associated clips.
        metadata_path = meta_candidates[0]
        base_name = os.path.basename(metadata_path).replace("_metadata.json", "")

        # Move metadata
        dest_metadata = os.path.join(job_output_dir, os.path.basename(metadata_path))
        if os.path.abspath(metadata_path) != os.path.abspath(dest_metadata):
            shutil.move(metadata_path, dest_metadata)

        # Move any clips that match the same base_name into the job folder
        clip_pattern = os.path.join(root, f"{base_name}_clip_*.mp4")
        for clip_path in glob.glob(clip_pattern):
            dest_clip = os.path.join(job_output_dir, os.path.basename(clip_path))
            if os.path.abspath(clip_path) != os.path.abspath(dest_clip):
                shutil.move(clip_path, dest_clip)

        # Move framing metadata (editor re-frame data) alongside the clips
        framing_pattern = os.path.join(root, f"{base_name}_clip_*.framing.json")
        for framing_path in glob.glob(framing_pattern):
            dest_framing = os.path.join(job_output_dir, os.path.basename(framing_path))
            if os.path.abspath(framing_path) != os.path.abspath(dest_framing):
                shutil.move(framing_path, dest_framing)

        # Also move any temp_ clips that might remain
        temp_clip_pattern = os.path.join(root, f"temp_{base_name}_clip_*.mp4")
        for clip_path in glob.glob(temp_clip_pattern):
            dest_clip = os.path.join(job_output_dir, os.path.basename(clip_path))
            if os.path.abspath(clip_path) != os.path.abspath(dest_clip):
                shutil.move(clip_path, dest_clip)

        return True
    except Exception:
        return False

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
        tmp = os.path.join(out_dir, "result.json.tmp")
        snapshot = {
            "status": job.get("status", "completed"),
            "source_type": job.get("source_type"),
            "result": job.get("result"),
            "created_at": job.get("created_at"),
            "started_at": job.get("started_at"),
            "completed_at": job.get("completed_at"),
            "duration_seconds": job.get("duration_seconds"),
            "failure_stage": job.get("failure_stage"),
            "failure_code": job.get("failure_code"),
            "failure_provider": job.get("failure_provider"),
            "failure_model": job.get("failure_model"),
            "failure_exit_code": job.get("failure_exit_code"),
            "retry_spec": job.get("retry_spec") if job.get("status") == "failed" else None,
        }
        with open(tmp, 'w') as f:
            json.dump(snapshot, f)
        os.replace(tmp, os.path.join(out_dir, "result.json"))
    except Exception:
        pass

def _load_persisted_result(job_id: str):
    """Load a persisted result snapshot from disk, or None."""
    if not _safe_job_id(job_id):
        return None
    path = os.path.join(OUTPUT_DIR, job_id, "result.json")
    try:
        if os.path.isfile(path):
            with open(path) as f:
                return json.load(f)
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
        "source_type": snap.get("source_type"),
        "logs": [],
        "current_stage": None,
        "last_stage": None,
        "last_started_stage": None,
        "failure_stage": snap.get("failure_stage"),
        "failure_code": snap.get("failure_code"),
        "failure_provider": snap.get("failure_provider"),
        "failure_model": snap.get("failure_model"),
        "failure_exit_code": snap.get("failure_exit_code"),
        "created_at": snap.get("created_at"),
        "started_at": snap.get("started_at"),
        "completed_at": snap.get("completed_at"),
        "duration_seconds": snap.get("duration_seconds"),
        "result": snap.get("result"),
        "retry_spec": snap.get("retry_spec"),
    }

async def cleanup_jobs():
    """Background task to remove old raw uploads and (optionally) old projects.

    Output projects are kept permanently unless JOB_RETENTION_SECONDS > 0; raw
    uploads are always cleaned on UPLOAD_RETENTION_SECONDS since they're just the
    transient input to a job.
    """
    import time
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

                # Cleanup SaaSShorts jobs from memory
                try:
                    saas_expired = [
                        jid for jid, jdata in list(saas_jobs.items())
                        if jdata.get("status") in ("completed", "failed")
                        and jdata.get("output_dir")
                        and os.path.isdir(jdata["output_dir"])
                        and now - os.path.getmtime(jdata["output_dir"]) > JOB_RETENTION_SECONDS
                    ]
                    for jid in saas_expired:
                        del saas_jobs[jid]
                except NameError:
                    pass

            # Cleanup raw uploads (transient inputs) on their own TTL.
            if UPLOAD_RETENTION_SECONDS > 0:
                for filename in os.listdir(UPLOAD_DIR):
                    file_path = os.path.join(UPLOAD_DIR, filename)
                    try:
                        if now - os.path.getmtime(file_path) > UPLOAD_RETENTION_SECONDS:
                             os.remove(file_path)
                    except Exception: pass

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

# Skip booting the worker when transcription is explicitly disabled (CI / tests).
_WHISPER_WORKER_ENABLED = os.environ.get("OPENSHORTS_WHISPER_WORKER", "1").strip() != "0"
_whisper_worker_proc = None
_whisper_worker_lock = threading.Lock()


def _pick_free_port():
    """Bind port 0, let the kernel assign one, release. Best-effort: a tiny
    race window exists between release and the worker binding it, so we still
    retry connection from the client side via transcription.get_worker_client."""
    import socket as _socket
    s = _socket.socket(_socket.AF_INET, _socket.SOCK_STREAM)
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


# Cap how long we'll wait for a freshly spawned worker to announce READY.
# Model loading happens lazily on the first *job*, not at boot, so this only
# needs to cover process startup + socket bind -- a few seconds in practice.
# Bounded so a broken worker can't block whoever is waiting on it forever.
_WHISPER_WORKER_READY_TIMEOUT_S = float(
    os.environ.get("WHISPER_WORKER_READY_TIMEOUT", "30")
)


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
    if not _WHISPER_WORKER_ENABLED:
        print("ℹ️  Whisper worker disabled via OPENSHORTS_WHISPER_WORKER=0; "
              "transcription will run inline.")
        return
    with _whisper_worker_lock:
        if _whisper_worker_proc is not None and _whisper_worker_proc.poll() is None:
            return  # already running
        port = _pick_free_port()
        env = os.environ.copy()
        env["OPENSHORTS_WHISPER_WORKER_PORT"] = str(port)
        env.setdefault("OPENSHORTS_WHISPER_WORKER_HOST", "127.0.0.1")
        # Make sure subprocesses (main.py) inherit the worker address too.
        os.environ["OPENSHORTS_WHISPER_WORKER_PORT"] = str(port)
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
    try:
        line = _read_ready_line(proc.stdout, _WHISPER_WORKER_READY_TIMEOUT_S)
    except Exception as exc:
        print(f"⚠️  Whisper worker handshake failed: {exc}; "
              f"transcription will run inline.")
        _kill_and_reap(proc)
        _clear_whisper_worker_proc(proc)
        return
    if line is None:
        print(f"⚠️  Whisper worker didn't announce READY within "
              f"{_WHISPER_WORKER_READY_TIMEOUT_S:.0f}s; killing it and "
              f"falling back to inline transcription.")
        _kill_and_reap(proc)
        _clear_whisper_worker_proc(proc)
        return
    if not line:
        print("⚠️  Whisper worker exited before announcing READY; "
              "transcription will run inline.")
        _kill_and_reap(proc)
        _clear_whisper_worker_proc(proc)
        return
    announcement = line.decode("utf-8", errors="replace").strip()
    if not announcement.startswith("READY "):
        print(f"⚠️  Unexpected Whisper worker banner: {announcement!r}; "
              f"transcription will run inline.")
        _kill_and_reap(proc)
        _clear_whisper_worker_proc(proc)
        return
    announced_port = int(announcement.split()[1])
    if announced_port != port:
        # Shouldn't happen with port=0; defensive.
        os.environ["OPENSHORTS_WHISPER_WORKER_PORT"] = str(announced_port)
    def drain_worker_output(stream):
        for output in iter(stream.readline, b""):
            sys.stdout.buffer.write(output)
            sys.stdout.buffer.flush()
    threading.Thread(target=drain_worker_output, args=(proc.stdout,), daemon=True).start()
    print(f"🎙️  Whisper worker ready on 127.0.0.1:{announced_port} (pid {proc.pid})")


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
        try:
            proc.terminate()
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        except Exception:
            pass


async def _watch_whisper_worker():
    """Poll the worker subprocess and respawn it if it ever exits on its
    own (crash, or transcription_worker.py's timeout self-exit). Idle
    polling only -- restart is cheap (model reloads lazily on next job)."""
    if not _WHISPER_WORKER_ENABLED:
        return
    while True:
        await asyncio.sleep(5)
        proc = _whisper_worker_proc
        if proc is not None and proc.poll() is not None:
            print(f"⚠️  Whisper worker (pid {proc.pid}) exited unexpectedly "
                  f"(code {proc.returncode}); restarting.")
            transcription.reset_worker_client()
            # _start_whisper_worker() is blocking (subprocess spawn + a
            # bounded but still synchronous wait for READY) -- run it off
            # the event loop so a slow-to-start replacement can't stall
            # every other request being served while we wait for it.
            await asyncio.to_thread(_start_whisper_worker)


@asynccontextmanager
async def lifespan(app: FastAPI):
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
        for running_id in list(jobs):
            kill_job_process(running_id)
        _stop_whisper_worker()
        watchdog_task.cancel()
        await _close_zernio_client()

app = FastAPI(lifespan=lifespan)

# Enable CORS for frontend
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Mount static files for serving videos
app.mount("/videos", StaticFiles(directory=OUTPUT_DIR), name="videos")

class ProcessRequest(BaseModel):
    url: str


class YouTubeAccessRequest(BaseModel):
    cookie_file: Optional[str] = None


def _classify_failure(job):
    """Return the YouTube sign-in recovery category for a failed URL job."""
    if job.get('source_type') != 'youtube_url':
        return None
    logs = '\n'.join(job.get('logs', [])).lower()
    if (job.get('failure_code') == 'youtube_auth_required'
            or 'youtube_auth_required' in logs
            or 'sign in to confirm' in logs
            or 'http error 403' in logs):
        return 'youtube_auth_required'
    return None


def enqueue_output(out, job_id):
    """Reads output from a subprocess and appends it to jobs logs."""
    try:
        for line in iter(out.readline, b''):
            decoded_line = line.decode('utf-8').strip()
            if decoded_line:
                print(f"📝 [Job Output] {decoded_line}")
                if job_id in jobs:
                    _record_pipeline_diagnostic(jobs[job_id], decoded_line)
                    jobs[job_id]['logs'].append(decoded_line)
    except Exception as e:
        print(f"Error reading output for job {job_id}: {e}")
    finally:
        out.close()

async def run_job(job_id, job_data):
    """Executes the subprocess for a specific job."""
    
    cmd = job_data['cmd']
    env = job_data['env']
    output_dir = job_data['output_dir']
    
    jobs[job_id]['status'] = 'processing'
    jobs[job_id]['started_at'] = time.time()
    jobs[job_id]['logs'].append("Job started by worker.")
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
            
            # Check for partial results on every pass
            # Look for metadata file
            try:
                json_files = glob.glob(os.path.join(output_dir, "*_metadata.json"))
                if json_files:
                    target_json = json_files[0]
                    # Read metadata (it might be being written to, so simple try/except or just read)
                    # Use a lock or just robust read? json.load might fail if file is partial.
                    # Usually main.py writes it once at start (based on my review).
                    if os.path.getsize(target_json) > 0:
                        with open(target_json, 'r') as f:
                            data = json.load(f)
                            
                        base_name = os.path.basename(target_json).replace('_metadata.json', '')
                        clips = data.get('shorts', [])
                        cost_analysis = data.get('cost_analysis')
                        
                        # Check which clips actually exist on disk
                        ready_clips = []
                        for i, clip in enumerate(clips):
                             clip_filename = f"{base_name}_clip_{i+1}.mp4"
                             clip_path = os.path.join(output_dir, clip_filename)
                             if os.path.exists(clip_path) and os.path.getsize(clip_path) > 0:
                                 # Checking if file is growing? For now assume if it exists and main.py moves it there, it's done.
                                 # main.py writes to temp_... then moves to final name. So presence means ready!
                                 clip['video_url'] = _video_url(job_id, clip_filename)
                                 _attach_editor_urls(clip, job_id, output_dir, base_name, i + 1)
                                 ready_clips.append(clip)
                        
                        if ready_clips:
                             jobs[job_id]['result'] = {'clips': ready_clips, 'cost_analysis': cost_analysis}
            except Exception:
                # Ignore read errors during processing
                pass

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
            
            # Start S3 upload in background (silent, non-blocking)
            loop = asyncio.get_event_loop()
            loop.run_in_executor(None, upload_job_artifacts, output_dir, job_id)
            
            # Translate jobs write subtitles.json instead of clip metadata.
            if os.path.isfile(os.path.join(output_dir, translate_mod.SUBTITLES_FILE)):
                jobs[job_id]['result'] = {'translation': _translation_summary(job_id, output_dir)}
                _persist_result(job_id)
                return

            # Find result JSON
            json_files = glob.glob(os.path.join(output_dir, "*_metadata.json"))
            if not json_files:
                # Backward-compat rescue if outputs were written to OUTPUT_DIR root
                if _relocate_root_job_artifacts(job_id, output_dir):
                    json_files = glob.glob(os.path.join(output_dir, "*_metadata.json"))
            if json_files:
                target_json = json_files[0] 
                with open(target_json, 'r') as f:
                    data = json.load(f)
                
                # Enhance result with video URLs
                base_name = os.path.basename(target_json).replace('_metadata.json', '')
                clips = data.get('shorts', [])
                cost_analysis = data.get('cost_analysis')

                for i, clip in enumerate(clips):
                     clip_filename = f"{base_name}_clip_{i+1}.mp4"
                     clip['video_url'] = _video_url(job_id, clip_filename)
                     _attach_editor_urls(clip, job_id, output_dir, base_name, i + 1)

                jobs[job_id]['result'] = {'clips': clips, 'cost_analysis': cost_analysis}
                _persist_result(job_id)  # snapshot so the project survives a restart
            else:
                 jobs[job_id]['status'] = 'failed'
                 jobs[job_id]['completed_at'] = time.time()
                 jobs[job_id]['duration_seconds'] = jobs[job_id]['completed_at'] - jobs[job_id].get('started_at', jobs[job_id]['completed_at'])
                 _set_job_failure(jobs[job_id], stage='finalize', code='metadata_missing')
                 jobs[job_id]['logs'].append("No metadata file generated.")
                 _keep_source_for_retry(job_id)
                 _persist_result(job_id)
        else:
            jobs[job_id]['status'] = 'failed'
            jobs[job_id]['completed_at'] = time.time()
            jobs[job_id]['duration_seconds'] = jobs[job_id]['completed_at'] - jobs[job_id].get('started_at', jobs[job_id]['completed_at'])
            _set_job_failure(jobs[job_id], exit_code=returncode)
            jobs[job_id]['logs'].append(f"Process failed with exit code {returncode}")
            _keep_source_for_retry(job_id)
            _persist_result(job_id)

    except Exception as e:
        if job_id not in jobs:
            return  # cancelled mid-run
        jobs[job_id]['status'] = 'failed'
        jobs[job_id]['completed_at'] = time.time()
        jobs[job_id]['duration_seconds'] = jobs[job_id]['completed_at'] - jobs[job_id].get('started_at', jobs[job_id].get('created_at', jobs[job_id]['completed_at']))
        _set_job_failure(jobs[job_id], code='disk_full' if isinstance(e, OSError) and e.errno == errno.ENOSPC else 'backend_execution_error')
        jobs[job_id]['logs'].append(f"Execution error: {str(e)}")
        _keep_source_for_retry(job_id)
        _persist_result(job_id)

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
        return "analyze" if _resume_transcript(output_dir, resume) else "transcribe"
    if (spec.get("input_args") or [None])[0] == "-u":
        return "download"
    return None


def _keep_source_for_retry(job_id: str) -> None:
    """Move a failed job's uploaded video into its folder.

    Raw uploads are pruned after UPLOAD_RETENTION_SECONDS; a failed job's
    upload is the only copy Retry can use, so it moves next to the job's
    other files (and resume.json is pointed at it). Best-effort.
    """
    job = jobs.get(job_id) or {}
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
        tmp = os.path.join(output_dir, RESUME_FILE + ".tmp")
        with open(tmp, "w") as f:
            json.dump(resume, f)
        os.replace(tmp, os.path.join(output_dir, RESUME_FILE))
    except (OSError, ValueError) as e:
        print(f"⚠️ Could not keep the upload for retry ({job_id}): {e}")


_SPACE_ACTION = "Free up disk space on the computer running OpenShorts, then try again."


def _check_upload_space(size, *, before_upload):
    if size > MAX_FILE_SIZE_MB * 1024**2:
        raise HTTPException(413, f"File too large. Max size {MAX_FILE_SIZE_MB}MB")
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
    source_language: Optional[str] = Form("auto"),
    target_language: Optional[str] = Form("English"),
    translate_notes: Optional[str] = Form(None),
    translate_clips: Optional[str] = Form(None),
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
        source_language = body.get("source_language", source_language)
        target_language = body.get("target_language", target_language)
        translate_notes = body.get("translate_notes", translate_notes)
        translate_clips = body.get("translate_clips", translate_clips)

    skip_flag = str(skip_analysis).lower() in ("1", "true", "yes")
    # Keep in sync with main.ASPECT_PRESETS. Intentionally NOT importing main here:
    # it would pull torch/mediapipe/cv2 into the API process for a 4-key dict.
    allowed_aspect_ratios = {"9:16", "1:1", "4:5", "16:9"}
    if aspect_ratio not in allowed_aspect_ratios:
        aspect_ratio = "9:16"

    # Keep in sync with main.py's --mode choices.
    mode = str(mode or "normal").strip().lower()
    if mode not in {"normal", "trailer", "translate"}:
        mode = "normal"

    # Keep in sync with main.TRAILER_PACE_PRESETS keys.
    trailer_pace = str(trailer_pace or "standard").strip().lower()
    if trailer_pace not in {"punchy", "standard", "extended"}:
        trailer_pace = "standard"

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

    # Capture attestation context for legal record (IP + timestamp + UA)
    client_ip = request.client.host if request.client else "unknown"
    fwd = request.headers.get("x-forwarded-for")
    if fwd:
        client_ip = fwd.split(",")[0].strip()
    user_agent = request.headers.get("user-agent", "")
    attestation = {
        "acknowledged": True,
        "ip": client_ip,
        "user_agent": user_agent,
        "timestamp": time.time(),
        "source": "url" if url else "file",
    }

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
    if mode == "translate":
        # Free text from the form, passed as single argv entries (no shell).
        cmd.extend(["--source-language", _language_arg(source_language, "auto")])
        cmd.extend(["--target-language", _language_arg(target_language, "English")])
        if translate_notes and str(translate_notes).strip():
            cmd.extend(["--translate-notes", str(translate_notes).strip()[:2000]])
        # The editor plays and exports from original.mp4, so always keep it.
        env["OPENSHORTS_KEEP_ORIGINAL"] = "1"
    elif translate_clips_flag:
        cmd.append("--translate-clips")
        cmd.extend(["--source-language", _language_arg(source_language, "auto")])
        cmd.extend(["--target-language", _language_arg(target_language, "English")])
        if translate_notes and str(translate_notes).strip():
            cmd.extend(["--translate-notes", str(translate_notes).strip()[:2000]])
    cmd.extend(["-o", job_output_dir])

    print(f"[attestation] job={job_id} ip={attestation['ip']} source={attestation['source']} ack=true")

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
        'current_stage': None,
        'last_stage': None,
        'last_started_stage': None,
        'failure_stage': None,
        'failure_code': None,
        'failure_provider': None,
        'failure_model': None,
        'failure_exit_code': None,
        'cmd': cmd,
        'env': env,
        'output_dir': job_output_dir,
        'attestation': attestation,
        'created_at': time.time(),
        'retry_spec': retry_spec,
        'mode': mode,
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
            shutil.copyfile(src, dest)
        os.chflags(dest, 0)  # a Finder-locked source must not make our copy undeletable
        os.utime(dest)  # the upload sweep goes by age, and a clone keeps the old date
    else:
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
        if os.path.getsize(path) > MAX_FILE_SIZE_MB * 1024 * 1024:
            raise HTTPException(status_code=413, detail=f"File too large. Max size {MAX_FILE_SIZE_MB}MB")
        _copy_local_file(path, dest)
    except (OSError, ValueError) as e:
        if os.path.exists(dest):
            os.remove(dest)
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
            "clip_count": len(result.get("clips") or []),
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
        "last_stage": job.get("last_stage"),
        "failure_stage": job.get("failure_stage"),
        "failure_code": job.get("failure_code"),
        "failure_provider": job.get("failure_provider"),
        "failure_model": job.get("failure_model"),
        "failure_exit_code": job.get("failure_exit_code"),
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
    return kill_process_tree((jobs.get(job_id) or {}).get('process'))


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
    cancelled = await asyncio.to_thread(kill_job_process, job_id)
    # `missing`: there was no folder to delete (e.g. it was deleted in Finder /
    # Explorer). The app then asks before dropping the card, since a missing
    # folder can also mean the server is looking in the wrong place.
    missing = not os.path.lexists(job_path)
    removed = os.path.isdir(job_path)
    if removed:
        shutil.rmtree(job_path, ignore_errors=True)
        removed = not os.path.lexists(job_path)
    jobs.pop(job_id, None)
    try:
        saas_jobs.pop(job_id, None)
    except NameError:
        pass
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
    """Permanently delete ONE clip: its files on disk, its backup copies in S3,
    and its entry in the project.

    The clip's SLOT is kept (as a tombstone) instead of closing the gap: the
    posting service, the editor and the browser all refer to a clip by its
    position, so renumbering the survivors would quietly point them at the
    wrong video."""
    if not _safe_job_id(job_id):
        raise HTTPException(status_code=400, detail="Invalid job id")

    if job_id not in jobs:
        snap = _load_persisted_result(job_id)
        if snap is None:
            raise HTTPException(status_code=404, detail="Job not found")
        jobs[job_id] = {
            "status": snap.get("status", "completed"),
            "logs": [],
            "failure_stage": snap.get("failure_stage"),
            "failure_code": snap.get("failure_code"),
            "failure_provider": snap.get("failure_provider"),
            "failure_model": snap.get("failure_model"),
            "failure_exit_code": snap.get("failure_exit_code"),
            "result": snap.get("result"),
        }

    result = jobs[job_id].get("result") or {}
    clips = result.get("clips")
    if not isinstance(clips, list) or not (0 <= clip_index < len(clips)):
        raise HTTPException(status_code=404, detail="Clip not found")

    clip = clips[clip_index] or {}
    if clip.get("deleted"):
        return {"success": True, "already_deleted": True, "removed_files": 0,
                "s3_deleted": 0, "s3_failed": 0}

    output_dir = os.path.join(OUTPUT_DIR, job_id)
    meta_files = glob.glob(os.path.join(output_dir, "*_metadata.json"))
    base_name = os.path.basename(meta_files[0]).replace("_metadata.json", "") if meta_files else None

    names = _clip_file_names(output_dir, base_name, clip_index + 1, clip) if base_name else []

    # 1. Files on disk.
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

    # 2. The metadata file is the durable record — a "more clips" run rebuilds
    #    the project from it, so the tombstone has to live there too.
    if meta_files:
        try:
            with open(meta_files[0]) as f:
                data = json.load(f)
            shorts = data.get("shorts") or []
            if 0 <= clip_index < len(shorts) and isinstance(shorts[clip_index], dict):
                shorts[clip_index]["deleted"] = True
                tmp = meta_files[0] + ".tmp"
                with open(tmp, "w") as f:
                    json.dump(data, f, indent=2)
                os.replace(tmp, meta_files[0])
        except (OSError, ValueError, json.JSONDecodeError):
            pass

    # 3. In-memory + snapshot.
    clips[clip_index] = {"deleted": True}
    _persist_result(job_id)

    # 4. Backup copies. Deleting means deleting everywhere, so a failure here
    #    is reported rather than swallowed — the caller tells the user. The
    #    project's metadata is backed up too, so push the tombstoned version up
    #    as well — otherwise the backup still lists a clip that is gone.
    s3_deleted, s3_failed = await asyncio.to_thread(delete_job_files, job_id, names)
    # upload_job_file is a no-op when no bucket is configured.
    for path in filter(None, [meta_files[0] if meta_files else None,
                              os.path.join(output_dir, "result.json")]):
        if os.path.isfile(path):
            await asyncio.to_thread(upload_job_file, job_id, path)

    return {"success": True, "removed_files": removed,
            "s3_deleted": s3_deleted, "s3_failed": s3_failed}


# --- Generate more clips (post-hoc, on a COMPLETED job) ---------------------
def _recover_aspect_ratio(output_dir: str) -> str:
    """Recover the project's output aspect ratio from an existing clip's
    framing.json (outputWidth/outputHeight -> nearest preset). Defaults to
    '9:16' when nothing readable is found — new clips just use the standard.
    Keep the preset ratios in sync with main.ASPECT_PRESETS."""
    presets = {"9:16": 1080 / 1920, "1:1": 1.0, "4:5": 1080 / 1350, "16:9": 1920 / 1080}
    for fp in sorted(glob.glob(os.path.join(output_dir, "*.framing.json"))):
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


def _merge_more_clips(job_id: str, output_dir: str, meta_path: str, scratch_dir: str) -> int:
    """Append the clips produced in scratch_dir to a completed job's results.

    All-or-nothing for the metadata: every scratch artifact is verified to
    exist and moved into place BEFORE the metadata is rewritten (atomic
    .tmp + os.replace). A partial failure can therefore never leave the
    metadata pointing at missing files — it raises before touching it, and the
    original clips stay intact and usable. Returns the number of clips added."""
    base_name = os.path.basename(meta_path).replace("_metadata.json", "")

    with open(meta_path) as f:
        data = json.load(f)
    existing = data.get("shorts", [])
    E = len(existing)

    scratch_meta_files = glob.glob(os.path.join(scratch_dir, "*_metadata.json"))
    if not scratch_meta_files:
        raise RuntimeError("more-clips run produced no metadata")
    with open(scratch_meta_files[0]) as f:
        scratch_data = json.load(f)
    scratch_base = os.path.basename(scratch_meta_files[0]).replace("_metadata.json", "")
    new_shorts = scratch_data.get("shorts", [])
    if not new_shorts:
        return 0

    # 1. Plan every rename and verify sources exist FIRST (fail before touching
    #    the live metadata if anything is missing). The final .mp4 is required;
    #    source/framing are best-effort but a fresh run always writes all three.
    moves = []  # (src, dest)
    for i in range(len(new_shorts)):
        src_n, dest_n = i + 1, E + i + 1
        for suffix in (".mp4", "_source.mp4", ".framing.json"):
            src = os.path.join(scratch_dir, f"{scratch_base}_clip_{src_n}{suffix}")
            dest = os.path.join(output_dir, f"{base_name}_clip_{dest_n}{suffix}")
            if not os.path.exists(src):
                if suffix == ".mp4":
                    raise RuntimeError(f"missing new clip file: {os.path.basename(src)}")
                continue
            moves.append((src, dest))

    # 2. Move all artifacts into place, then atomically rewrite the metadata.
    for src, dest in moves:
        shutil.move(src, dest)

    data["shorts"] = existing + new_shorts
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
    tmp = meta_path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(data, f, indent=2)
    os.replace(tmp, meta_path)

    # 3. Rebuild the in-memory result from the full (merged) shorts list, exactly
    #    like run_job's completion path — robust even if the job was resurrected
    #    from disk with a partial/empty in-memory result.
    job = jobs.get(job_id)
    if job is not None:
        clips = []
        for i, clip in enumerate(data["shorts"]):
            if clip.get("deleted"):
                # A deleted clip keeps its slot so nothing after it is renumbered.
                clips.append({"deleted": True})
                continue
            clip_filename = f"{base_name}_clip_{i + 1}.mp4"
            clip["video_url"] = _video_url(job_id, clip_filename)
            _attach_editor_urls(clip, job_id, output_dir, base_name, i + 1)
            clips.append(clip)
        job["result"] = {"clips": clips, "cost_analysis": data.get("cost_analysis")}

    return len(new_shorts)


def _more_clips_worker(job_id: str, count, ai: "llm.LLMSettings"):
    """Blocking worker (runs in an executor thread): spawn main.py in more-clips
    mode, stream its logs into the job, then merge the new clips. Always lands
    the job back on 'completed' — a failed run must never damage existing
    results."""
    output_dir = os.path.join(OUTPUT_DIR, job_id)
    original_path = os.path.join(output_dir, "original.mp4")
    scratch_dir = os.path.join(output_dir, f"more_{uuid.uuid4().hex[:8]}")

    def _log(msg):
        j = jobs.get(job_id)
        if j is not None:
            j.setdefault("logs", []).append(msg)
        print(f"📝 [more-clips {job_id}] {msg}")

    try:
        os.makedirs(scratch_dir, exist_ok=True)
        meta_files = glob.glob(os.path.join(output_dir, "*_metadata.json"))
        if not meta_files:
            _log("No metadata found; keeping existing clips unchanged.")
            return
        meta_path = meta_files[0]
        with open(meta_path) as f:
            meta = json.load(f)
        transcript = meta.get("transcript")
        if transcript and transcript.get("partial"):
            _log("Transcribing the rest of the video first...")
            _complete_transcript(job_id)
            meta_path, meta = _job_metadata(output_dir)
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
        if count:
            cmd += ["--num-clips", str(count)]
        # A project made with translated captions gets translated new clips too.
        tr = meta.get("translate_clips") or {}
        if tr.get("target_language"):
            cmd += ["--translate-clips",
                    "--source-language", _language_arg(tr.get("source_language"), "auto"),
                    "--target-language", _language_arg(tr.get("target_language"), "English")]
        env = os.environ.copy()
        llm.settings_to_env(ai, env)

        _log(f"Analyzing the transcript for new viral moments (excluding {len(exclude_ranges)} existing range(s))...")
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env, cwd=os.getcwd())
        # Reuse the run_job log pump: reads the child's merged stdout into logs.
        t_log = threading.Thread(target=enqueue_output, args=(proc.stdout, job_id))
        t_log.daemon = True
        t_log.start()

        deadline = time.time() + 15 * 60  # generous cap; heavy ffmpeg/detection work
        while proc.poll() is None:
            if time.time() > deadline:
                proc.kill()
                proc.wait()  # reap it; a killed-but-unwaited child lingers as a zombie
                _log("More-clips run timed out; existing clips are unchanged.")
                return
            time.sleep(1)
        t_log.join(timeout=5)

        if proc.returncode != 0:
            _log(f"More-clips run failed (exit {proc.returncode}); existing clips are unchanged.")
            return

        added = _merge_more_clips(job_id, output_dir, meta_path, scratch_dir)
        _log(f"Added {added} new clip(s)." if added else "No new clips were added.")
        if added:
            # Back up the appended clips + rewritten metadata, same as run_job's
            # completion path — otherwise the bucket keeps stale metadata that
            # omits the new clips. Fire-and-forget (no-ops when S3 is unset) so
            # the user sees results without waiting on the upload.
            threading.Thread(
                target=upload_job_artifacts, args=(output_dir, job_id), daemon=True
            ).start()
    except Exception as e:
        # The original metadata/result is untouched on any failure (merge is
        # all-or-nothing and raises before rewriting metadata).
        _log(f"More-clips run error: {e}; existing clips are unchanged.")
    finally:
        job = jobs.get(job_id)
        if job is not None:
            job["status"] = "completed"
            job["completed_at"] = time.time()
        _persist_result(job_id)
        shutil.rmtree(scratch_dir, ignore_errors=True)


async def _run_more_clips_task(job_id: str, count, ai: "llm.LLMSettings"):
    # Acquire the SAME asyncio semaphore that gates run_job so a more-clips run
    # counts against MAX_CONCURRENT_JOBS — a semaphore slot (vs. a bare thread)
    # is the right fit here because this is heavy ffmpeg/detection work that
    # must not oversubscribe the machine alongside a normal job. We stay in
    # async land for the gate and offload the blocking subprocess+merge to a
    # thread via run_in_executor.
    async with concurrency_semaphore:
        loop = asyncio.get_event_loop()
        await loop.run_in_executor(
            None, _more_clips_worker, job_id, count, ai
        )


RETRY_STAGE_LABELS = {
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

    allowed = {"result.json", RESUME_FILE, "resume_transcript.json"}
    source = _resume_source(output_dir, _read_resume(output_dir))
    if source and os.path.dirname(os.path.abspath(source)) == os.path.abspath(output_dir):
        name = os.path.basename(source)
        # These names may also be written by the clip or trailer pipeline.
        if "_clip_" not in name and not name.startswith(("clip_", "trailer_seg_")):
            allowed.add(name)

    # A reply saved during a failed AI request is diagnostic, not an edit.
    try:
        return any(
            name not in allowed and not re.fullmatch(r"ai_reply_attempt_\d+\.txt", name)
            for name in os.listdir(output_dir)
        )
    except OSError:
        return True


@app.post("/api/jobs/{job_id}/retry")
async def retry_job(job_id: str, request: Request):
    """Rerun a FAILED job from the stage it reached, with the AI key/model in
    this request's headers (so a fixed key or a different model applies).
    Returns 202-style {status: queued}; the frontend polls /api/status."""
    if not _safe_job_id(job_id):
        raise HTTPException(status_code=400, detail="Invalid job id")
    ai = _request_ai(request)
    output_dir = os.path.join(OUTPUT_DIR, job_id)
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

    if _retry_has_saved_data(output_dir, job):
        raise HTTPException(
            status_code=409,
            detail=("Retry was stopped to protect this project's saved clips and edits. "
                    f"Your files are still in: {os.path.abspath(output_dir)}. "
                    "Keep this folder, and start a new project with the original video to try again."),
        )

    point = _retry_point(job_id, job)
    if point is None:
        raise HTTPException(status_code=400, detail="This project can't be retried: its video is no longer on this computer. Start a new job instead.")

    spec = job["retry_spec"]
    engine = spec.get("transcription_engine") or "whisper"
    soniox_key = request.headers.get("X-Soniox-Key")
    if point != "analyze" and engine == "soniox" and not soniox_key:
        raise HTTPException(status_code=400, detail="Missing X-Soniox-Key header")

    cmd = [sys.executable, "-u", "main.py"]
    if point == "download":
        cmd.extend(spec["input_args"])
    else:
        resume = _read_resume(output_dir)
        cmd.extend(["-i", _resume_source(output_dir, resume)])
        if resume.get("video_title"):
            cmd.extend(["--video-title", str(resume["video_title"])])
        if resume.get("input_owned"):
            cmd.append("--input-owned")
        if point == "analyze":
            cmd.extend(["--transcript-file", _resume_transcript(output_dir, resume)])
    cmd.extend(spec.get("option_args") or [])
    cmd.extend(["-o", output_dir])
    retry_env = _job_env(ai, engine, soniox_key)
    if job.get("mode") == "translate" or "translate" in (spec.get("option_args") or []):
        # The Translate editor plays and burns from the kept original.
        retry_env["OPENSHORTS_KEEP_ORIGINAL"] = "1"

    job.update({
        "status": "queued",
        "logs": [RETRY_STAGE_LABELS[point]],
        "result": None,
        "current_stage": None,
        "last_stage": None,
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
    Returns 202 immediately; the frontend polls /api/status as usual."""
    ai = _request_ai(request)
    if not _safe_job_id(job_id):
        raise HTTPException(status_code=400, detail="Invalid job id")

    # Optional {"count": int} body, clamped 1..10; omitted => AI decides.
    count = None
    if "application/json" in request.headers.get("content-type", ""):
        try:
            body = await request.json()
            if isinstance(body, dict) and body.get("count") is not None:
                count = max(1, min(10, int(body["count"])))
        except (ValueError, TypeError, json.JSONDecodeError):
            count = None

    output_dir = os.path.join(OUTPUT_DIR, job_id)
    if not os.path.isdir(output_dir):
        raise HTTPException(status_code=404, detail="Job not found")

    if not os.path.isfile(os.path.join(output_dir, "original.mp4")):
        raise HTTPException(status_code=400, detail="The original video is no longer available for this project. Process the video again to generate more clips.")

    meta_files = glob.glob(os.path.join(output_dir, "*_metadata.json"))
    if not meta_files:
        raise HTTPException(status_code=400, detail="This project has no saved clip metadata to build on.")
    try:
        with open(meta_files[0]) as f:
            meta = json.load(f)
    except Exception:
        raise HTTPException(status_code=400, detail="Could not read this project's clip metadata.")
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
        snap = _load_persisted_result(job_id)
        job = {"status": "completed", "logs": [], "result": (snap or {}).get("result")}
        jobs[job_id] = job
    elif job.get("result") is None:
        snap = _load_persisted_result(job_id)
        if snap:
            job["result"] = snap.get("result")
    job.setdefault("logs", [])
    job["status"] = "processing"
    job["logs"].append("Generating more clips...")

    asyncio.create_task(_run_more_clips_task(job_id, count, ai))
    return {"status": "processing"}


from editor import VideoEditor
# --- "Extend a clip": pull an arbitrary section of the full original into a short ---

def _ffprobe_json(path: str) -> dict:
    """Run ffprobe and return the parsed JSON (streams + format), or {} on error."""
    try:
        out = subprocess.check_output([
            "ffprobe", "-v", "quiet", "-print_format", "json",
            "-show_streams", "-show_format", path,
        ], stderr=subprocess.DEVNULL)
        return json.loads(out.decode("utf-8", "replace"))
    except (subprocess.CalledProcessError, OSError, ValueError, json.JSONDecodeError):
        return {}


def _probe_media(path: str) -> dict:
    """Video + audio stream parameters of a media file, for matching an
    extension segment to the clip's editor source before concatenation."""
    info = _ffprobe_json(path)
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
        "pix_fmt": v.get("pix_fmt") or "yuv420p",
        "has_audio": bool(a),
        "audio_rate": int(a.get("sample_rate") or 48000) if a else 48000,
        "audio_channels": int(a.get("channels") or 2) if a else 2,
        "duration": duration,
    }


def _probe_frame_count(path: str, fps: float) -> int:
    """Number of video frames in a file. Prefers the container's nb_frames, then
    an exact decoded count, then duration×fps — so the appended clip's source
    range lands on the real concat boundary."""
    info = _ffprobe_json(path)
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


def _clip_caption_origin(output_dir: str, clip_index: int):
    """(captionsOriginFrame, source fps) for a clip, read from its framing.json.
    captionsOriginFrame is the padded-source frame that the clip's absolute start
    maps to — the anchor caption ms are measured against."""
    origin, fps = 0, 30.0
    matches = glob.glob(os.path.join(output_dir, f"*_clip_{clip_index + 1}.framing.json"))
    if matches:
        try:
            with open(matches[0]) as f:
                framing = json.load(f)
            if isinstance(framing, dict):
                origin = framing.get("captionsOriginFrame", framing.get("clipInFrame", 0)) or 0
                fps = (framing.get("source") or {}).get("fps") or 30.0
        except (OSError, json.JSONDecodeError):
            pass
    return int(origin), float(fps)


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
    words = []
    for segment in transcript.get("segments", []):
        for w in segment.get("words", []):
            ws, we = w.get("start"), w.get("end")
            if ws is not None and we is not None and we > start_sec and ws < end_sec:
                fs = frame_offset + round((ws - start_sec) * src_fps)
                fe = frame_offset + round((we - start_sec) * src_fps)
                cap = {
                    "text": w.get("word", "").strip(),
                    "startMs": int((fs - captions_origin) / src_fps * 1000),
                    "endMs": int((fe - captions_origin) / src_fps * 1000),
                }
                if w.get("language"):
                    cap["language"] = w["language"]
                words.append(cap)
    return words


class ExtendClipRequest(BaseModel):
    start_sec: float
    end_sec: float


EXTEND_MAX_SECONDS = 120.0


# "Don't clip" with a short trim transcribes only the trimmed part of a long
# video (main.transcribe_part). The rest is written down here, once, the first
# time something needs it: the Extend picker's button, or "Generate more clips".
_transcript_fills: Dict[str, Dict] = {}  # job_id -> {"status": "running"|"error", ...}
_transcript_fill_lock = threading.Lock()


def _job_metadata(output_dir: str):
    """(path, contents) of a project's saved clip metadata."""
    path = glob.glob(os.path.join(output_dir, "*_metadata.json"))[0]
    with open(path) as f:
        return path, json.load(f)


def _complete_transcript(job_id: str) -> None:
    """Make sure the project's saved transcript covers the whole video.
    Blocking (minutes on a long video). Raises when it could not be done; the
    partial transcript then stays as it was."""
    output_dir = os.path.join(OUTPUT_DIR, job_id)
    with _transcript_fill_lock:
        partial = (_job_metadata(output_dir)[1].get("transcript") or {}).get("partial")
        if not partial:
            return
        out = os.path.join(output_dir, ".full_transcript.json")
        env = os.environ.copy()
        if partial.get("backend"):
            env["WHISPER_BACKEND"] = partial["backend"]
        try:
            proc = subprocess.run(
                [sys.executable, "-u", os.path.join(os.path.dirname(os.path.abspath(__file__)), "main.py"),
                 "-i", os.path.join(output_dir, "original.mp4"),
                 "--whisper-model", partial.get("whisper_model") or "base",
                 "--transcribe-out", out],
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env)
            if proc.returncode != 0:
                raise RuntimeError(f"transcription failed: {proc.stdout.decode(errors='replace')[-500:]}")
            with open(out) as f:
                full = json.load(f)
            # Read again: the project may have been edited meanwhile.
            meta_path, meta = _job_metadata(output_dir)
            meta["transcript"] = full
            with open(meta_path + ".tmp", "w") as f:
                json.dump(meta, f, indent=2)
            os.replace(meta_path + ".tmp", meta_path)
        finally:
            with suppress(OSError):
                os.remove(out)


@app.post("/api/source-transcript/{job_id}/complete")
async def complete_source_transcript(job_id: str):
    """Start writing down the rest of a partly transcribed video. Poll
    GET /api/source-transcript/{job_id} until "partial" is false."""
    if not _safe_job_id(job_id):
        raise HTTPException(status_code=400, detail="Invalid job id")
    if not os.path.isfile(os.path.join(OUTPUT_DIR, job_id, "original.mp4")):
        raise HTTPException(status_code=409, detail="Original video not available for this project.")
    if (_transcript_fills.get(job_id) or {}).get("status") == "running":
        return {"status": "running"}
    _transcript_fills[job_id] = {"status": "running"}

    def work():
        try:
            _complete_transcript(job_id)
            _transcript_fills.pop(job_id, None)
        except Exception as e:  # noqa: BLE001 - shown in the picker
            print(f"⚠️ Could not finish the transcript of job {job_id}: {e}")
            _transcript_fills[job_id] = {"status": "error"}

    threading.Thread(target=work, daemon=True).start()
    return {"status": "running"}


@app.get("/api/source-transcript/{job_id}")
async def get_source_transcript(job_id: str):
    """Full-video transcript (segments with word-level, ABSOLUTE-second timings)
    plus the original duration and whether original.mp4 is available — powers the
    Extend-a-clip picker."""
    if not _safe_job_id(job_id):
        raise HTTPException(status_code=400, detail="Invalid job id")
    output_dir = os.path.join(OUTPUT_DIR, job_id)
    json_files = glob.glob(os.path.join(output_dir, "*_metadata.json"))
    if not json_files:
        raise HTTPException(status_code=404, detail="Metadata not found")
    with open(json_files[0]) as f:
        data = json.load(f)
    transcript = data.get("transcript")
    if not transcript:
        raise HTTPException(status_code=400, detail="Transcript not found in metadata")

    original_path = os.path.join(output_dir, "original.mp4")
    has_original = os.path.exists(original_path)
    duration = 0.0
    if has_original:
        loop = asyncio.get_running_loop()
        duration = (await loop.run_in_executor(None, _probe_media, original_path))["duration"]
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
        # Only the trimmed part (and its surroundings) is written down so far.
        "partial": bool(transcript.get("partial")),
        "completing": (_transcript_fills.get(job_id) or {}).get("status"),
    }


def _clip_translation(output_dir: str, clip_index: int):
    """The clip's translation settings ({target_language, ...}) when it was made
    with "Translate captions", else None."""
    json_files = glob.glob(os.path.join(output_dir, "*_metadata.json"))
    if not json_files:
        return None
    try:
        with open(json_files[0]) as f:
            data = json.load(f)
    except (OSError, json.JSONDecodeError):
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
        from ffmpeg_utils import video_codec_args  # matches how _source.mp4 was encoded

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

        # 0. A translated clip gets the added part translated too. Done first,
        # so a translation problem fails before the clip's source is changed.
        cues = None
        translation = _clip_translation(output_dir, clip_index)
        if translation and ai is not None:
            json_files = glob.glob(os.path.join(output_dir, "*_metadata.json"))
            with open(json_files[0]) as f:
                transcript = json.load(f).get("transcript") or {}
            try:
                cues = translate_mod.translate_clip(
                    transcript, start_sec, end_sec, llm.make_client(ai), ai.model,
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
        def _concat_quote(p):
            # ffmpeg concat demuxer: single-quote the path and escape any
            # embedded single quote (paths can carry a video title's apostrophe).
            return os.path.abspath(p).replace("'", "'\\''")
        with open(list_path, "w") as f:
            f.write(f"file '{_concat_quote(source_path)}'\n")
            f.write(f"file '{_concat_quote(seg_path)}'\n")
        combined_path = os.path.join(output_dir, f".extend_{task_id}_out.mp4")
        tmp_paths.append(combined_path)

        def _concat(reencode):
            cmd = ["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", list_path]
            if reencode:
                cmd += [*video_codec_args("intermediate", keyframe_interval=15), "-c:a", "aac"]
            else:
                cmd += ["-c", "copy"]
            cmd.append(combined_path)
            return subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)

        cat = _concat(reencode=False)
        if cat.returncode != 0 or not os.path.exists(combined_path) or os.path.getsize(combined_path) == 0:
            cat = _concat(reencode=True)
            if cat.returncode != 0 or not os.path.exists(combined_path) or os.path.getsize(combined_path) == 0:
                return _fail("Failed to append the selected section to the clip.")

        # 3. Swap the combined file in for the editor source, atomically.
        os.replace(combined_path, source_path)
        tmp_paths.remove(combined_path)
        new_frames = _probe_frame_count(source_path, fps)
        if new_frames <= old_frames:
            return _fail("The extended source did not grow — nothing was added.")

        # 4. Record the extension + build caption words for the appended range.
        json_files = glob.glob(os.path.join(output_dir, "*_metadata.json"))
        origin, src_fps = _clip_caption_origin(output_dir, clip_index)
        words = []
        if json_files:
            with open(json_files[0]) as f:
                data = json.load(f)
            transcript = data.get("transcript") or {}
            ext_record = {
                "start_sec": start_sec,
                "end_sec": end_sec,
                "frameOffset": old_frames,
                "frames": new_frames - old_frames,
            }
            shorts = data.get("shorts", [])
            if 0 <= clip_index < len(shorts):
                shorts[clip_index].setdefault("extensions", []).append(ext_record)
                tmp_meta = json_files[0] + ".tmp"
                with open(tmp_meta, "w") as f:
                    json.dump(data, f, indent=2)
                os.replace(tmp_meta, json_files[0])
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
            aspect = "9:16"
            framing_matches = glob.glob(os.path.join(output_dir, f"*_clip_{clip_index + 1}.framing.json"))
            if framing_matches:
                with open(framing_matches[0]) as f:
                    fr = json.load(f)
                aspect = {
                    (1080, 1920): "9:16", (1080, 1080): "1:1",
                    (1080, 1350): "4:5", (1920, 1080): "16:9",
                }.get((fr.get("outputWidth"), fr.get("outputHeight")), "9:16")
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
                    "originalStartSec": start_sec,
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
    if not _safe_job_id(job_id):
        raise HTTPException(status_code=400, detail="Invalid job id")
    output_dir = os.path.join(OUTPUT_DIR, job_id)
    original_path = os.path.join(output_dir, "original.mp4")
    if not os.path.exists(original_path):
        raise HTTPException(
            status_code=409,
            detail="Original video not available for this project — process the video again to enable Extend.",
        )
    start_sec, end_sec = float(req.start_sec), float(req.end_sec)
    loop = asyncio.get_running_loop()
    duration = (await loop.run_in_executor(None, _probe_media, original_path))["duration"] or 0.0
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
        extend_tasks[task_id] = {"status": "pending", "created_at": now}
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
    output_dir = os.path.join(OUTPUT_DIR, job_id)
    json_files = glob.glob(os.path.join(output_dir, "*_metadata.json"))

    if not json_files:
        raise HTTPException(status_code=404, detail="Metadata not found")

    with open(json_files[0], 'r') as f:
        data = json.load(f)

    transcript = data.get('transcript')
    if not transcript:
        raise HTTPException(status_code=400, detail="Transcript not found in metadata")

    clips = data.get('shorts', [])
    if clip_index >= len(clips):
        raise HTTPException(status_code=404, detail="Clip not found")

    clip_data = clips[clip_index]
    clip_start = clip_data.get('start', 0)
    clip_end = clip_data.get('end', 0)

    # If this clip's framing.json already carries injected captions (Podcast
    # Trailer mode pre-writes retimed DOAC captions whose order/length differ
    # from the original transcript), return THOSE verbatim. The editor edits
    # captions by index into framing.subtitles.captions, so the transcript panel
    # must show the same list — re-deriving from the original transcript would
    # misalign indices and corrupt the captions on edit. Normal clips have no
    # injected subtitles, so they fall through to transcript-derived words.
    framing_files = glob.glob(os.path.join(output_dir, f"*_clip_{clip_index + 1}.framing.json"))
    if framing_files:
        try:
            with open(framing_files[0], 'r') as f:
                framing = json.load(f)
            injected = (framing.get('subtitles') or {}).get('captions')
            if injected:
                return {
                    "captions": injected,
                    "durationSec": clip_end - clip_start,
                    "language": transcript.get('language', 'en'),
                }
        except (OSError, json.JSONDecodeError):
            pass  # fall through to transcript-derived captions

    # Extract words within clip range and convert to CaptionWord format
    captions = []
    for segment in transcript.get('segments', []):
        for word_info in segment.get('words', []):
            if word_info['end'] > clip_start and word_info['start'] < clip_end:
                cap = {
                    "text": word_info.get('word', '').strip(),
                    "startMs": int((max(0, word_info['start'] - clip_start)) * 1000),
                    "endMs": int((max(0, word_info['end'] - clip_start)) * 1000),
                }
                # Soniox emits a per-word language tag (multilingual clips); pass
                # it through when present. Whisper output omits it — harmless.
                if word_info.get('language'):
                    cap["language"] = word_info['language']
                captions.append(cap)

    # Append caption words for any sections the user pulled in via "Extend a clip".
    # These live at the END of the padded _source.mp4, so their timings can't be
    # derived from the clip window above — they're recomputed from the recorded
    # extension frame offsets so a full editor reload keeps captions on the beat.
    extensions = clip_data.get('extensions') or []
    if extensions:
        origin, src_fps = _clip_caption_origin(output_dir, clip_index)
        for ext in extensions:
            captions.extend(_extension_caption_words(ext, transcript, origin, src_fps))

    duration_sec = clip_end - clip_start

    return {
        "captions": captions,
        "durationSec": duration_sec,
        "language": transcript.get('language', 'en'),
    }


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
    if not _safe_job_id(job_id):
        raise HTTPException(status_code=400, detail="Invalid job id")
    out = os.path.join(OUTPUT_DIR, job_id)
    if not os.path.isfile(os.path.join(out, translate_mod.SUBTITLES_FILE)):
        raise HTTPException(status_code=404, detail="No translation for this project")
    return out


def _translation_summary(job_id: str, output_dir: str) -> dict:
    try:
        data = translate_mod.load(output_dir)
    except (OSError, ValueError):
        data = {}
    return {
        "video_url": _video_url(job_id, "original.mp4"),
        "title": data.get("title"),
        "target_language": data.get("target_language"),
        "cue_count": len(data.get("cues") or []),
    }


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
    data["rules"] = {
        "max_line": translate_mod.MAX_LINE, "max_lines": translate_mod.MAX_LINES,
        "max_cps": translate_mod.MAX_CPS, "min_duration": translate_mod.MIN_DURATION,
        "max_duration": translate_mod.MAX_DURATION, "min_gap": translate_mod.MIN_GAP,
    }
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
    from fastapi.responses import Response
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
    context = [{"start": c["start"], "end": c["end"], "source": c["source"], "text": translate_mod._plain(c["text"])}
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
        loop = asyncio.get_event_loop()
        text = await loop.run_in_executor(None, work)
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"{ai.label} could not translate this line: {str(e)[:200]}")
    return {"text": translate_mod.wrap(text)}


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
            fonts_dir=os.path.join(os.path.dirname(os.path.abspath(__file__)), "fonts"),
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
    import httpx
    from fastapi.responses import JSONResponse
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
    import httpx
    from fastapi.responses import JSONResponse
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
    try:
        models = await asyncio.to_thread(llm.list_models, ai)
    except chatgpt_auth.NotSignedIn as e:
        raise HTTPException(status_code=401, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Couldn't load models from {ai.label}: {str(e)[:300]}")
    return {"provider": ai.provider, "models": models}


def _require_local(request: Request):
    # The ChatGPT tokens belong to whoever runs this computer; a public deployment
    # must not let visitors sign the server into (or out of) someone's plan.
    host = (request.client.host if request.client else "") or ""
    if host not in ("127.0.0.1", "::1", "localhost") and not os.environ.get("CHATGPT_ALLOW_REMOTE"):
        raise HTTPException(status_code=403, detail="Sign in with ChatGPT only works in the desktop app or a local run.")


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
async def chatgpt_status():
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
    x_gemini_key: Optional[str] = Header(None, alias="X-Gemini-Key")
):
    """AI emoji + keyword highlight pass over caption words (text-only Gemini).

    Returns {"emojis": {index: emoji, ...}, "highlights": [index, ...]} that the
    frontend merges into the subtitle captions by index. No video upload — the
    captions are text, so this is fast and cheap.
    """
    ai = _request_ai(request, allow_env_key=True)

    if not req.words:
        return {"emojis": {}, "highlights": []}

    try:
        def run_enhance():
            editor = VideoEditor(ai=ai)
            return editor.get_caption_enhancements(req.words)

        loop = asyncio.get_running_loop()
        result = await loop.run_in_executor(None, run_enhance)
        return result or {"emojis": {}, "highlights": []}
    except Exception as e:
        print(f"❌ Caption Enhancement Error: {e}")
        raise HTTPException(status_code=500, detail=str(e))


class BrollWord(BaseModel):
    text: str
    startMs: int

class BrollSuggestRequest(BaseModel):
    words: List[BrollWord]

@app.post("/api/broll/suggest")
async def suggest_broll(
    req: BrollSuggestRequest,
    request: Request,
    x_gemini_key: Optional[str] = Header(None, alias="X-Gemini-Key")
):
    """AI b-roll auto-placement pass over caption words (text-only Gemini).

    Returns {"suggestions": [{keyword, startMs, durationMs}, ...]} (up to 3).
    The frontend turns each keyword into a Pexels stock clip and inserts it at
    the suggested moment. No video upload — captions are text, so this is fast.
    """
    ai = _request_ai(request, allow_env_key=True)

    if not req.words:
        return {"suggestions": []}

    try:
        def run_suggest():
            editor = VideoEditor(ai=ai)
            words = [{"text": w.text, "startMs": w.startMs} for w in req.words]
            return editor.get_broll_suggestions(words)

        loop = asyncio.get_running_loop()
        result = await loop.run_in_executor(None, run_suggest)
        return {"suggestions": result or []}
    except Exception as e:
        print(f"❌ B-roll Suggestion Error: {e}")
        raise HTTPException(status_code=500, detail=str(e))

# --- Clip framing (non-destructive editor, docs/video-editor-plan.md §2) ---

FRAMING_LAYOUTS = {"fill", "fit", "split", "three", "four", "screenshare", "gameplay"}

def _find_framing_path(job_id: str, clip_index: int) -> str:
    output_dir = os.path.join(OUTPUT_DIR, job_id)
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
    """Optional feature payloads shared by all framing versions — light shape
    checks (the composition tolerates missing fields, so only reject obviously
    malformed types)."""
    for key in ("textOverlays", "broll"):
        if key in framing and not isinstance(framing[key], list):
            return f"{key} must be a list"
    if len(framing.get("textOverlays", [])) > 5:
        return "at most 5 text overlays are allowed"
    if len(framing.get("broll", [])) > 3:
        return "at most 3 b-roll inserts are allowed"
    music = framing.get("music")
    if music is not None and not isinstance(music, dict):
        return "music must be an object or null"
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
    if framing.get("version") not in (1, 2, 3):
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

    # v3: ordered clip list is the source of truth (no contiguity/coverage rules).
    if framing.get("version") == 3 or isinstance(framing.get("clips"), list):
        err = _validate_framing_clips(framing, duration)
        if err:
            return err
        return _validate_framing_features(framing)

    # --- v1/v2: contiguous, source-ordered segments + cuts ---
    clip_in = framing.get("clipInFrame", 0)
    clip_out = framing.get("clipOutFrame", duration)
    if not isinstance(clip_in, int) or not isinstance(clip_out, int):
        return "clipInFrame/clipOutFrame must be integers"
    if not (0 <= clip_in < clip_out <= duration):
        return "clip bounds out of range"
    cuts = framing.get("cuts", [])
    if not isinstance(cuts, list):
        return "cuts must be a list"
    prev_cut_end = clip_in
    kept = clip_out - clip_in
    for i, cut in enumerate(cuts):
        if not isinstance(cut, dict):
            return f"cuts[{i}] must be an object"
        cs, ce = cut.get("startFrame"), cut.get("endFrame")
        if not isinstance(cs, int) or not isinstance(ce, int) or ce <= cs:
            return f"cuts[{i}] has an invalid frame range"
        if cs < prev_cut_end or ce > clip_out:
            return f"cuts[{i}] is out of order or outside the clip bounds"
        prev_cut_end = ce
        kept -= ce - cs
    if kept < 2:
        return "cuts cannot remove the entire clip"

    segments = framing.get("segments")
    if not isinstance(segments, list) or not segments:
        return "segments must be a non-empty list"
    prev_end = clip_in
    for i, seg in enumerate(segments):
        if not isinstance(seg, dict):
            return f"segments[{i}] must be an object"
        if seg.get("layout") not in FRAMING_LAYOUTS:
            return f"segments[{i}].layout must be one of {sorted(FRAMING_LAYOUTS)}"
        start, end = seg.get("startFrame"), seg.get("endFrame")
        if not isinstance(start, int) or not isinstance(end, int) or end <= start:
            return f"segments[{i}] has an invalid frame range"
        if start != prev_end:
            return f"segments[{i}] is not contiguous with the previous segment"
        prev_end = end
        if not isinstance(seg.get("trackedFaceIds"), list):
            return f"segments[{i}].trackedFaceIds must be a list"
        keyframes = seg.get("cameraKeyframes")
        if not isinstance(keyframes, list):
            return f"segments[{i}].cameraKeyframes must be a list"
        for kf in keyframes:
            if not _crop_rect_valid(kf):
                return f"segments[{i}] has an out-of-bounds camera keyframe"
        manual = seg.get("manualCrop")
        if manual is not None and not _crop_rect_valid(manual):
            return f"segments[{i}].manualCrop is out of bounds"
        if not _panel_crops_valid(seg.get("panelCrops")):
            return f"segments[{i}].panelCrops is invalid"
    if prev_end != clip_out:
        return "segments must cover the clip bounds exactly"

    return _validate_framing_features(framing)

@app.get("/api/clips/{job_id}/{clip_index}/framing")
async def get_clip_framing(job_id: str, clip_index: int):
    framing_path = _find_framing_path(job_id, clip_index)
    with open(framing_path, 'r') as f:
        return json.load(f)

@app.put("/api/clips/{job_id}/{clip_index}/framing")
async def save_clip_framing(job_id: str, clip_index: int, request: Request):
    framing_path = _find_framing_path(job_id, clip_index)
    framing = await request.json()
    error = _validate_framing(framing)
    if error:
        raise HTTPException(status_code=422, detail=error)
    with open(framing_path, 'w') as f:
        json.dump(framing, f)
    return {"success": True}

class ApplyRenderRequest(BaseModel):
    job_id: str
    clip_index: int
    filename: str

@app.post("/api/clips/apply-render")
async def apply_render(req: ApplyRenderRequest):
    """
    Promote a render-service output file to be the clip's video. Mirrors the
    subtitle endpoint's bookkeeping: updates the in-memory job (when present)
    and the on-disk metadata so the results grid and downloads pick it up.
    Also stamps rendered_edited_at from the framing's editedAt so clients can
    skip re-rendering when the burn already matches the latest edit.
    """
    if not _safe_job_id(req.job_id):
        raise HTTPException(status_code=400, detail="Invalid job id")
    filename = os.path.basename(req.filename)
    if filename in ("", ".", ".."):
        raise HTTPException(status_code=400, detail="Invalid filename")
    output_dir = os.path.join(OUTPUT_DIR, req.job_id)
    rendered_path = os.path.join(output_dir, filename)
    if not os.path.isfile(rendered_path) or os.path.getsize(rendered_path) == 0:
        raise HTTPException(status_code=404, detail=f"Rendered file not found: {filename}")

    new_video_url = _video_url(req.job_id, filename)

    # Match this burn to the framing revision that produced it (if any).
    edited_at = None
    try:
        framing_path = _find_framing_path(req.job_id, req.clip_index)
        with open(framing_path, 'r') as f:
            framing_data = json.load(f)
        if isinstance(framing_data, dict):
            edited_at = framing_data.get('editedAt')
    except HTTPException:
        pass
    except Exception as e:
        print(f"⚠️ apply-render: could not read framing editedAt: {e}")

    json_files = glob.glob(os.path.join(output_dir, "*_metadata.json"))
    if json_files:
        try:
            with open(json_files[0], 'r') as f:
                data = json.load(f)
            clips = data.get('shorts', [])
            if req.clip_index < len(clips):
                clips[req.clip_index]['video_url'] = new_video_url
                if edited_at:
                    clips[req.clip_index]['rendered_edited_at'] = edited_at
                data['shorts'] = clips
                with open(json_files[0], 'w') as f:
                    json.dump(data, f, indent=4)
        except Exception as e:
            print(f"⚠️ apply-render: failed to update metadata.json: {e}")

    job = jobs.get(req.job_id)
    if job and 'result' in job and req.clip_index < len(job['result'].get('clips', [])):
        job['result']['clips'][req.clip_index]['video_url'] = new_video_url
        if edited_at:
            job['result']['clips'][req.clip_index]['rendered_edited_at'] = edited_at
        _persist_result(req.job_id)  # keep the on-disk snapshot in sync with edits

    out = {"success": True, "new_video_url": new_video_url}
    if edited_at:
        out["rendered_edited_at"] = edited_at
    return out

@app.post("/api/clips/{job_id}/{clip_index}/audio")
async def upload_clip_audio(job_id: str, clip_index: int, file: UploadFile = File(...)):
    """Store an uploaded music track in the job dir for the editor (E6)."""
    if not all(c.isalnum() or c in "-_" for c in job_id):
        raise HTTPException(status_code=400, detail="Invalid job ID")
    output_dir = os.path.join(OUTPUT_DIR, job_id)
    if not os.path.isdir(output_dir):
        raise HTTPException(status_code=404, detail="Job not found")
    ext = os.path.splitext(file.filename or "")[1].lower() or ".mp3"
    if ext not in (".mp3", ".m4a", ".wav", ".ogg", ".aac"):
        raise HTTPException(status_code=400, detail="Unsupported audio format")
    filename = f"clip_{clip_index}_music{ext}"
    dest = os.path.join(output_dir, filename)
    with open(dest, "wb") as out:
        out.write(await file.read())
    return {"url": _video_url(job_id, filename)}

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
    if not all(c.isalnum() or c in "-_" for c in job_id):
        raise HTTPException(status_code=400, detail="Invalid job ID")
    output_dir = os.path.join(OUTPUT_DIR, job_id)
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
    except HTTPException:
        if os.path.exists(dest):
            os.remove(dest)  # don't leave a truncated asset behind
        raise
    except Exception:
        # Disk full, disconnect, etc. — never leave a half-written asset.
        if os.path.exists(dest):
            os.remove(dest)
        raise
    return {"url": _video_url(job_id, filename), "kind": kind}

import httpx
import ssl
from http.cookiejar import CookieJar, DefaultCookiePolicy

# --- Zernio social integration (https://docs.zernio.com) ---
ZERNIO_API = "https://zernio.com/api/v1"


def _zernio_headers(api_key: str) -> dict:
    return {"Authorization": f"Bearer {api_key}"}


# Zernio uploads sit in temporary storage that expires 7 days after upload; a post that
# publishes after that references expired media and fails silently. Reject far-future
# schedules/reschedules up front with a clear message.
# ponytail: hard 7-day cap. Lift it only by uploading permanent media closer to publish time.
def _reject_if_beyond_media_window(scheduled_date: Optional[str]):
    if not scheduled_date:
        return
    try:
        when = datetime.fromisoformat(scheduled_date.replace("Z", "+00:00")).replace(tzinfo=None)
    except (ValueError, AttributeError):
        raise HTTPException(status_code=400, detail=f"Invalid scheduled date: {scheduled_date}")
    # Compare naively; hours of timezone slop don't matter at a 7-day boundary.
    if when - datetime.now() > timedelta(days=7):
        raise HTTPException(
            status_code=400,
            detail="Zernio can only schedule up to 7 days out (uploaded media expires after that). Pick a sooner time.",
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

    Sync on purpose: called from threads (BackgroundTasks) and from run_in_executor.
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


YOUTUBE_VISIBILITIES = ("public", "private", "unlisted")


def _youtube_visibility(value: Optional[str]) -> str:
    """Validate a caller-supplied YouTube visibility. Empty/missing -> "public".

    Trust boundary: this comes straight off the wire, so reject anything Zernio
    (and YouTube) wouldn't accept instead of forwarding it blindly.
    """
    if not value:
        return "public"
    if value not in YOUTUBE_VISIBILITIES:
        raise HTTPException(
            status_code=400,
            detail=f"Invalid YouTube visibility '{value}'. Must be one of: {', '.join(YOUTUBE_VISIBILITIES)}.",
        )
    return value


def _instagram_thumb_offset(value) -> int:
    """Milliseconds into the video to use as the Reel cover. Missing/bad -> 0 (first frame)."""
    try:
        return max(0, int(value))
    except (TypeError, ValueError):
        return 0


class SocialAccountTarget(BaseModel):
    accountId: str
    platform: str
    # Per-account platform options (per-account, not per-platform: a user can
    # connect two YouTube channels and want different settings for each).
    visibility: Optional[str] = None   # youtube: public | private | unlisted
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

    # Validate per-account options before the (potentially large) media upload.
    for acc in req.accounts:
        if acc.platform == "youtube":
            _youtube_visibility(acc.visibility)

    try:
        clip = job['result']['clips'][req.clip_index]
        # Prefer an explicit render filename (e.g. captions burn not applied to
        # video_url); otherwise use the clip's current video_url.
        if req.filename:
            filename = os.path.basename(req.filename)
            file_path = os.path.join(OUTPUT_DIR, req.job_id, filename)
            if not os.path.exists(file_path):
                raise HTTPException(status_code=404, detail=f"Rendered video not found: {filename}")
        else:
            # clip['video_url'] is "/videos/{job_id}/{filename}"; file lives in OUTPUT_DIR
            filename = unquote(clip['video_url'].split('/')[-1])
            file_path = os.path.join(OUTPUT_DIR, req.job_id, filename)
            if not os.path.exists(file_path):
                raise HTTPException(status_code=404, detail=f"Video file not found: {file_path}")

        final_title = req.title or clip.get('title') or clip.get('video_title_for_youtube_short') or 'Viral Short'
        final_description = req.description or clip.get('video_description_for_instagram') or clip.get('video_description_for_tiktok') or "Check this out!"

        loop = asyncio.get_running_loop()
        media_url = await loop.run_in_executor(
            None, _zernio_upload_media, req.api_key, file_path, "video/mp4"
        )

        platforms = []
        for acc in req.accounts:
            entry = {"platform": acc.platform, "accountId": acc.accountId}
            if acc.platform == "youtube":
                entry["platformSpecificData"] = {
                    "title": final_title,
                    "visibility": _youtube_visibility(acc.visibility),
                }
            elif acc.platform == "instagram":
                # Only send it when the user actually picked a cover frame — a
                # payload without it stays byte-identical to what we sent before.
                offset = _instagram_thumb_offset(acc.thumbOffset)
                if offset:
                    entry["platformSpecificData"] = {"thumbOffset": offset}
            platforms.append(entry)

        post_payload = {
            "title": final_title,
            "content": final_description,
            "platforms": platforms,
            "mediaItems": [{"type": "video", "url": media_url}],
        }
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
    # Same media-expiry ceiling as posting — a reschedule past the window would fail at publish.
    _reject_if_beyond_media_window(body.get("scheduledFor"))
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
