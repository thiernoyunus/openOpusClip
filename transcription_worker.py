"""Persistent Whisper transcription worker.

Loads the Whisper model exactly ONCE per app lifetime and serves transcription
requests on a TCP localhost socket. This is the difference between a pizza
oven that's pre-heated once and an oven you rebuild for every pizza: every
job after the first one is just the actual transcription.

Protocol (one JSON object per line on each socket):

    client -> worker: {"id": "<uuid>", "video_path": "...", "model_size": "base",
                       "backend": "auto"}
    worker -> client: {"id": "<uuid>", "result": {"text": ..., "segments": ...,
                                                  "language": ..., "backend": ...}}
                  or: {"id": "<uuid>", "error": "<message>"}  ("timed_out": true
                       when the job got stuck)

The worker is cross-platform:
  - Apple Silicon  -> mlx-whisper (when installed)
  - everything else -> faster-whisper (CPU int8 by default, CUDA float16 when
    a GPU is visible)

It is invoked as a long-lived subprocess by the FastAPI server (see
`app.py` lifespan). main.py video-processing subprocesses inherit
`OPENSHORTS_WHISPER_WORKER_PORT` from the FastAPI env and connect to the
worker that way, so they reuse the loaded model instead of booting their own.

Run directly for debugging:

    OPENSHORTS_WHISPER_WORKER_PORT=8765 python transcription_worker.py
"""
from __future__ import annotations

import json
import os
import socket
import sys
import threading
import time
import traceback

from ffmpeg_utils import media_duration
# Same module the rest of the app uses - keeps behaviour aligned (engine
# options, mlx-vs-faster selection) so the worker never drifts from what an
# inline call would have produced.
from transcription import (
    _transcribe_faster_whisper,
    _transcribe_mlx_whisper,
    release_models,
    resolve_backend,
)

# ---------------------------------------------------------------------------
# Config
# ---------------------------------------------------------------------------

# How long a job may go without finishing a segment before it counts as stuck
# (a long video on a slow computer legitimately takes hours in total).
REQUEST_TIMEOUT_S = float(os.environ.get("WHISPER_WORKER_REQUEST_TIMEOUT", "1800"))

# Give the model's memory back after this long without a job (0 = never). It
# stays warm for back-to-back videos; the next job after a break just reloads.
IDLE_UNLOAD_S = float(os.environ.get("WHISPER_WORKER_IDLE_UNLOAD", "300"))

# Listener settings - picked by FastAPI and passed via env. 0 means "let the
# OS assign a free port", which is what we use in normal startup.
PORT = int(os.environ.get("OPENSHORTS_WHISPER_WORKER_PORT", "0"))
HOST = os.environ.get("OPENSHORTS_WHISPER_WORKER_HOST", "127.0.0.1")

# Serialise sends so two handlers writing concurrently do not interleave on
# the same socket (a job's heartbeats and progress lines come from two threads).
_WRITE_LOCK = threading.Lock()

# Serialise cold model init (and inference) so concurrent threads never load
# multiple large Whisper models at once. Only the first request per model pays
# the load cost; the model cache keeps it warm afterwards.
_MODEL_LOCK = threading.Lock()

# When the last job finished; None while nothing is loaded.
_last_job_done = None


def _unload_if_idle(now):
    """Free the model once the worker has sat idle for IDLE_UNLOAD_S."""
    global _last_job_done
    if not IDLE_UNLOAD_S or _last_job_done is None or now - _last_job_done < IDLE_UNLOAD_S:
        return
    if not _MODEL_LOCK.acquire(blocking=False):
        return  # a job is running
    try:
        release_models()
        _last_job_done = None
        print("\U0001f4a4 [worker] idle; speech model unloaded.", file=sys.stderr, flush=True)
    finally:
        _MODEL_LOCK.release()


# ---------------------------------------------------------------------------
# Job execution
# ---------------------------------------------------------------------------

def _do_transcribe(video_path, model_size, backend, on_segment=None):
    """Resolve backend + dispatch. Mirrors transcription.transcribe() but
    without the silence-gap follow-up - that lives in the parent so the
    worker stays focused on the model.

    on_segment is forwarded to the backend so the handler can stream
    progress through the socket before the final result.

    Called inside _MODEL_LOCK; the handler manages heartbeat and lock."""
    selected = resolve_backend(backend)
    if selected == "mlx-whisper":
        try:
            return _transcribe_mlx_whisper(video_path, model_size, on_segment=on_segment)
        except Exception as exc:
            print(
                f"\u26a0\ufe0f  MLX Whisper failed inside worker ({exc}); falling back "
                f"to Faster-Whisper.",
                file=sys.stderr,
                flush=True,
            )
    return _transcribe_faster_whisper(video_path, model_size, on_segment=on_segment)


