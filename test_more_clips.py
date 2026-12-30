"""Self-checks for "Generate more clips" (app._more_clips_worker).

Run: .venv/bin/python -m pytest test_more_clips.py

Guarded here: a run that is getting somewhere is never stopped, a hung one is,
the clips it finished are kept either way, and the clips the project already
had are never touched.
"""
import asyncio
import errno
import json
import subprocess
import sys
from unittest.mock import patch

import pytest

import app

# Stands in for main.py. finish(n) writes clip n the way main.py does.
FAKE = """
import json, os, sys, time
out = sys.argv[1]
def put(name, text):
    with open(os.path.join(out, name), "w") as f: f.write(text)
def plan(n, **extra):
    put("n_metadata.json", json.dumps({"shorts": [{"start": i, "end": i + 1, "title": f"new{i+1}", **extra} for i in range(n)]}))
def finish(n, framing="{}"):
    put(f"n_clip_{n}.mp4", f"video{n}"); put(f"n_clip_{n}_source.mp4", f"source{n}")
    put(f"n_clip_{n}.framing.json", framing)
"""


@pytest.fixture
def project(tmp_path, monkeypatch):
    folder = tmp_path / "job"
    folder.mkdir()
    shorts = [{"start": 100, "end": 110, "title": "old1"}, {"start": 120, "end": 130, "deleted": True}]
    (folder / "v_metadata.json").write_text(json.dumps({"shorts": shorts, "transcript": {"segments": []}}))
    (folder / "v_clip_1.mp4").write_text("old video")
    monkeypatch.setattr(app, "OUTPUT_DIR", str(tmp_path))
    monkeypatch.setitem(app.jobs, "job", {"status": "processing", "logs": []})
    return folder


def run(script):
    real = subprocess.Popen

    def popen(cmd, *args, **kw):
        # Only main.py is faked: stopping a run on Windows starts taskkill, for real.
        if "-o" in cmd:
            cmd = [sys.executable, "-u", "-c", FAKE + script, cmd[cmd.index("-o") + 1]]
        return real(cmd, *args, **kw)

    with patch.object(app.subprocess, "Popen", popen):
        app._more_clips_worker("job", app.llm.LLMSettings())
    return app.jobs["job"]["logs"][-1]


def titles(folder):
    """Each clip in the metadata with the video its position points at."""
    out = []
    for i, short in enumerate(json.loads((folder / "v_metadata.json").read_text())["shorts"]):
        video = folder / f"v_clip_{i + 1}.mp4"
        out.append((short.get("title"), video.read_text() if video.exists() else None))
    return out


OLD = [("old1", "old video"), (None, None)]


def test_a_full_run_adds_every_clip(project):
    assert run("plan(2); finish(1); finish(2)") == "Added 2 new clip(s)."
    assert titles(project) == OLD + [("new1", "video1"), ("new2", "video2")]
    clips = app.jobs["job"]["result"]["clips"]
    assert clips[1] == {"deleted": True}
    assert clips[3]["video_url"].endswith("v_clip_4.mp4")
    assert app.jobs["job"]["status"] == "completed"


def test_one_failed_clip_keeps_the_others_on_their_own_files(project):
    message = run("plan(3); finish(1); put('n_clip_2.mp4', 'half'); finish(3); sys.exit(2)")
    assert message == "Added 2 new clip(s). 1 more could not be finished."
    assert titles(project) == OLD + [("new1", "video1"), ("new3", "video3")]
    assert (project / "v_clip_4_source.mp4").read_text() == "source3"
    assert not list(project.glob("more_*"))


def test_a_clip_without_a_whole_framing_or_its_translation_is_not_finished(project):
    run("plan(2, translation={'cues': [1]}); finish(1, '{\"subtitles\": {}}'); finish(2)")
    assert titles(project) == OLD + [("new1", "video1")]
    run("plan(2); finish(1, '{\"half'); finish(2)")
    assert titles(project) == OLD + [("new1", "video1"), ("new2", "video2")]


