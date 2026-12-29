"""A clip's finished video is made when it is first asked for. It has to be the
same file the pipeline would have made straight away."""
import json
import os
import subprocess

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


def test_asking_for_the_video_makes_it_once(project, monkeypatch):
    runs = []

    def run(cmd, **_):
        runs.append(cmd)
        (project / "t_clip_1.mp4").write_bytes(b"video")
        return subprocess.CompletedProcess(cmd, 0, stderr=b"")

    monkeypatch.setattr(app.subprocess, "run", run)
    files = _files(project)
    assert files.get("/videos/job1/t_clip_1.mp4").content == b"video"
    assert files.get("/videos/job1/t_clip_1.mp4").content == b"video"
    assert len(runs) == 1
    assert files.get("/videos/job1/t_clip_2.mp4").status_code == 404
    assert len(runs) == 1


def test_a_failure_says_why_and_can_be_tried_again(project, monkeypatch):
    monkeypatch.setattr(app.subprocess, "run", lambda cmd, **_: subprocess.CompletedProcess(
        cmd, 1, stderr=b"No space left on device"))
    res = _files(project).get("/videos/job1/t_clip_1.mp4")
    assert res.status_code == 500 and "disk is full" in res.text
    assert not (project / "t_clip_1.mp4").exists()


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