def _stall_limit(video_path, backend):
    """Seconds without a finished segment after which a job counts as stuck.
    MLX hands over all its segments at the end, so a long video gets as much
    time as it lasts."""
    if resolve_backend(backend) == "mlx-whisper":
        return max(REQUEST_TIMEOUT_S, media_duration(video_path) or 0)
    return REQUEST_TIMEOUT_S


# ---------------------------------------------------------------------------
# Networking
# ---------------------------------------------------------------------------

def _recv_message(conn):
    """Read exactly one newline-terminated JSON object. Returns dict or None
    on EOF."""
    buf = bytearray()
    while True:
        chunk = conn.recv(65536)
        if not chunk:
            return None if not buf else json.loads(buf.decode("utf-8"))
        buf.extend(chunk)
        nl = buf.find(b"\n")
        if nl != -1:
            line = bytes(buf[:nl])
            return json.loads(line.decode("utf-8"))


def _send_message(conn, payload):
    data = (json.dumps(payload) + "\n").encode("utf-8")
    with _WRITE_LOCK:
        conn.sendall(data)


class _ClientGone(BaseException):
    """The client hung up (job cancelled), so nobody wants this transcript.
    Not an Exception on purpose: _do_transcribe treats those as an MLX
    failure and would redo the whole job with Faster-Whisper."""


def _make_progress_sender(conn, req_id):
    """Return a progress callback that stops the transcription once the
    client has disconnected, so the next job does not wait behind it."""
    def _send(seg):
        try:
            _send_message(conn, {
                "id": req_id,
                "progress": f"   [{seg.get('start', 0):.2f}s -> {seg.get('end', 0):.2f}s] {seg.get('text', '')}",
            })
        except ConnectionError:
            raise _ClientGone() from None
        except Exception:
            pass  # best-effort progress
    return _send