def test_a_clip_stopped_before_its_captions_were_added_is_not_finished(project):
    run("""
plan(2, translation={'cues': [1]}); finish(1, '{"subtitles": {}}'); finish(2)
os.rename(os.path.join(out, 'n_clip_2.framing.json'), os.path.join(out, 'n_clip_2_temp_framing.json')); sys.exit(2)
""")
    assert titles(project) == OLD + [("new1", "video1")]


def test_a_hang_ends_and_keeps_the_finished_clips(project, monkeypatch):
    monkeypatch.setattr(app, "MORE_CLIPS_STALL_SECONDS", 3)
    # A hung ffmpeg: main.py keeps saying so, its file does not grow.
    message = run("""
plan(2); finish(1)
while True: print("   Cutting still running (10s), output 0.0 MB"); time.sleep(0.5)
""")
    assert message.startswith("Added 1 new clip(s). 1 more could not be finished because the work stood still")
    assert titles(project) == OLD + [("new1", "video1")]


@pytest.mark.parametrize("sign_of_life", ["print(f'line {i}')", "put('n_clip_1_temp_video.mp4', 'x' * i)"])
def test_a_slow_run_that_moves_is_left_alone(project, monkeypatch, sign_of_life):
    monkeypatch.setattr(app, "MORE_CLIPS_STALL_SECONDS", 3)
    assert run(f"plan(1)\nfor i in range(12): {sign_of_life}; time.sleep(0.5)\nfinish(1)") == "Added 1 new clip(s)."


def test_nothing_finished_says_why_and_changes_nothing(project):
    before = (project / "v_metadata.json").read_text()
    message = run("print('OPENSHORTS_FAILURE:analyze:provider_timeout:custom:m'); sys.exit(2)")
    assert message == "No new clips were added. Your AI model took too long to answer. Your existing clips are unchanged."
    message = run("plan(1); print('OPENSHORTS_FAILURE:extract:disk_full'); sys.exit(2)")
    assert message == "No new clips were added because the disk is full. Your existing clips are unchanged."
    assert (project / "v_metadata.json").read_text() == before


def test_a_failed_save_leaves_the_project_as_it_was(project):
    before = sorted(p.name for p in project.iterdir())
    real = app._write_json

    def full_disk(path, data, **kw):
        if path.endswith("_metadata.json"):
            raise OSError(errno.ENOSPC, "No space left on device")
        real(path, data, **kw)

    with patch.object(app, "_write_json", full_disk):
        assert "because the disk is full" in run("plan(1); finish(1)")
    assert titles(project) == OLD
    assert sorted(p.name for p in project.iterdir()) == sorted([*before, "result.json"])


def test_deleting_the_project_during_a_run_leaves_nothing_behind(project):
    async def scenario():
        worker = asyncio.create_task(asyncio.to_thread(run, "plan(2); finish(1); time.sleep(300)"))
        while not list(project.glob("more_*/n_clip_1.framing.json")):
            await asyncio.sleep(0.05)
        answer = await app.delete_job("job")
        with pytest.raises(KeyError):  # run() reads the log of a job that is gone
            await worker
        return answer

    assert asyncio.run(scenario())["removed"] is True
    assert not project.exists()


def test_a_folder_left_by_a_killed_app_is_cleared(project):
    (project / "more_0123abcd").mkdir()
    run("plan(1); finish(1)")
    assert not list(project.glob("more_*"))


def test_another_trailer_is_made_like_the_first_and_told_what_exists(project):
    meta = {"shorts": [{"start": 0, "end": 60, "trailer_captions": [], "trailer_opening": "I lost it all.",
                        "trailer_debug": {"notes": {"topic": "money"}}}],
            "trailer": {"pace": "punchy", "title": "T", "notes": "", "smart_placement": False},
            "transcript": {"segments": []}}
    (project / "v_metadata.json").write_text(json.dumps(meta))
    args = app._another_trailer_args(meta)
    assert args == ["--mode", "trailer", "--trailers-made", json.dumps(['money (opens with "I lost it all.")']),
                    "--trailer-pace", "punchy", "--trailer-title", "T"]
    assert run("plan(1, trailer_captions=[]); finish(1)") == "Added 1 new trailer(s)."
