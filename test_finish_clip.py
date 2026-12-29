"""A clip's finished video is made when it is first asked for. It has to be the
same file the pipeline would have made straight away."""
import asyncio
import json
import os
import signal
import socket
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import suppress

import httpx
import pytest
from fastapi.testclient import TestClient

import app
import main


@pytest.fixture(scope="module")
def source(tmp_path_factory):
    path = str(tmp_path_factory.mktemp("src") / "t_clip_1_source.mp4")
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30000/1001:d=2",
         "-f", "lavfi", "-i", "sine=d=2", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", path], check=True)
    return path


@pytest.mark.parametrize("layout", ["TRACK", "GENERAL", "SPLIT", "STATIC"])
def test_finished_later_is_the_same_file(source, tmp_path, monkeypatch, layout):
    monkeypatch.setattr(main, "analyze_scenes_strategy",
                        lambda _, scenes: ["TRACK" if layout == "STATIC" else layout] * len(scenes))
    plan_static = (lambda *a: ((100, 0, 302, 360), main.FaceTrackRecorder(640, 360), {}, {})) if layout == "STATIC" else (lambda *a: None)
    monkeypatch.setattr(main, "plan_static_reframe", plan_static)
    window = {"bake_in_frame": 10, "bake_out_frame": 50}
    now, later, plan = str(tmp_path / "now.mp4"), str(tmp_path / "later.mp4"), str(tmp_path / "later.finish.json")
    main.process_video_to_vertical(source, now, str(tmp_path / "a.json"), **window)
    main.process_video_to_vertical(source, later, str(tmp_path / "b.json"), analysis_only=True, finish_plan_path=plan, **window)
    assert not os.path.exists(later)
    main.finish_clip(source, plan, later)
    with open(now, "rb") as a, open(later, "rb") as b:
        assert a.read() == b.read()
    assert sorted(os.listdir(tmp_path)) == ["a.json", "b.json", "later.finish.json", "later.mp4", "now.mp4"]


@pytest.fixture
def project(tmp_path, monkeypatch):
    monkeypatch.setattr(app, "OUTPUT_DIR", str(tmp_path))
    monkeypatch.setattr(app.app.router, "routes", list(app.app.router.routes))
    job = tmp_path / "job1"
    job.mkdir()
    for name in ("t_clip_1_source.mp4", "t_clip_1.framing.json", "t_clip_1.finish.json"):
        (job / name).write_text("{}")
    return job


def _files(project):
    from fastapi import FastAPI
    server = FastAPI()
    server.mount("/videos", app.ProjectFiles(directory=str(project.parent)))
    return TestClient(server)


def _fake_main(monkeypatch, script):
    """Stands in for main.py: runs script with `out` set to the video's path."""
    runs, real = [], subprocess.Popen

    def popen(cmd, *args, **kw):
        if "--finish-out" in cmd:
            runs.append(cmd)
            cmd = [sys.executable, "-c", "import sys, time; out = sys.argv[1]\n" + script, cmd[-1]]
        return real(cmd, *args, **kw)

    monkeypatch.setattr(app.subprocess, "Popen", popen)
    return runs


def test_asking_for_the_video_makes_it_once(project, monkeypatch):
    runs = _fake_main(monkeypatch, "open(out, 'w').write('video')")
    files = _files(project)
    assert files.get("/videos/job1/t_clip_1.mp4").content == b"video"
    assert files.get("/videos/job1/t_clip_1.mp4").content == b"video"
    assert len(runs) == 1
    assert files.get("/videos/job1/t_clip_2.mp4").status_code == 404
    assert len(runs) == 1


def test_an_empty_video_is_made_again(project, monkeypatch):
    (project / "t_clip_1.mp4").write_bytes(b"")
    _fake_main(monkeypatch, "open(out, 'w').write('video')")
    assert _files(project).get("/videos/job1/t_clip_1.mp4").content == b"video"


def test_a_failure_says_why_and_can_be_tried_again(project, monkeypatch):
    _fake_main(monkeypatch, "sys.exit('No space left on device')")
    res = _files(project).get("/videos/job1/t_clip_1.mp4")
    assert res.status_code == 500 and "disk is full" in res.text
    _fake_main(monkeypatch, "open(out, 'w').write('video')")
    assert _files(project).get("/videos/job1/t_clip_1.mp4").content == b"video"


def test_a_stuck_run_is_stopped(project, monkeypatch):
    monkeypatch.setattr(app, "FINISH_TIMEOUT_SECONDS", 0.5)
    _fake_main(monkeypatch, "time.sleep(60)")
    began = time.monotonic()
    assert _files(project).get("/videos/job1/t_clip_1.mp4").status_code == 500
    assert time.monotonic() - began < 20


