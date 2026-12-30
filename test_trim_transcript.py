"""Only the trimmed part of a long video is transcribed; the rest on request."""
import asyncio
import json
import os
import subprocess
import threading
import time
from types import SimpleNamespace

import pytest

import app
import main


def _args(start=None, end=None, **over):
    return SimpleNamespace(**{"skip_analysis": True, "mode": "normal", "trim_start": start, "trim_end": end, **over})


@pytest.mark.parametrize("args, duration, expected", [
    (_args(1000, 1060), 3600, (940, 1120)),
    (_args(0, 30), 3600, (0, 90)),            # padding stops at the start
    (_args(3590, 9999), 3600, (3530, 3600)),  # and at the end
    (_args(), 3600, None),                    # no trim
    (_args(5000, 5060), 3600, None),          # nonsense trim: the whole video is the clip
    (_args(100, 160), 200, None),             # too short a video to be worth it
    (_args(0, 3000), 3600, None),             # most of the video is wanted
    (_args(1000, 1060, skip_analysis=False), 3600, None),  # AI looks for moments everywhere
    (_args(1000, 1060, mode="trailer"), 3600, None),
    (_args(1000, 1060), 0, None),             # length unknown
])
def test_range(monkeypatch, args, duration, expected):
    monkeypatch.setattr(main, "resolve_backend", lambda: "faster-whisper")
    assert main.partial_speech_range(args, duration) == expected


def test_soniox_transcribes_everything(monkeypatch):
    monkeypatch.setattr(main, "resolve_backend", lambda: "soniox")
    assert main.partial_speech_range(_args(1000, 1060), 3600) is None


def test_part_has_the_right_sound_and_times(monkeypatch, tmp_path):
    video = tmp_path / "v.mkv"
    # Silence, except a tone from 10.0 s to 11.0 s.
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "sine=f=440:r=48000:d=30",
                    "-af", "volume=0:enable='not(between(t,10,11))'", "-c:a", "pcm_s16le", str(video)], check=True)

    def fake(path, model):
        import wave
        import numpy as np
        with wave.open(path) as w:
            assert w.getframerate() == 16000
            loud = np.flatnonzero(np.abs(np.frombuffer(w.readframes(w.getnframes()), np.int16)) > 500) / 16000
        word = {"word": "tone", "start": float(loud[0]), "end": float(loud[-1])}
        return {"segments": [{"text": "tone", "start": word["start"], "end": word["end"],
                              "words": [word, {"word": "?", "start": None, "end": None}]}]}

    monkeypatch.setattr(main, "transcribe_video", fake)
    result = main.transcribe_part(str(video), "small", 7.5, 15, 30)
    word, untimed = result["segments"][0]["words"]
    assert word["start"] == pytest.approx(10, abs=0.01)
    assert word["end"] == pytest.approx(11, abs=0.01)
    assert result["segments"][0]["start"] == word["start"]
    assert untimed["start"] is None
    assert result["partial"] == {"start": 8.5, "end": 14, "whisper_model": "small", "backend": None}



def _spoken(monkeypatch, *segments):
    monkeypatch.setattr(main.subprocess, "run", lambda *a, **k: None)
    monkeypatch.setattr(main, "transcribe_video", lambda path, model: {"segments": [
        {"text": " ".join(w for w, _, _ in seg), "start": seg[0][1], "end": seg[-1][2],
         "words": [{"word": " " + w, "start": s, "end": e} for w, s, e in seg]} for seg in segments]})


SPEECH = [("half", 0, 0.4), ("one", 2, 3)], [("two", 4, 5), ("cut", 99, 100)], [("gone", 99.2, 99.9)]


def test_words_at_the_cuts_are_dropped(monkeypatch):
    _spoken(monkeypatch, *SPEECH)
    result = main.transcribe_part("v", "small", 500, 600, 3600)
    assert [(s["text"], s["start"], s["end"]) for s in result["segments"]] == [("one", 502, 503), ("two", 504, 505)]
    assert (result["partial"]["start"], result["partial"]["end"]) == (501, 599)


def test_words_at_the_ends_of_the_video_are_kept(monkeypatch):
    _spoken(monkeypatch, *SPEECH)
    result = main.transcribe_part("v", "small", 0, 100, 100)
    assert sum(len(s["words"]) for s in result["segments"]) == 5
    assert (result["partial"]["start"], result["partial"]["end"]) == (0, 100)


