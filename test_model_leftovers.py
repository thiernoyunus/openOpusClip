"""Partial model files of cut-off downloads are removed, everything else stays.

Run: python -m pytest test_model_leftovers.py
"""
import os
import subprocess
import sys
from unittest.mock import patch

import transcription

ETAG = "a" * 64
OTHER = "b" * 64
REPO = "models--CohereLabs--cohere-transcribe-2.0"


def _cache(tmp_path, *names, repo=REPO):
    blobs = tmp_path / "hub [1]" / repo / "blobs"  # brackets: a glob character in the path
    blobs.mkdir(parents=True, exist_ok=True)
    for name in names:
        (blobs / name).write_bytes(b"x" * 1000)
    return str(tmp_path / "hub [1]"), blobs


def _names(blobs):
    return sorted(p.name for p in blobs.iterdir())


def test_cut_off_downloads_of_every_model_are_removed(tmp_path, capsys):
    cache, blobs = _cache(tmp_path, ETAG, f"{ETAG}.0123abcd.incomplete", f"{OTHER}.89abcdef.incomplete")
    _, whisper = _cache(tmp_path, f"{OTHER}.00000000.incomplete",
                        repo="models--mlx-community--whisper-large-v3-turbo")
    transcription._remove_abandoned_downloads(cache)
    assert _names(blobs) == [ETAG]
    assert _names(whisper) == []
    assert capsys.readouterr().out.count("unfinished model download") == 3


def test_a_running_download_in_another_process_is_left_alone(tmp_path):
    cache, blobs = _cache(tmp_path, f"{ETAG}.0123abcd.incomplete", f"{OTHER}.0123abcd.incomplete")
    lock = os.path.join(cache, ".locks", REPO, f"{ETAG}.lock")
    os.makedirs(os.path.dirname(lock))
    holder = subprocess.Popen(
        [sys.executable, "-c",
         "import sys\nfrom huggingface_hub.utils import WeakFileLock\n"
         "with WeakFileLock(sys.argv[1]):\n    print('held', flush=True)\n    sys.stdin.read()", lock],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    try:
        assert holder.stdout.readline().strip() == b"held"
        transcription._remove_abandoned_downloads(cache)
        assert _names(blobs) == [f"{ETAG}.0123abcd.incomplete"]
    finally:
        holder.kill()
        holder.communicate()
    # The app was closed: the lock is free, so the leftover goes.
    transcription._remove_abandoned_downloads(cache)
    assert _names(blobs) == []


def test_a_partial_file_that_can_be_resumed_is_kept_until_its_model_is_complete(tmp_path):
    cache, blobs = _cache(tmp_path, f"{ETAG}.incomplete", OTHER, f"{OTHER}.incomplete", "notes.txt")
    transcription._remove_abandoned_downloads(cache)
    assert _names(blobs) == sorted([f"{ETAG}.incomplete", OTHER, "notes.txt"])


def test_a_file_that_cannot_be_deleted_or_a_missing_cache_stops_nothing(tmp_path):
    # Windows refuses to delete a file that is open; a read-only drive refuses too.
    cache, blobs = _cache(tmp_path, f"{ETAG}.0123abcd.incomplete")
    with patch.object(transcription.os, "remove", side_effect=PermissionError("in use")):
        transcription._remove_abandoned_downloads(cache)
    assert len(_names(blobs)) == 1
    with patch.object(transcription.os, "makedirs", side_effect=OSError(28, "No space left on device")):
        transcription._remove_abandoned_downloads(cache)
    transcription._remove_abandoned_downloads(str(tmp_path / "nowhere"))
    assert not (tmp_path / "nowhere").exists()


def test_leftovers_are_gone_before_free_space_is_checked(tmp_path, monkeypatch):
    """On a full disk the room they took is what the next try needs."""
    import huggingface_hub

    cache, blobs = _cache(tmp_path, f"{ETAG}.0123abcd.incomplete")
    monkeypatch.setattr(huggingface_hub.constants, "HF_HUB_CACHE", cache)
    free = lambda _path: 10 ** 12 if not _names(blobs) else 0
    downloaded = []

    def snapshot_download(repo, allow_patterns=None, local_files_only=False):
        if local_files_only:
            raise FileNotFoundError(repo)
        downloaded.append(repo)

    monkeypatch.setattr(huggingface_hub, "snapshot_download", snapshot_download)
    monkeypatch.setattr(transcription, "_large_files", lambda repo, patterns: [])
    monkeypatch.setattr(transcription, "_remote_files", lambda repo, patterns: {"model.safetensors": 4 * 10 ** 9})
    monkeypatch.setattr(transcription, "_free_space", free)
    transcription.ensure_model_downloaded("cohere")
    assert downloaded == [transcription.COHERE_MODELS["cohere"]] or transcription._is_intel_mac()