def test_waiting_downloads_leave_other_requests_alone(project, monkeypatch):
    names = [f"t_clip_{n}" for n in range(1, 41)]
    for name in names:
        (project / f"{name}.finish.json").write_text("{}")
    runs = _fake_main(monkeypatch, "time.sleep(60)")

    async def scenario():
        waiting = [asyncio.create_task(app._finished_clip_file(str(project / f"{n}.mp4"))) for n in names]
        while not app._finishing["process"]:
            await asyncio.sleep(0.05)
        await asyncio.wait_for(asyncio.to_thread(lambda: None), 5)
        for task in waiting:  # the ones still in the queue are given up too
            task.cancel()
        # Deleting the clip stops the run that is making its video.
        await asyncio.wait_for(asyncio.to_thread(app._stop_finishing, str(project), "_clip_1.mp4"), 15)

    asyncio.run(scenario())
    app._finish_pool.submit(lambda: None).result(timeout=15)
    assert len(runs) == 1


@pytest.mark.skipif(sys.platform == "win32", reason="Windows stops the whole process tree at once")
def test_quitting_does_not_wait_for_downloads(tmp_path):
    """The real web server, told to quit with two downloads and a save open."""
    job = tmp_path / "job1"
    job.mkdir()
    for n in (1, 2):
        (job / f"t_clip_{n}.finish.json").write_text("{}")
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    (tmp_path / "server.py").write_text(f"""
import asyncio, subprocess, sys, uvicorn
import app
real = subprocess.Popen
def popen(cmd, *a, **kw):
    if "--finish-out" in cmd:
        cmd = [sys.executable, "-c", "import sys, time; open(sys.argv[1] + '.run', 'w').close(); time.sleep(60)", cmd[-1]]
    return real(cmd, *a, **kw)
app.subprocess.Popen = popen
app._start_whisper_worker = lambda: None
@app.app.get("/slow-save")
async def slow_save():
    open({str(tmp_path / "saving")!r}, "w").close()
    await asyncio.sleep(3)
    return "saved"
app.app.router.routes.insert(0, app.app.router.routes.pop())  # before the dashboard's catch-all
uvicorn.run(app.app, host="127.0.0.1", port={port}, log_level="warning")
""")
    server = subprocess.Popen([sys.executable, str(tmp_path / "server.py")], start_new_session=True, env={
        **os.environ, "OPENSHORTS_OUTPUT_DIR": str(tmp_path), "PYTHONPATH": os.path.dirname(os.path.abspath(app.__file__))})
    pool, url = ThreadPoolExecutor(3), f"http://127.0.0.1:{port}"
    try:
        for _ in range(300):
            with suppress(OSError):
                socket.create_connection(("127.0.0.1", port)).close()
                break
            time.sleep(0.1)
        downloads = [pool.submit(httpx.get, f"{url}/videos/job1/t_clip_{n}.mp4", timeout=50) for n in (1, 2)]
        save = pool.submit(httpx.get, f"{url}/slow-save", timeout=50)
        for _ in range(100):
            if list(job.glob("*.run")) and (tmp_path / "saving").exists():
                break
            time.sleep(0.1)
        assert len(list(job.glob("*.run"))) == 1
        os.killpg(server.pid, signal.SIGTERM)
        server.wait(timeout=20)
        assert save.result().json() == "saved"
        assert [d.result().status_code for d in downloads] == [500, 500]
        assert len(list(job.glob("*.run"))) == 1  # the second one never started
    finally:
        if server.poll() is None:
            server.kill()
        pool.shutdown(wait=False)


def test_a_clip_shows_before_its_video_exists(project):
    data = {"shorts": [{"start": 0, "end": 5}, {"start": 9, "end": 12}]}
    meta = str(project / "t_metadata.json")
    clips = app._project_result("job1", str(project), meta, json.loads(json.dumps(data)), ready_only=True)["clips"]
    assert clips[0]["unmade"] and clips[0]["cover_url"].endswith("t_clip_1.cover.jpg") and clips[0]["framing_url"]
    assert clips[1] == {"pending": True}
    (project / "t_clip_1.mp4").write_bytes(b"video")
    clips = app._project_result("job1", str(project), meta, json.loads(json.dumps(data)), ready_only=True)["clips"]
    assert "unmade" not in clips[0]


def test_an_exported_edit_is_not_unmade(project):
    data = {"shorts": [{"start": 0, "end": 5, "video_url": "/videos/job1/edited.mp4"}]}
    clip = app._project_result("job1", str(project), str(project / "t_metadata.json"), data)["clips"][0]
    assert "unmade" not in clip and clip["video_url"] == "/videos/job1/edited.mp4"


def test_retry_and_more_clips_count_it_as_finished(project, monkeypatch):
    assert app._clip_finished(str(project), "t_clip_1", {})
    (project / "t_metadata.json").write_text(json.dumps({"shorts": [{"start": 0, "end": 5}, {"start": 9, "end": 12}], "transcript": {}}))
    (project / "t_clip_1.framing.json").write_text(json.dumps({"segments": [1]}))
    (project / "t_clip_2.finish.json").write_text("{}")  # stopped before its framing was saved
    (project / "original.mp4").write_text("x")
    monkeypatch.setattr(app, "media_duration", lambda p: 5 if os.path.exists(p) else 0)
    monkeypatch.setattr(app, "_resume_source", lambda *_: str(project / "original.mp4"))
    assert app._clips_to_make(str(project))[1] == [2]