def test_the_rest_never_changes_words_already_written_down(monkeypatch):
    def seg(*words):
        return {"text": " ".join(w for w, _, _ in words), "start": words[0][1], "end": words[-1][2],
                "words": [{"word": w, "start": s, "end": e} for w, s, e in words]}

    part = {"segments": [seg(("clip", 11.02, 11.3), ("words", 12, 13)), seg(("last", 18.5, 19.1))],
            "partial": {"start": 11, "end": 19.2, "whisper_model": "small", "backend": None}}
    # The second run hears the clip differently and times the words at the
    # seams ("clip", "last") a little earlier or later.
    full = {"language": "en", "segments": [
        seg(("start", 1, 2), ("edge", 10.8, 11.01), ("clip", 10.98, 11.28), ("birds", 12, 13)),
        seg(("last", 18.6, 19.25), ("cut", 19.15, 19.6), ("end", 28, 29)), {"text": "", "start": 5, "end": 5, "words": [
            {"word": "?", "start": None, "end": None}]}]}

    def fake(path, model):
        assert model == "small"
        return full

    monkeypatch.setattr(main, "transcribe_video", fake)
    result = main.complete_transcript("v", part)
    assert result["segments"][1:3] == part["segments"]
    assert result["text"] == "start edge clip words last cut end"
    assert (result["segments"][0]["end"], result["segments"][3]["start"]) == (11.01, 19.15)
    assert "partial" not in result and result["language"] == "en"


def test_text_without_word_times_is_placed_once_by_its_own_times(monkeypatch):
    def seg(start, words=True):
        text = f"s{start}"
        timed = [{"word": text, "start": start, "end": start + 0.5}]
        return {"text": text, "start": start, "end": start + 0.5, "words": timed if words else []}

    full = {"segments": [seg(1), seg(50, False), seg(95, False), seg(101), seg(150, False), seg(201)]}
    monkeypatch.setattr(main, "transcribe_video", lambda path, model: full)
    part = {"segments": [seg(91), seg(101)], "partial": {"start": 90, "end": 110, "whisper_model": "base"}}
    result = main.complete_transcript("v", part)
    assert [s["start"] for s in result["segments"]] == [1, 50, 91, 101, 150, 201]


def test_the_rest_of_a_silent_part_is_the_normal_transcript(monkeypatch):
    full = {"segments": [{"text": "a"}], "text": "a"}
    monkeypatch.setattr(main, "transcribe_video", lambda path, model: full)
    part = {"segments": [], "partial": {"start": 1, "end": 2, "whisper_model": "base"}}
    assert main.complete_transcript("v", part) is full


@pytest.fixture
def project(tmp_path, monkeypatch):
    monkeypatch.setattr(app, "OUTPUT_DIR", str(tmp_path))
    folder = tmp_path / "job"
    folder.mkdir()
    (folder / "original.mp4").write_bytes(b"x")
    meta = folder / "v_metadata.json"
    meta.write_text(json.dumps({"shorts": [{"start": 5}], "transcript": {
        "segments": [], "partial": {"start": 0, "end": 9, "whisper_model": "small", "backend": "cohere"}}}))
    return meta


def _finished(code, log=b""):
    return SimpleNamespace(returncode=code, communicate=lambda: (log, None))


def test_complete_keeps_edits_made_meanwhile(project, monkeypatch):
    def run(cmd, env=None, **kw):
        assert env["WHISPER_BACKEND"] == "cohere"
        meta = json.loads(project.read_text())
        meta["shorts"][0]["edited"] = True
        project.write_text(json.dumps(meta))
        with open(cmd[cmd.index("--complete-transcript") + 1]) as f:
            assert json.load(f) == meta["transcript"]
        with open(cmd[cmd.index("--complete-transcript") + 1], "w") as f:
            json.dump({"segments": [1, 2]}, f)
        return _finished(0)

    monkeypatch.setattr(app.subprocess, "Popen", run)
    app._complete_transcript("job")
    meta = json.loads(project.read_text())
    assert meta["transcript"] == {"segments": [1, 2]}
    assert meta["shorts"] == [{"start": 5, "edited": True}]
    app._complete_transcript("job")  # already whole: nothing to run or change
    assert sorted(os.listdir(project.parent)) == ["original.mp4", "v_metadata.json"]


def test_failed_completion_changes_nothing(project, monkeypatch):
    before = project.read_text()
    monkeypatch.setattr(app.subprocess, "Popen", lambda *a, **k: _finished(1, b"no disk"))
    with pytest.raises(RuntimeError, match="no disk"):
        app._complete_transcript("job")
    assert project.read_text() == before


def test_deleting_the_project_stops_the_writing_down(project, monkeypatch):
    real = app.subprocess.Popen
    started = []

    def slow(cmd, **kw):
        started.append(real([app.sys.executable, "-c", "import time; time.sleep(60)"], **kw))
        return started[0]

    monkeypatch.setattr(app.subprocess, "Popen", slow)
    failed = []

    def fill():
        try:
            app._complete_transcript("job")
        except RuntimeError as e:
            failed.append(e)

    worker = threading.Thread(target=fill)
    worker.start()
    while "job" not in app._transcript_processes:
        time.sleep(0.01)
    monkeypatch.setattr(app.subprocess, "Popen", real)
    result = asyncio.run(app.delete_job("job"))
    worker.join(20)
    assert result["cancelled"] and result["removed"]
    assert started[0].poll() is not None and failed
    assert not project.parent.exists() and not app._transcript_processes


