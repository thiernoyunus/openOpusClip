"""Checks for handing a local video over by path (desktop app) in app.py."""

import errno
import io
import os
import shutil
import subprocess

import pytest
from fastapi.testclient import TestClient

import app as server

SECRET = "launch-secret"
KEY = {"X-Gemini-Key": "k"}


@pytest.fixture
def client(tmp_path, monkeypatch):
    for name in ("UPLOAD_DIR", "OUTPUT_DIR"):
        folder = tmp_path / name
        folder.mkdir()
        monkeypatch.setattr(server, name, str(folder))
    monkeypatch.setattr(server, "LOCAL_FILE_SECRET", SECRET)
    monkeypatch.setattr(server, "local_files", {})
    monkeypatch.setattr(server, "jobs", {})
    monkeypatch.setattr(server, "job_queue", server.asyncio.Queue())
    # No "with": the queue worker must not start real jobs.
    return TestClient(server.app)


@pytest.fixture
def video(tmp_path):
    path = tmp_path / "épisode 日本 '1' & 100%.mp4"
    path.write_bytes(b"video bytes")
    return path


def hand_over(client, path, secret=SECRET):
    headers = {"X-Local-File-Secret": secret} if secret is not None else {}
    return client.post("/api/local-file", json={"path": str(path)}, headers=headers)


def process(client, token, **headers):
    return client.post("/api/process", data={"local_file": token, "acknowledged": "true"}, headers=headers or KEY)


def test_job_runs_on_our_copy_and_the_original_is_untouched(client, video):
    os.utime(video, (1000, 1000))  # an old recording
    before = os.stat(video)
    token = hand_over(client, video).json()["token"]
    job = process(client, token).json()["job_id"]
    cmd, spec = server.jobs[job]["cmd"], server.jobs[job]["retry_spec"]
    # Retry builds its command from these parts: nothing missing, nothing twice.
    assert cmd[3:] == [*spec["input_args"], *spec["option_args"], "-o", cmd[-2], "--claim-folder"]
    copy = cmd[4]
    assert os.path.basename(copy) == f"{job}_{video.name}"  # same naming as an upload
    assert open(copy, "rb").read() == b"video bytes"
    assert not os.path.samefile(copy, video)
    # The hourly sweep goes by age: an old video must not be swept mid-job.
    assert os.path.getmtime(copy) > server.time.time() - 60

    with open(copy, "wb") as f:
        f.write(b"changed")
    os.remove(copy)
    assert video.read_bytes() == b"video bytes"
    after = os.stat(video)
    assert (after.st_ino, after.st_nlink, after.st_mtime, after.st_mode) == (
        before.st_ino, before.st_nlink, before.st_mtime, before.st_mode)


def test_the_command_matches_a_normal_upload(client, video):
    token = hand_over(client, video).json()["token"]
    a = process(client, token).json()["job_id"]
    b = client.post("/api/process", data={"acknowledged": "true"}, headers=KEY,
                    files={"file": (video.name, video.read_bytes())}).json()["job_id"]
    a_cmd, b_cmd = ([part.replace(j, "ID") for part in server.jobs[j]["cmd"]] for j in (a, b))
    assert a_cmd == b_cmd


@pytest.mark.parametrize("secret", [None, "", "wrong", "é"])
def test_a_page_without_the_secret_reads_nothing(client, video, secret):
    if secret == "é":
        r = client.post("/api/local-file", json={"path": str(video)}, headers={b"X-Local-File-Secret": "é".encode()})
    else:
        r = hand_over(client, video, secret)
    assert r.status_code == 403
    assert os.listdir(server.UPLOAD_DIR) == []


def test_off_when_the_desktop_app_did_not_start_us(client, video, monkeypatch):
    monkeypatch.setattr(server, "LOCAL_FILE_SECRET", "")
    assert hand_over(client, video, "").status_code == 404


def test_process_takes_only_tokens_and_only_once(client, video):
    for guess in (str(video), "../" + video.name, "nope"):
        assert process(client, guess).status_code == 410
    token = hand_over(client, video).json()["token"]
    assert process(client, token).status_code == 200
    assert process(client, token).status_code == 410


def test_lost_copy_asks_for_an_upload(client, video):
    token = hand_over(client, video).json()["token"]
    os.remove(server.local_files[token])
    assert process(client, token).status_code == 410


def test_bad_paths_are_refused(client, tmp_path):
    for path in (tmp_path / "missing.mp4", tmp_path, "relative.mp4", "", "bad\0name.mp4",
                 r"C:\Users\Zoë\Videos\a.mp4" if os.name != "nt" else "/x.mp4"):
        assert hand_over(client, path).status_code == 400, path
    assert os.listdir(server.UPLOAD_DIR) == []


