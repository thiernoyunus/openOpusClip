"""Self-checks for the persistent Whisper worker (transcription_worker.py).

Run: .venv/bin/python test_whisper_worker.py

Covers:
  - The TCP protocol round-trips a JSON request into a JSON response.
  - Missing-file requests surface as a structured error (not a crash).
  - transcribe() falls back to inline when OPENSHORTS_WHISPER_WORKER_PORT is
    unset (dev / single-process runs).
  - reset_worker_client() lets the client pick up a freshly-restarted worker.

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
    reset_worker_client,
)


ROOT = Path(__file__).resolve().parent


def _start_worker():
    """Boot the worker on an ephemeral port, return (proc, port)."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    env = os.environ.copy()
    env["OPENSHORTS_WHISPER_WORKER_PORT"] = str(port)
    env["OPENSHORTS_WHISPER_WORKER_HOST"] = "127.0.0.1"
    proc = subprocess.Popen(
        [sys.executable, "-u", "transcription_worker.py"],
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
                           "base", "auto", False)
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
    reset_worker_client()
    try:
        assert get_worker_client() is None, "expected inline fallback"
    finally:
        if saved is not None:
            os.environ["OPENSHORTS_WHISPER_WORKER_PORT"] = saved
        reset_worker_client()


def test_client_picks_up_after_restart():
    """After the worker process is killed and a fresh one starts on a new
    port, the client should re-probe and connect on the next call rather
    than holding onto the stale socket."""
    proc_a, port_a = _start_worker()
    _stop_worker(proc_a)

    # First probe caches the negative answer.
    os.environ["OPENSHORTS_WHISPER_WORKER_PORT"] = str(port_a)
    reset_worker_client()
    assert get_worker_client() is None, "client should fail to connect after kill"

    # New worker on a fresh port.
    proc_b, port_b = _start_worker()
    try:
        os.environ["OPENSHORTS_WHISPER_WORKER_PORT"] = str(port_b)
        reset_worker_client()
        client = get_worker_client()
        assert client is not None, "client should reconnect after worker restart"
        assert client.port == port_b
        # And the missing-file path still works on the new worker.
        try:
            client.request("/nope.mp4", "base", "auto", False)
        except RuntimeError:
            pass
        else:
            raise AssertionError("expected error for missing file")
    finally:
        _stop_worker(proc_b)
        reset_worker_client()
        os.environ.pop("OPENSHORTS_WHISPER_WORKER_PORT", None)


def test_transcribe_module_still_has_inline_fallback_intact():
    """Regression guard: the worker path must not have stripped the inline
    backends. We mock the worker as unavailable and verify the dispatch
    logic still resolves correctly."""
    reset_worker_client()
    # resolve_backend is the public seam; it should still behave the same.
    os.environ.pop("OPENSHORTS_WHISPER_WORKER_PORT", None)
    assert transcription.resolve_backend("faster") == "faster-whisper"
    assert transcription.resolve_backend("mlx") == "mlx-whisper"
    assert transcription.normalize_model("turbo") == "large-v3-turbo"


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