def test_picker_asks_for_the_rest(project, monkeypatch):
    from fastapi.testclient import TestClient
    import time

    def fill(job_id):
        meta = json.loads(project.read_text())
        del meta["transcript"]["partial"]
        project.write_text(json.dumps(meta))

    monkeypatch.setattr(app, "_complete_transcript", fill)
    with TestClient(app.app) as client:
        url = "/api/source-transcript/job"
        assert client.get(url).json()["partial"]["end"] == 9
        assert client.post(url + "/complete").json() == {"status": "running"}
        for _ in range(100):
            state = client.get(url).json()
            if not state["partial"]:
                break
            time.sleep(0.05)
        assert state["partial"] is None and state["completing"] is None


@pytest.mark.parametrize("start, end, needed", [(2, 8, False), (2, 12, True)])
def test_extend_outside_the_written_part_transcribes_first(project, monkeypatch, start, end, needed):
    (project.parent / "v_clip_1_source.mp4").write_bytes(b"x")
    monkeypatch.setattr(app, "_probe_media", lambda p: {"width": 10, "height": 10, "fps": 30.0, "audio_rate": 48000, "audio_channels": 2})
    monkeypatch.setattr(app, "_probe_frame_count", lambda p, fps: 100)
    monkeypatch.setattr(app.subprocess, "run", lambda *a, **k: SimpleNamespace(returncode=1, stdout=b"", stderr=b""))
    calls = []
    monkeypatch.setattr(app, "_complete_transcript", calls.append)
    app._run_extend_task("t", "job", 0, start, end)
    assert calls == (["job"] if needed else [])


def test_extend_cuts_at_the_exact_word_times(project, monkeypatch):
    (project.parent / "v_clip_1_source.mp4").write_bytes(b"x")
    monkeypatch.setattr(app, "_probe_media", lambda p: {"width": 10, "height": 10, "fps": 30.0, "audio_rate": 48000, "audio_channels": 2})
    monkeypatch.setattr(app, "_probe_frame_count", lambda p, fps: 100)
    monkeypatch.setattr(app.transcription, "refine_ranges", lambda video, transcript, ranges: [(1.9, 8.2)])
    commands = []
    monkeypatch.setattr(app.subprocess, "run", lambda cmd, **k: commands.append(cmd) or SimpleNamespace(returncode=1, stdout=b"", stderr=b""))
    app._run_extend_task("t", "job", 0, 2, 8)
    cut = commands[0]
    assert (cut[cut.index("-ss") + 1], cut[cut.index("-to") + 1]) == ("1.9", "8.2")


@pytest.mark.parametrize("shape, rate", [("0", "30"), ("1", "30000/1001"), ("4/3", "24000/1001"), ("0", "60000/1001"), ("0", "25")])
def test_extend_copies_unless_an_older_version_made_the_clip(project, monkeypatch, shape, rate):
    folder = project.parent
    original, clip = str(folder / "original.mp4"), str(folder / "v_clip_1_source.mp4")
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"testsrc=s=320x180:d=6:r={rate}",
                    "-f", "lavfi", "-i", "sine=d=6", "-vf", f"setsar={shape}", "-pix_fmt", "yuv420p", original], check=True)
    monkeypatch.setenv("OPENSHORTS_HWACCEL", "0")
    monkeypatch.setattr(app.transcription, "refine_ranges", lambda video, transcript, ranges: ranges)
    real, joins = app.subprocess.run, []

    def run(cmd, **kw):
        if "--analysis-out" in cmd:
            return SimpleNamespace(returncode=1, stdout=b"", stderr=b"")
        if "concat" in cmd:
            joins.append("copied" if "copy" in cmd else "encoded")
        return real(cmd, **kw)

    subprocess.run(main._cut_command(original, 1, 2, clip), check=True, capture_output=True)
    monkeypatch.setattr(app.subprocess, "run", run)
    per_second = round(app._probe_media(original)["fps"])

    def extend():
        before = app._probe_frame_count(clip, 0)
        app._run_extend_task("t", "job", 0, 3, 4)
        assert app._probe_frame_count(clip, 0) == before + per_second

    extend()
    old = main._cut_command(original, 1, 2, clip)
    at = old.index("-preset")
    old[at:old.index("-pix_fmt")] = ["-preset", "veryfast", "-crf", "16"]
    del old[old.index("-x264-params"):old.index("-x264-params") + 2]
    real(old, check=True, capture_output=True)
    extend()
    extend()
    assert joins == ["copied", "encoded", "copied"]
