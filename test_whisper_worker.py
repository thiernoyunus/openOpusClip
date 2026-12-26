"""Self-checks for the persistent Whisper worker (transcription_worker.py).

Run: .venv/bin/python -m pytest test_whisper_worker.py

Covers:
  - The TCP protocol round-trips a JSON request into a JSON response.
  - Missing-file requests surface as a structured error (not a crash).
  - transcribe() falls back to inline when OPENSHORTS_WHISPER_WORKER_PORT is
    unset (dev / single-process runs).
  - A stuck job is stopped, a slow one that keeps going is not.

Heavy audio transcription is intentionally NOT exercised here: pulling in
faster-whisper's model load for unit tests would be slow and require a real
audio file. End-to-end smoke is in the PR description.
"""
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

import transcription
from transcription import (
    _WorkerClient,
    get_worker_client,
)


ROOT = Path(__file__).resolve().parent


def _start_worker(script="transcription_worker.py", **extra_env):
    """Boot the worker on an ephemeral port, return (proc, port)."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    env = os.environ.copy()
    env["OPENSHORTS_WHISPER_WORKER_PORT"] = str(port)
    env["OPENSHORTS_WHISPER_WORKER_HOST"] = "127.0.0.1"
    env.update(extra_env)
    proc = subprocess.Popen(
        [sys.executable, "-u", script],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        env=env,
        cwd=str(ROOT),
    )
    # Worker prints "READY <port>" once it's listening. Bail fast if it dies.
    deadline = time.time() + 15
    banner = ""
    while time.time() < deadline:
        line = proc.stdout.readline()
        if not line:
            raise RuntimeError("Whisper worker exited before announcing READY.")
        banner = line.decode("utf-8").strip()
        if banner.startswith("READY "):
            break
    assert banner.startswith("READY "), banner
    announced = int(banner.split()[1])
    assert announced == port, (announced, port)
    return proc, port


def _stop_worker(proc):
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()


def test_protocol_round_trip_missing_file_surfaces_as_error():
    """Without Whisper involved, the protocol still round-trips: a request for
    a non-existent file must come back as a structured error (never a hang or
    a crash that would kill the worker)."""
    proc, port = _start_worker()
    try:
        client = _WorkerClient("127.0.0.1", port)
        try:
            client.request("/nonexistent/path/that/should/not/exist.mp4",
                           "base", "auto")
        except RuntimeError as exc:
            assert "not found" in str(exc), str(exc)
        else:
            raise AssertionError("expected RuntimeError for missing file")
    finally:
        _stop_worker(proc)


def test_transcribe_falls_back_inline_when_no_worker():
    """No OPENSHORTS_WHISPER_WORKER_PORT -> get_worker_client() returns None,
    so transcribe() will take the inline path. We don't actually transcribe
    anything here (would need Whisper); we only verify the routing."""
    saved = os.environ.pop("OPENSHORTS_WHISPER_WORKER_PORT", None)
    try:
        assert get_worker_client() is None, "expected inline fallback"
    finally:
        if saved is not None:
            os.environ["OPENSHORTS_WHISPER_WORKER_PORT"] = saved


def test_client_picks_up_after_restart():
    """After the worker process is killed and a fresh one starts on a new
    port, the client should connect to that one."""
    with socket.socket() as dead:  # a port nobody listens on, like a killed worker's
        dead.bind(("127.0.0.1", 0))
        port_a = dead.getsockname()[1]

    os.environ["OPENSHORTS_WHISPER_WORKER_PORT"] = str(port_a)
    assert get_worker_client() is None, "client should fail to connect after kill"

    # New worker on a fresh port.
    proc_b, port_b = _start_worker()
    try:
        os.environ["OPENSHORTS_WHISPER_WORKER_PORT"] = str(port_b)
        client = get_worker_client()
        assert client is not None, "client should reconnect after worker restart"
        assert client.port == port_b
    finally:
        _stop_worker(proc_b)
        os.environ.pop("OPENSHORTS_WHISPER_WORKER_PORT", None)


def test_app_lifespan_boots_worker(monkeypatched=False):
    """Smoke-check that app._start_whisper_worker() actually spawns a worker
    subprocess and reads its READY banner. We import app lazily so the test
    stays independent of uvicorn being on the path."""
    import app  # noqa: F401  (imports FastAPI etc.)

    # Don't actually leave a worker running.
    try:
        app._start_whisper_worker()
        proc = app._whisper_worker_proc
        assert proc is not None and proc.poll() is None, "worker not running"
        # Ensure the env var was advertised so subprocesses can see it.
        assert os.environ.get("OPENSHORTS_WHISPER_WORKER_PORT"), "port not exported"
    finally:
        app._stop_whisper_worker()
        assert app._whisper_worker_proc is None
        os.environ.pop("OPENSHORTS_WHISPER_WORKER_PORT", None)


def _run_with_stub(body, **extra_env):
    """Send one job to a worker whose transcription is replaced by `body`, the
    source of _do_transcribe. Returns (result or the raised error, process)."""
    with tempfile.TemporaryDirectory() as tmp:
        script, video = Path(tmp, "stub.py"), Path(tmp, "video.mp4")
        script.write_text(
            "import sys, time\n"
            f"sys.path.insert(0, {str(ROOT)!r})\n"
            "import transcription_worker as w\n"
            f"{body}\n"
            "w._do_transcribe = _do_transcribe\n"
            "w.main()\n"
        )
        video.touch()
        proc, port = _start_worker(str(script), **extra_env)
        try:
            return _WorkerClient("127.0.0.1", port).request(str(video), "tiny", "faster-whisper"), proc
        except RuntimeError as exc:
            return exc, proc


def test_worker_exits_when_a_job_is_stuck():
    """A job stuck forever (e.g. a hung model download, exactly what caused
    the "processing for 2 hours" report this test guards against) must not
    be able to out-wait every timeout via heartbeats. The worker exits rather
    than hanging forever, so the parent's watchdog (app._watch_whisper_worker)
    can respawn a clean one."""
    error, proc = _run_with_stub(
        "def _do_transcribe(*a, **k): time.sleep(3600)", WHISPER_WORKER_REQUEST_TIMEOUT="1")
    try:
        assert isinstance(error, transcription.WorkerTimeout) and "timed out" in str(error), error
        # The worker process must have exited on its own (not just sent an
        # error and kept the stuck thread/lock alive forever).
        assert proc.wait(timeout=5) != 0
    finally:
        _stop_worker(proc)


def test_slow_job_that_keeps_finishing_segments_is_not_stopped():
    """The limit is on time without a new segment, not on the whole job: a
    long video on a slow computer may take hours."""
    result, proc = _run_with_stub(
        "def _do_transcribe(*a, on_segment):\n"
        "    for i in range(8):\n"
        "        time.sleep(0.4)\n"
        "        on_segment({'start': i, 'end': i + 1, 'text': 'hi'})\n"
        "    return {'text': 'done'}", WHISPER_WORKER_REQUEST_TIMEOUT="1.5")
    _stop_worker(proc)
    assert result == {"text": "done"}, result


def test_mlx_gets_as_long_as_the_video_lasts():
    """MLX hands over all its segments at the end, so silence is normal."""
    from unittest.mock import patch
    import transcription_worker as w

    with patch.object(w, "media_duration", lambda path: 7200.0):
        assert w._stall_limit("x.mp4", "mlx-whisper") == 7200.0
        assert w._stall_limit("x.mp4", "faster-whisper") == w.REQUEST_TIMEOUT_S
    with patch.object(w, "media_duration", lambda path: None):
        assert w._stall_limit("x.mp4", "mlx-whisper") == w.REQUEST_TIMEOUT_S


def test_stuck_worker_job_is_not_repeated_inline():
    """The inline run would get stuck the same way, without any limit."""
    from unittest.mock import MagicMock, patch

    worker = MagicMock()
    worker.request.side_effect = transcription.WorkerTimeout("timed out")
    with patch.object(transcription, "ensure_model_downloaded"), \
            patch.object(transcription, "resolve_backend", lambda: "faster-whisper"), \
            patch.object(transcription, "get_worker_client", lambda: worker), \
            patch.object(transcription, "_transcribe_faster_whisper") as inline:
        try:
            transcription.transcribe("x.mp4")
        except transcription.WorkerTimeout:
            pass
        else:
            raise AssertionError("expected the timeout to be reported")
    inline.assert_not_called()


# The real worker and the real transcription code, with stand-in models: each
# speech segment takes 0.2 s, "long*" files have 60 of them, others have 2.
# Every segment, generator close and model load is logged to a file.
_STUB_WORKER = """
import os, sys, time, types
sys.path.insert(0, %r)
def log(s):
    with open(os.environ["STUB_LOG"], "a") as f: f.write(s + "\\n")
