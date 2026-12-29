"""A speech model that is already on this computer must open without the internet."""
import json
import os
import sys
import types

import pytest

pytest.importorskip("huggingface_hub")
from huggingface_hub import constants  # noqa: E402

import transcription as t  # noqa: E402

FILES = {"config.json": 2, "model.bin": 5, "tokenizer.json": 3, "vocabulary.txt": 4}
REPO = "Systran/faster-whisper-base"


@pytest.fixture
def model(tmp_path, monkeypatch):
    """A downloaded model, and a list of the times Hugging Face was asked."""
    pytest.importorskip("faster_whisper")
    monkeypatch.setattr(constants, "HF_HUB_CACHE", str(tmp_path))
    repo = tmp_path / "models--Systran--faster-whisper-base"
    folder = repo / "snapshots" / "abc123"
    folder.mkdir(parents=True)
    (repo / "refs").mkdir()
    (repo / "refs" / "main").write_text("abc123")
    for name, size in FILES.items():
        (folder / name).write_bytes(b"x" * size)
    asked = []
    monkeypatch.setattr(t, "_large_files", lambda repo, patterns: [])
    monkeypatch.setattr(t, "_remote_files", lambda repo, patterns: asked.append(repo) or dict(FILES))
    return types.SimpleNamespace(folder=folder, asked=asked)


def test_hugging_face_is_asked_once(model):
    assert t._verified_folder("faster-whisper", "base") is None
    t.ensure_model_downloaded("faster-whisper", "base")
    t.ensure_model_downloaded("faster-whisper", "base")
    assert model.asked == [REPO]
    assert t._verified_folder("faster-whisper", "base") == str(model.folder)


@pytest.mark.parametrize("damage", ["missing", "cut short", "bad note"])
def test_damaged_model_is_checked_again(model, monkeypatch, damage):
    t.ensure_model_downloaded("faster-whisper", "base")
    if damage == "missing":
        (model.folder / "model.bin").unlink()
    elif damage == "cut short":
        (model.folder / "model.bin").write_bytes(b"x")
    else:
        with open(t._verified_note(str(model.folder)), "w") as f:
            f.write("{")
    assert t._verified_folder("faster-whisper", "base") is None
    fetched = []

    def fake_download(repo, allow_patterns=None, local_files_only=False):
        if not local_files_only:
            fetched.append(repo)
            (model.folder / "model.bin").write_bytes(b"x" * FILES["model.bin"])
        return str(model.folder)

    monkeypatch.setattr("huggingface_hub.snapshot_download", fake_download)
    t.ensure_model_downloaded("faster-whisper", "base")
    assert len(model.asked) == 2
    assert fetched == ([] if damage == "bad note" else [REPO])
    assert t._verified_folder("faster-whisper", "base") == str(model.folder)


def test_offline_with_every_file_needs_no_download(model, monkeypatch):
    monkeypatch.setattr(t, "_remote_files", lambda *a: None)
    t.ensure_model_downloaded("faster-whisper", "base")
    assert t._verified_folder("faster-whisper", "base") == str(model.folder)


def test_offline_check_does_not_approve_a_damaged_model(model, monkeypatch):
    t.ensure_model_downloaded("faster-whisper", "base")
    (model.folder / "model.bin").write_bytes(b"x")
    monkeypatch.setattr(t, "_remote_files", lambda *a: None)

    def offline_download(repo, allow_patterns=None, local_files_only=False):
        if local_files_only:
            return str(model.folder)
        raise ConnectionError("offline")

    monkeypatch.setattr("huggingface_hub.snapshot_download", offline_download)
    with pytest.raises(t.ModelDownloadError):
        t.ensure_model_downloaded("faster-whisper", "base")
    assert t._verified_folder("faster-whisper", "base") is None


def test_offline_cohere_guess_is_not_remembered(tmp_path, monkeypatch):
    """Cohere's file list is only known online, so a guess must not stick."""
    folder = tmp_path / "models--x" / "snapshots" / "abc"
    folder.mkdir(parents=True)
    monkeypatch.setattr("huggingface_hub.snapshot_download", lambda *a, **k: str(folder))
    monkeypatch.setattr(t, "_remote_files", lambda *a: None)
    monkeypatch.setattr(t, "_snapshot_complete", lambda *a: True)
    t.ensure_model_downloaded("cohere")
    assert not os.path.exists(t._verified_note(str(folder)))


def test_whisper_opens_the_folder_only_when_verified(model, monkeypatch):
    opened = []
    monkeypatch.setitem(sys.modules, "faster_whisper", types.SimpleNamespace(
        WhisperModel=lambda name, **k: opened.append(name) or object()))
    # The fake above hides the model list that _model_source reads.
    monkeypatch.setitem(sys.modules, "faster_whisper.utils", types.SimpleNamespace(_MODELS={"base": REPO}))
    t._MODEL_CACHE.clear()
    t._load_faster_whisper("base", "cpu", "int8")
    t.ensure_model_downloaded("faster-whisper", "base")
    t._MODEL_CACHE.clear()
    t._load_faster_whisper("base", "cpu", "int8")
    t._MODEL_CACHE.clear()
    assert opened == ["base", str(model.folder)]


def test_large_model_without_its_extra_file_is_not_complete(tmp_path):
    repo, patterns, _ = t._model_source("faster-whisper", "large-v3")
    assert "preprocessor_config.json" in patterns
    for name in FILES:
        (tmp_path / name).write_text(json.dumps({}))
    assert not t._snapshot_complete(str(tmp_path), patterns)