def _handle(conn, addr):
    """One request per connection. Acquires the model lock with heartbeats,
    runs transcription in a background thread, and sends heartbeats from this
    thread so the client socket never times out -- even during long MLX calls
    that yield no segments until they return."""
    try:
        msg = _recv_message(conn)
        if not msg:
            return
        req_id = msg.get("id") or ""
        video_path = msg.get("video_path")
        model_size = msg.get("model_size", "base")
        backend = msg.get("backend", "auto")

        if not video_path or not os.path.exists(video_path):
            _send_message(conn, {
                "id": req_id,
                "error": f"video_path missing or not found: {video_path!r}",
            })
            return

        print(
            f"\U0001f4e5 [worker] job {req_id[:8]} -> {os.path.basename(video_path)} "
            f"(model={model_size}, backend={backend})",
            file=sys.stderr,
            flush=True,
        )

        stall_limit = _stall_limit(video_path, backend)

        # Acquire the model lock with heartbeats so the client socket never
        # times out while queued behind another job.
        while not _MODEL_LOCK.acquire(blocking=False):
            _send_message(conn, {"id": req_id, "heartbeat": True})
            time.sleep(5)

        # Run transcription in a background thread so this thread can keep
        # sending heartbeats. MLX transcribe() is a single blocking call that
        # yields no segments until it returns -- without heartbeats the client
        # times out and falls back to inline, defeating the serialization.
        result_holder = [None]
        error_holder = [None]
        cancelled = threading.Event()
        send_progress = _make_progress_sender(conn, req_id)
        last_progress = time.monotonic()

        def _on_segment(seg):
            nonlocal last_progress
            last_progress = time.monotonic()
            send_progress(seg)

        def _run():
            try:
                result_holder[0] = _do_transcribe(
                    video_path, model_size, backend, on_segment=_on_segment,
                )
            except _ClientGone:
                cancelled.set()
            except Exception as e:
                error_holder[0] = e

        t = threading.Thread(target=_run, daemon=True)
        t.start()

        try:
            heartbeat_ok = True
            while t.is_alive():
                remaining = stall_limit - (time.monotonic() - last_progress)
                if remaining <= 0:
                    # No segment for too long: the thread is stuck in native
                    # code, so it cannot be cancelled from Python, and
                    # heartbeats would let it stall the client forever.
                    # Exiting the process is the only guaranteed way to free
                    # the lock/socket/thread; the parent respawns a clean
                    # worker on the next job (see app._watch_whisper_worker()).
                    try:
                        _send_message(conn, {
                            "id": req_id,
                            "error": f"transcription timed out: no progress for {stall_limit:.0f}s",
                            "timed_out": True,
                        })
                    except Exception:
                        pass
                    print(
                        f"\u23f1\ufe0f [worker] job {req_id[:8]} made no progress "
                        f"for {stall_limit:.0f}s; exiting worker to "
                        f"clear the stuck thread.",
                        file=sys.stderr,
                        flush=True,
                    )
                    os._exit(1)
                t.join(timeout=min(10, remaining))
                if t.is_alive() and heartbeat_ok:
                    try:
                        _send_message(conn, {"id": req_id, "heartbeat": True})
                    except Exception:
                        # Client disconnected — stop sending but keep waiting
                        # for the transcription thread (it stops at its next
                        # progress line) so the lock is released only after
                        # inference finishes.
                        heartbeat_ok = False

            if cancelled.is_set():
                print(
                    f"\U0001f6d1 [worker] job {req_id[:8]} stopped: client disconnected",
                    file=sys.stderr,
                    flush=True,
                )
                return

            if error_holder[0] is not None:
                exc = error_holder[0]
                tb = traceback.format_exception(type(exc), exc, exc.__traceback__)
                print(
                    f"\u274c [worker] job {req_id[:8]} failed: {exc}\n{''.join(tb[:4])}",
                    file=sys.stderr,
                    flush=True,
                )
                _send_message(conn, {"id": req_id, "error": str(exc)})
                return

            result = result_holder[0]
            print(
                f"\u2705 [worker] job {req_id[:8]} done "
                f"(backend={result.get('backend')!r})",
                file=sys.stderr,
                flush=True,
            )
            _send_message(conn, {"id": req_id, "result": result})
        finally:
            global _last_job_done
            _last_job_done = time.monotonic()
            _MODEL_LOCK.release()

    except Exception as exc:
        print(
            f"\U0001f4a5 [worker] handler crashed: {exc}\n{traceback.format_exc()}",
            file=sys.stderr,
            flush=True,
        )
    finally:
        try:
            conn.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        conn.close()


# ---------------------------------------------------------------------------
# Lifecycle
# ---------------------------------------------------------------------------

def main():
    # Faster-Whisper / MLX both take a few seconds to load; preload nothing
    # here - the first request is the one that pays the load cost, then
    # `_load_faster_whisper`'s cache + mlx's internal cache keep it warm.
    # That keeps worker startup fast and lets us report "READY" the moment we
    # can accept connections.
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind((HOST, PORT))
    sock.listen(8)
    bound_port = sock.getsockname()[1]

    # Print "READY <port>" on stdout - the parent (FastAPI lifespan) waits for
    # this exact line so it knows when to hand jobs to us. Stderr is for
    # human-readable logs; stdout is the handshake channel.
    sys.stdout.write(f"READY {bound_port}\n")
    sys.stdout.flush()

    print(
        f"🚀 [worker] Whisper worker listening on {HOST}:{bound_port} "
        f"(python {sys.version.split()[0]})",
        file=sys.stderr,
        flush=True,
    )

    sock.settimeout(1.0)  # periodic check so KeyboardInterrupt / signals
    try:
        while True:
            try:
                conn, addr = sock.accept()
            except socket.timeout:
                _unload_if_idle(time.monotonic())
                continue
            except OSError:
                break
            # One thread per connection keeps the accept loop responsive.
            # The actual transcribe call holds the model lock anyway (faster-
            # whisper is process-singleton), so extra threads don't buy us
            # parallelism - they just keep accept() free.
            t = threading.Thread(target=_handle, args=(conn, addr), daemon=True)
            t.start()
    except KeyboardInterrupt:
        pass
    finally:
        try:
            sock.close()
        except OSError:
            pass
        print("👋 [worker] Whisper worker shutting down.", file=sys.stderr, flush=True)


if __name__ == "__main__":
    main()
