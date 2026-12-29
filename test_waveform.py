"""The editor's sound wave: read by the server, never the whole file at once."""
import subprocess

import pytest
from fastapi.testclient import TestClient

import app
from ffmpeg_utils import sound_peaks


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(app, "OUTPUT_DIR", str(tmp_path / "output"))
    (tmp_path / "output" / "job").mkdir(parents=True)
    return TestClient(app.app, base_url="http://127.0.0.1:8000", client=("127.0.0.1", 1))


def _make(path, *args):
    subprocess.run(["ffmpeg", "-v", "error", "-y", *args, str(path)], check=True)


def test_peaks_follow_the_sound(tmp_path):
    # 1 s of tone on the left only, then 1 s of silence.
    _make(tmp_path / "a.wav", "-f", "lavfi", "-i", "aevalsrc='0.5*sin(880*PI*t)*lt(t,1)|0:s=48000:d=2'")
    peaks = sound_peaks(str(tmp_path / "a.wav"), 10)
    assert peaks[:5] == pytest.approx([0.5] * 5, abs=0.01)
    assert peaks[5:] == [0.0] * 5


def test_silence_and_no_sound_are_answers_not_errors(tmp_path):
    _make(tmp_path / "quiet.wav", "-f", "lavfi", "-i", "anullsrc=r=48000", "-t", "1")
    assert sound_peaks(str(tmp_path / "quiet.wav"), 4) == [0.0] * 4
    _make(tmp_path / "mute.mp4", "-f", "lavfi", "-i", "color=s=64x64:d=1")
    assert sound_peaks(str(tmp_path / "mute.mp4"), 4) == []


def test_a_recording_without_a_length_is_left_to_the_browser(client, tmp_path):
    # Written to a pipe, like a live recording: nothing says how long it is.
    webm = subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=d=1", "-c:a", "libopus",
                           "-f", "webm", "-"], check=True, stdout=subprocess.PIPE).stdout
    (tmp_path / "output" / "job" / "live.webm").write_bytes(webm)
    assert client.get("/api/waveform", params={"url": "/videos/job/live.webm"}).status_code == 422


def test_endpoint_serves_project_files_only(client, tmp_path):
    _make(tmp_path / "output" / "job" / "my clip.wav", "-f", "lavfi", "-i", "sine=d=1")
    _make(tmp_path / "secret.wav", "-f", "lavfi", "-i", "sine=d=1")
    (tmp_path / "output" / "job" / "bad.mp4").write_bytes(b"not a video")
    ask = lambda url: client.get("/api/waveform", params={"url": url, "buckets": 8})
    assert len(ask("/videos/job/my%20clip.wav").json()["peaks"]) == 8
    for url in ("/videos/../secret.wav", "/videos/%2e%2e/secret.wav", str(tmp_path / "secret.wav"),
                f"/videos/{tmp_path}/secret.wav", "/videos/job/none.mp4", "/videos/job"):
        assert ask(url).status_code == 404, url
    assert ask("/videos/job/bad.mp4").json()["peaks"] == []