def test_windows_path_keeps_only_the_file_name(client, monkeypatch):
    import ntpath
    copied = []
    monkeypatch.setattr(server.os.path, "basename", ntpath.basename)
    monkeypatch.setattr(server.os.path, "isabs", ntpath.isabs)
    monkeypatch.setattr(server.os.path, "isfile", lambda p: True)
    monkeypatch.setattr(server.os.path, "getsize", lambda p: 1)
    monkeypatch.setattr(server, "_copy_local_file", lambda src, dest: copied.append((src, dest)))
    for src in (r"C:\Users\Zoë\Videos\my clip.mp4", r"\\nas\share\my clip.mp4"):
        token = hand_over(client, src).json()["token"]
        assert copied[-1] == (src, os.path.join(server.UPLOAD_DIR, f"{token}_my clip.mp4"))


def test_a_failed_copy_leaves_nothing_behind(client, video, monkeypatch):
    def full_disk(_src, dest):
        with open(dest, "wb") as f:
            f.write(b"part")
        raise OSError(errno.ENOSPC, "disk full")
    monkeypatch.setattr(server, "_copy_local_file", full_disk)
    reply = hand_over(client, video)
    assert reply.status_code == 507
    assert "Free up disk space" in reply.json()["detail"]
    assert os.listdir(server.UPLOAD_DIR) == []


def test_mac_uses_an_instant_clone(monkeypatch, video, tmp_path):
    dest = str(tmp_path / "copy.mp4")
    ran = []

    def fake_cp(cmd, **kwargs):
        ran.append(cmd)
        shutil.copy2(cmd[2], cmd[3])  # like a clone, keeps the old date
        return subprocess.CompletedProcess(cmd, 0)
    os.utime(video, (1000, 1000))
    monkeypatch.setattr(server.sys, "platform", "darwin")
    monkeypatch.setattr(server.subprocess, "run", fake_cp)
    monkeypatch.setattr(server.os, "chflags", lambda *a, **k: None, raising=False)
    server._copy_local_file(str(video), dest)
    assert ran == [["/bin/cp", "-c", str(video), dest]]
    assert os.path.getmtime(dest) > server.time.time() - 60


def test_mac_copies_normally_when_the_disk_cannot_clone(monkeypatch, video, tmp_path):
    dest = str(tmp_path / "copy.mp4")
    monkeypatch.setattr(server.sys, "platform", "darwin")
    monkeypatch.setattr(server.subprocess, "run", lambda cmd, **k: subprocess.CompletedProcess(cmd, 1))
    monkeypatch.setattr(server.os, "chflags", lambda *a, **k: None, raising=False)
    server._copy_local_file(str(video), dest)
    assert open(dest, "rb").read() == video.read_bytes()


def test_hopeless_uploads_are_refused_before_the_body_is_read(client, monkeypatch):
    parsed = []
    monkeypatch.setattr(server.Request, "form", lambda self, **k: parsed.append(1))
    upload = {"files": {"file": ("a.mp4", io.BytesIO(b"x" * (3 * 1024 * 1024)))}, "data": {"acknowledged": "true"}}
    assert client.post("/api/process", **upload).status_code == 400  # no key
    monkeypatch.setattr(server, "MAX_FILE_SIZE_MB", 1)
    assert client.post("/api/process", headers=KEY, **upload).status_code == 413
    assert parsed == []


def test_the_upload_limit_does_not_count_for_a_file_on_this_computer(client, video, monkeypatch):
    monkeypatch.setattr(server, "MAX_FILE_SIZE_MB", 0)
    token = hand_over(client, video).json()["token"]
    assert process(client, token).status_code == 200


def test_a_copy_that_does_not_fit_is_refused_before_it_starts(client, video, monkeypatch):
    monkeypatch.setattr(server.shutil, "disk_usage", lambda _path: shutil._ntuple_diskusage(10, 10, 3))
    monkeypatch.setattr(server.shutil, "copyfile", lambda *_: pytest.fail("copied"))
    reply = hand_over(client, video)
    assert reply.status_code == 507
    assert "Free up disk space" in reply.json()["detail"]
    assert os.listdir(server.UPLOAD_DIR) == []


def test_prototype_endpoints_are_gone():
    paths = [getattr(r, "path", "") for r in server.app.routes]
    assert not [p for p in paths if "proto" in p or p.startswith("/api/uploads")]
    assert paths.count("/api/process") == 1