def test_worker_exits_when_job_exceeds_timeout():
    """A job stuck forever (e.g. a hung model download, exactly what caused
    the "processing for 2 hours" report this test guards against) must not
    be able to out-wait every timeout via heartbeats. The worker enforces a
    hard ceiling (REQUEST_TIMEOUT_S) and exits rather than hanging forever,
    so the parent's watchdog (app._watch_whisper_worker) can respawn a clean
    one. We patch _do_transcribe to hang indefinitely and shrink the ceiling
    via the env var so the test itself completes quickly."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()

    # A worker script that hangs "transcription" forever but has a 1s ceiling.
    hang_script = ROOT / "_hang_worker_for_test.py"
    hang_script.write_text(
        "import sys, time\n"
        "sys.path.insert(0, %r)\n"
        "import transcription_worker as w\n"
        "w._do_transcribe = lambda *a, **k: time.sleep(3600)\n"
        "w.main()\n" % str(ROOT)
    )
    env = os.environ.copy()
    env["OPENSHORTS_WHISPER_WORKER_PORT"] = str(port)
    env["OPENSHORTS_WHISPER_WORKER_HOST"] = "127.0.0.1"
    env["WHISPER_WORKER_REQUEST_TIMEOUT"] = "1"
    proc = subprocess.Popen(
        [sys.executable, "-u", str(hang_script)],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        env=env,
        cwd=str(ROOT),
    )
    try:
        deadline = time.time() + 15
        banner = ""
        while time.time() < deadline:
            line = proc.stdout.readline()
            if not line:
                raise RuntimeError("worker exited before READY")
            banner = line.decode("utf-8").strip()
            if banner.startswith("READY "):
                break
        assert banner.startswith("READY "), banner

        # Fire a request; a video file just needs to exist for the worker to
        # accept the job (it never actually reads it -- _do_transcribe is
        # mocked to hang).
        with tempfile.NamedTemporaryFile(suffix=".mp4") as f:
            client = _WorkerClient("127.0.0.1", port)
            try:
                client.request(f.name, "tiny", "auto", False)
            except RuntimeError as exc:
                assert "timed out" in str(exc), str(exc)
            else:
                raise AssertionError("expected timeout error, got a result")

        # The worker process must have exited on its own (not just sent an
        # error and kept the stuck thread/lock alive forever).
        assert proc.wait(timeout=5) != 0
    finally:
        _stop_worker(proc)
        hang_script.unlink(missing_ok=True)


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
                str(Path(tmp, "next.mp4")), "base", backend, False)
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
    must now give up after WHISPER_WORKER_READY_TIMEOUT and kill the
    unresponsive process rather than hang."""
    import app  # noqa: F401 (imports FastAPI etc.)

    # A worker script that never prints READY.
    silent_script = ROOT / "_silent_worker_for_test.py"
    silent_script.write_text("import time\ntime.sleep(3600)\n")
    env_saved = {
        k: os.environ.get(k)
        for k in ("OPENSHORTS_WHISPER_WORKER_PORT", "WHISPER_WORKER_READY_TIMEOUT")
    }
    orig_ready_timeout = app._WHISPER_WORKER_READY_TIMEOUT_S
    spawned = []
    try:
        # Point _start_whisper_worker at our silent script instead of the
        # real worker, with a short ready-timeout so the test is fast.
        app._WHISPER_WORKER_READY_TIMEOUT_S = 1.0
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

        assert elapsed < 10, f"blocked for {elapsed:.1f}s, expected ~1s bound"
        assert app._whisper_worker_proc is None, "should not adopt a silent worker"
        # It's not enough that we didn't adopt it -- it must actually be dead,
        # not left running/zombied in the background.
        assert len(spawned) == 1
        assert spawned[0].wait(timeout=5) is not None, "silent worker was not reaped"
    finally:
        for k, v in env_saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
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


if __name__ == "__main__":
    test_protocol_round_trip_missing_file_surfaces_as_error()
    print("✓ protocol round-trip (missing-file error path)")
    test_transcribe_falls_back_inline_when_no_worker()
    print("✓ inline fallback when no worker env var")
    test_client_picks_up_after_restart()
    print("✓ client reconnects after worker restart")
    test_transcribe_module_still_has_inline_fallback_intact()
    print("✓ inline backends intact")
    test_app_lifespan_boots_worker()
    print("✓ app._start_whisper_worker() boots & stops a worker")
    test_worker_exits_when_job_exceeds_timeout()
    print("✓ worker self-exits on a stuck job past its timeout ceiling")
    test_cancelled_job_stops_and_next_job_runs()
    test_cancelled_mlx_job_does_not_restart_on_faster_whisper()
    test_only_a_disconnect_stops_the_transcription()
    print("✓ a cancelled job stops and the next one runs")
    test_start_whisper_worker_bounds_ready_wait()
    print("✓ worker startup gives up (doesn't hang) when READY never arrives")
    test_models_are_freed_after_use()
    print("✓ speech models are freed after use")
    test_worker_unloads_only_when_idle()
    print("✓ worker unloads its model only when idle")
    print("\nAll Whisper worker self-checks passed.")
