"""Only the trimmed part of a long video is transcribed; the rest on request."""
import json
import os
import subprocess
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
    result = main.transcribe_part(str(video), "small", 7.5, 15)
    word, untimed = result["segments"][0]["words"]
    assert word["start"] == pytest.approx(10, abs=0.01)
    assert word["end"] == pytest.approx(11, abs=0.01)
    assert result["segments"][0]["start"] == word["start"]
    assert untimed["start"] is None
    assert result["partial"] == {"start": 7.5, "end": 15, "whisper_model": "small", "backend": None}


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


def test_complete_keeps_edits_made_meanwhile(project, monkeypatch):
    def run(cmd, env=None, **kw):
        assert cmd[cmd.index("--whisper-model") + 1] == "small"
        assert env["WHISPER_BACKEND"] == "cohere"
        meta = json.loads(project.read_text())
        meta["shorts"][0]["edited"] = True
        project.write_text(json.dumps(meta))
        with open(cmd[cmd.index("--transcribe-out") + 1], "w") as f:
            json.dump({"segments": [1, 2]}, f)
        return SimpleNamespace(returncode=0, stdout=b"")

    monkeypatch.setattr(app.subprocess, "run", run)
    app._complete_transcript("job")
    meta = json.loads(project.read_text())
    assert meta["transcript"] == {"segments": [1, 2]}
    assert meta["shorts"] == [{"start": 5, "edited": True}]
    app._complete_transcript("job")  # already whole: nothing to run or change
    assert sorted(os.listdir(project.parent)) == ["original.mp4", "v_metadata.json"]


def test_failed_completion_changes_nothing(project, monkeypatch):
    before = project.read_text()
    monkeypatch.setattr(app.subprocess, "run", lambda *a, **k: SimpleNamespace(returncode=1, stdout=b"no disk"))
    with pytest.raises(RuntimeError, match="no disk"):
        app._complete_transcript("job")
    assert project.read_text() == before