class Model:
    def __init__(self, *a, **k): log("load")
    def transcribe(self, path, **k):
        name = os.path.basename(path)
        def segments():
            try:
                for i in range(60 if name.startswith("long") else 2):
                    time.sleep(0.2)
                    log("segment " + name)
                    yield types.SimpleNamespace(start=i, end=i + 1, text="hi", words=[])
            finally:
                log("closed " + name)
        return segments(), types.SimpleNamespace(language="en", language_probability=1.0)
def mlx(path, **k):
    log("mlx " + os.path.basename(path))
    time.sleep(1)
    return {"text": "hi", "language": "en",
            "segments": [{"start": i, "end": i + 1, "text": "hi", "words": []} for i in range(200)]}
sys.modules["faster_whisper"] = types.SimpleNamespace(WhisperModel=Model)
sys.modules["mlx_whisper"] = types.SimpleNamespace(transcribe=mlx)
import transcription_worker as w
w.main()
""" % str(ROOT)


def _run_cancel_scenario(backend, cancel_after):
    """Start a long job, hang up after `cancel_after` seconds, then send a
    short job. Returns (short job's result, seconds it took, stub log)."""
    with tempfile.TemporaryDirectory() as tmp:
        for name in ("stub.py", "long.mp4", "next.mp4", "log"):
            Path(tmp, name).write_text(_STUB_WORKER if name == "stub.py" else "")
        env = dict(os.environ, OPENSHORTS_WHISPER_WORKER_PORT="0",
                   STUB_LOG=str(Path(tmp, "log")), WHISPER_DEVICE="cpu")
        proc = subprocess.Popen([sys.executable, "-u", str(Path(tmp, "stub.py"))],
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                env=env, cwd=str(ROOT))
        try:
            port = int(proc.stdout.readline().split()[1])
            # The worker's print()s share this pipe; keep it drained.
            threading.Thread(target=proc.stdout.read, daemon=True).start()
            sock = socket.create_connection(("127.0.0.1", port))
            sock.sendall((json.dumps({"id": "long", "backend": backend,
                                      "video_path": str(Path(tmp, "long.mp4"))}) + "\n").encode())
            time.sleep(cancel_after)
            sock.close()
            start = time.monotonic()
            result = _WorkerClient("127.0.0.1", port).request(
                str(Path(tmp, "next.mp4")), "base", backend)
            return result, time.monotonic() - start, Path(tmp, "log").read_text().splitlines()
        finally:
            _stop_worker(proc)


def test_cancelled_job_stops_and_next_job_runs():
    """A cancelled job used to transcribe to the end while the next video
    waited. It must stop, and leave the loaded model fit for the next job."""
    result, _, log = _run_cancel_scenario("faster-whisper", 1)
    assert log.count("segment long.mp4") < 30, log.count("segment long.mp4")
    assert log.count("closed long.mp4") == 1
    assert log.count("load") == 1, "model must stay loaded, not be rebuilt"
    assert len(result["segments"]) == 2


def test_cancelled_mlx_job_does_not_restart_on_faster_whisper():
    """MLX reports progress only once it is done, so a hang-up is noticed
    then. It must not look like an MLX failure and redo the job."""
    result, _, log = _run_cancel_scenario("mlx-whisper", 0.3)
    assert log == ["mlx long.mp4", "mlx next.mp4"], log
    assert result["backend"] == "mlx-whisper"


def test_only_a_disconnect_stops_the_transcription():
    """Any other trouble sending a progress line is ignored: the client is
    still there and wants its transcript."""
    import transcription_worker as w

    class Conn:
        def __init__(self, exc):
            self.exc = exc

        def sendall(self, data):
            raise self.exc

    w._make_progress_sender(Conn(OSError("no buffer space")), "x")({})
    w._make_progress_sender(Conn(None), "x")({"start": None})
    for exc in (BrokenPipeError(), ConnectionResetError(), ConnectionAbortedError()):
        try:
            w._make_progress_sender(Conn(exc), "x")({})
        except w._ClientGone:
            pass
        else:
            raise AssertionError(f"{exc!r} should stop the transcription")


def test_start_whisper_worker_bounds_ready_wait():
    """Regression guard for a real review finding: _start_whisper_worker()
    used to block on a plain readline() with no timeout, so a worker that
    hangs before announcing READY (e.g. the same stuck-download class of bug
    the timeout/watchdog pair exists to catch) could freeze whoever called
    it -- including the watchdog, on the app's event loop -- forever. It
    must now give up after _WHISPER_WORKER_READY_TIMEOUT_S and kill the
    unresponsive process rather than hang."""
    import app  # noqa: F401 (imports FastAPI etc.)

    # A worker script that never prints READY.
    silent_script = ROOT / "_silent_worker_for_test.py"
    silent_script.write_text("import time\ntime.sleep(3600)\n")
    port_saved = os.environ.get("OPENSHORTS_WHISPER_WORKER_PORT")
    orig_ready_timeout = app._WHISPER_WORKER_READY_TIMEOUT_S
    spawned = []
    try:
        # Point _start_whisper_worker at our silent script instead of the
        # real worker, with a short ready-timeout so the test is fast.
        app._WHISPER_WORKER_READY_TIMEOUT_S = 0.2
        real_popen = subprocess.Popen

        def fake_popen(cmd, **kwargs):
            cmd = [sys.executable, "-u", str(silent_script)]
            proc = real_popen(cmd, **kwargs)
            spawned.append(proc)
            return proc

        subprocess.Popen = fake_popen
        try:
            start = time.monotonic()
            app._start_whisper_worker()
            elapsed = time.monotonic() - start
        finally:
            subprocess.Popen = real_popen

        assert elapsed < 10, f"blocked for {elapsed:.1f}s, expected ~0.2s bound"
        assert app._whisper_worker_proc is None, "should not adopt a silent worker"
        # It's not enough that we didn't adopt it -- it must actually be dead,
        # not left running/zombied in the background.
        assert len(spawned) == 1
        assert spawned[0].wait(timeout=5) is not None, "silent worker was not reaped"
    finally:
        if port_saved is None:
            os.environ.pop("OPENSHORTS_WHISPER_WORKER_PORT", None)
        else:
            os.environ["OPENSHORTS_WHISPER_WORKER_PORT"] = port_saved
        app._WHISPER_WORKER_READY_TIMEOUT_S = orig_ready_timeout
        silent_script.unlink(missing_ok=True)
        app._stop_whisper_worker()


def test_models_are_freed_after_use():
    """release_models() must drop every cached model (they are 1-4 GB each),
    including MLX's, whose module is shadowed by a function of the same name."""
    import types
    from unittest.mock import patch
    import transcription
    import word_align

    transcription._MODEL_CACHE[("base", "cpu", "int8")] = object()
    word_align._session = object()
    holder = types.SimpleNamespace(model=object(), model_path="x")
    mlx = types.SimpleNamespace(ModelHolder=holder)
    with patch.dict(sys.modules, {"mlx_whisper.transcribe": mlx}):
        transcription.release_models()
    assert not transcription._MODEL_CACHE
    assert word_align._session is None
    assert holder.model is None and holder.model_path is None


def test_worker_unloads_only_when_idle():
    from unittest.mock import patch
    import transcription_worker as w

    calls = []
    with patch.object(w, "release_models", lambda: calls.append(1)), \
            patch.object(w, "IDLE_UNLOAD_S", 300.0), \
            patch.object(w, "_last_job_done", None):
        w._unload_if_idle(1000.0)      # nothing ever loaded
        w._last_job_done = 1000.0
        w._unload_if_idle(1299.0)      # still warm for the next video
        with w._MODEL_LOCK:
            w._unload_if_idle(2000.0)  # a job is running
        assert calls == []
        w._unload_if_idle(2000.0)
        w._unload_if_idle(3000.0)      # already unloaded: not again
        assert calls == [1]
