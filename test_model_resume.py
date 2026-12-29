"""A speech model download that was cut off goes on where it stopped."""
import hashlib
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

pytest.importorskip("huggingface_hub")
import transcription as t  # noqa: E402

DATA = os.urandom(1000) * 40
SHA = hashlib.sha256(DATA).hexdigest()


@pytest.fixture
def site(monkeypatch):
    """A web server with one file, which can misbehave."""
    class Site(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        sent = 0
        asked = 0
        allowed = 10 ** 9  # bytes until the line goes dead
        status = 206
        gone = False
        expires = 10 ** 9  # parts until the address stops working

        def do_HEAD(self):
            Site.asked += 1
            if Site.gone:
                self.send_error(404)
                return
            Site.good_for = Site.expires
            self.send_response(302)
            self.send_header("Location", f"http://localhost:{self.server.server_port}/signed")
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_GET(self):
            assert self.path == "/signed" and not self.headers.get("Authorization")
            Site.good_for -= 1
            if Site.good_for < 0:
                self.send_error(403)
                return
            start, end = (int(n) for n in self.headers["Range"].removeprefix("bytes=").split("-"))
            body = DATA[start:end + 1]
            self.send_response(Site.status)
            self.send_header("Content-Range", f"bytes {start}-{end}/{len(DATA)}")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if Site.allowed < len(body):
                body = body[:max(0, Site.allowed)]
                self.close_connection = True
            Site.allowed -= len(body)
            Site.sent += len(body)
            self.wfile.write(body)

        def log_message(self, *_):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Site)
    server.handle_error = lambda *_: None  # we hang up on purpose
    threading.Thread(target=server.serve_forever, daemon=True).start()
    monkeypatch.setattr(t, "_PART_BYTES", 4000)
    monkeypatch.setattr(t, "_DOWNLOAD_PATIENCE", 0)
    monkeypatch.setenv("NO_PROXY", "127.0.0.1,localhost")
    Site.url = f"http://127.0.0.1:{server.server_port}/model"
    yield Site
    server.shutdown()
    server.server_close()


def get(site, path, sha=SHA):
    t._download_in_parts(site.url, {"Authorization": "secret"}, str(path), len(DATA), sha)


def test_the_second_try_only_fetches_the_rest(site, tmp_path):
    path = tmp_path / SHA
    site.allowed = 30000
    with pytest.raises(t._ConnectionLost):
        get(site, path)
    assert not path.exists()
    saved = len(t._saved_parts(str(path), len(DATA))) * 4000
    assert saved >= 30000 - 4 * 4000
    site.allowed, site.sent = 10 ** 9, 0
    get(site, path)
    assert path.read_bytes() == DATA
    assert site.sent == len(DATA) - saved
    assert os.listdir(tmp_path) == [SHA]


def test_a_short_break_is_waited_out(site, tmp_path, monkeypatch):
    monkeypatch.setattr(t, "_DOWNLOAD_PATIENCE", 60)
    site.allowed = 30000
    threading.Timer(1, lambda: setattr(site, "allowed", 10 ** 9)).start()
    get(site, tmp_path / SHA)
    assert (tmp_path / SHA).read_bytes() == DATA
    assert site.sent == len(DATA)  # nothing twice, not even within a part


def test_hugging_face_is_asked_once_and_again_when_the_address_is_too_old(site, tmp_path, monkeypatch):
    monkeypatch.setattr(t, "_DOWNLOAD_THREADS", 1)
    monkeypatch.setattr(t, "_DOWNLOAD_PATIENCE", 60)
    get(site, tmp_path / SHA)
    assert site.asked == 1
    site.expires = 6
    get(site, tmp_path / "second")
    assert (tmp_path / "second").read_bytes() == DATA
    assert site.asked == 3


def test_a_damaged_file_never_becomes_the_model(site, tmp_path):
    with pytest.raises(ValueError, match="damaged"):
        get(site, tmp_path / SHA, sha="0" * 64)
    assert os.listdir(tmp_path) == []


def test_a_note_that_cannot_be_trusted_starts_over(site, tmp_path):
    path = tmp_path / SHA
    (tmp_path / f"{SHA}.partial").write_bytes(b"short")
    (tmp_path / f"{SHA}.partial.json").write_text(json.dumps({"part_bytes": 4000, "parts": [0, 1]}))
    get(site, path)
    assert path.read_bytes() == DATA


@pytest.mark.parametrize("trouble", ["no parts", "never connects"])
def test_what_it_cannot_do_is_left_to_hugging_face(site, tmp_path, trouble):
    if trouble == "no parts":
        site.status = 200
    else:
        site.allowed = 0
    with pytest.raises(ValueError):
        get(site, tmp_path / SHA)


def test_partial_files_of_another_model_are_removed(tmp_path):
    for repo in ("models--a--b", "models--c--d"):
        blobs = tmp_path / repo / "blobs"
        blobs.mkdir(parents=True)
        for name in (SHA, "1" * 64 + ".partial", "1" * 64 + ".partial.json"):
            (blobs / name).write_bytes(b"x")
    t._remove_abandoned_downloads(str(tmp_path), "a/b")
    assert len(os.listdir(tmp_path / "models--a--b" / "blobs")) == 3
    assert os.listdir(tmp_path / "models--c--d" / "blobs") == [SHA]
    t._remove_abandoned_downloads(str(tmp_path))
    assert os.listdir(tmp_path / "models--a--b" / "blobs") == [SHA]


@pytest.mark.parametrize("trouble", [None, OSError("no address")])
def test_the_file_list_is_not_needed_after_the_big_files(tmp_path, monkeypatch, trouble):
    """Hugging Face can refuse the list. That must not fail a finished download."""
    import huggingface_hub
    calls = []

    def snapshot_download(repo, allow_patterns=None, ignore_patterns=None, local_files_only=False):
        if local_files_only:
            raise FileNotFoundError
        calls.append(("list", ignore_patterns))
        (tmp_path / "config.json").write_bytes(b"{}")
        if not ignore_patterns:
            (tmp_path / "model.bin").write_bytes(b"12345")
        return str(tmp_path)

    def big_files(repo, large):
        calls.append(("big", [f[4] for f in large]))
        if trouble:
            raise trouble
        (tmp_path / "model.bin").write_bytes(b"12345")

    monkeypatch.setattr(huggingface_hub, "snapshot_download", snapshot_download)
    monkeypatch.setattr(t, "_verified_folder", lambda *a: None)
    monkeypatch.setattr(t, "_remove_abandoned_downloads", lambda *a: None)
    monkeypatch.setattr(t, "_remote_files", lambda *a: {"config.json": 2, "model.bin": 5})
    monkeypatch.setattr(t, "_large_files", lambda *a: [("url", str(tmp_path / "blob"), 5, "sha", "model.bin")])
    monkeypatch.setattr(t, "_download_large_files", big_files)
    t.ensure_model_downloaded("faster-whisper", "base")
    expected = [("list", ["model.bin"]), ("big", ["model.bin"])]
    assert calls == expected + ([("list", None)] if trouble else [])


@pytest.mark.parametrize("links", ["links", "links switched off", "links refused"])
def test_a_model_is_on_the_disk_once(site, tmp_path, monkeypatch, links):
    """Most Windows computers do not allow links between files."""
    from types import SimpleNamespace
    from huggingface_hub import constants
    monkeypatch.setattr(constants, "HF_HUB_CACHE", str(tmp_path))
    monkeypatch.setattr(constants, "HF_HUB_DISABLE_SYMLINKS", links == "links switched off")
    if links == "links refused":
        def refuse(*_a, **_k):
            raise OSError(1314, "A required privilege is not held by the client")
        monkeypatch.setattr(os, "symlink", refuse)
    monkeypatch.setattr(t, "_model_info", lambda _repo: SimpleNamespace(sha="abc"))
    model = tmp_path / "models--some--model"
    large = [(site.url, str(model / "blobs" / SHA), len(DATA), SHA, "sub/model.bin")]
    t._download_large_files("some/model", large)
    t._download_large_files("some/model", large)
    assert (model / "snapshots" / "abc" / "sub" / "model.bin").read_bytes() == DATA
    real = [f for f in tmp_path.rglob("*") if f.is_file() and not f.is_symlink()]
    assert sum(f.stat().st_size for f in real) == len(DATA)
    assert site.sent == len(DATA)


def test_a_file_that_is_gone_is_not_waited_for(site, tmp_path, monkeypatch):
    monkeypatch.setattr(t, "_DOWNLOAD_THREADS", 1)
    monkeypatch.setattr(t, "_DOWNLOAD_PATIENCE", 60)
    site.expires = 2
    normal = t._file_address

    def address(*args):
        found = normal(*args)
        site.gone = True
        return found

    monkeypatch.setattr(t, "_file_address", address)
    with pytest.raises(ValueError, match="404"):
        get(site, tmp_path / SHA)
    assert t._saved_parts(str(tmp_path / SHA), len(DATA))
