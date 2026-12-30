"""Cohere Transcribe uses the number format this computer is fast with, if there is memory for it."""
import sys
from types import SimpleNamespace

import pytest

import transcription as t

GB = 1024 ** 3


@pytest.mark.parametrize("faster, free, cuda, expected", [
    (True, 8 * GB, False, "float32"),
    (True, 2 * GB, False, "auto"),   # no room
    (False, 8 * GB, False, "auto"),  # a recent processor
    (True, 8 * GB, True, "auto"),    # an NVIDIA card
])
def test_number_format(monkeypatch, tmp_path, faster, free, cuda, expected):
    torch = pytest.importorskip("torch")
    model_file = tmp_path / "model.safetensors"
    with open(model_file, "wb") as f:
        f.truncate(900 * 1024 ** 2)
    asked = []

    class Model:
        def to(self, device):
            asked.append(device)
            return self

        def eval(self):
            pass

    def load(repo, dtype):
        asked.append("float32" if dtype is torch.float32 else dtype)
        return Model()

    monkeypatch.setitem(sys.modules, "transformers", SimpleNamespace(
        AutoModelForSpeechSeq2Seq=SimpleNamespace(from_pretrained=load),
        AutoProcessor=SimpleNamespace(from_pretrained=lambda repo: None)))
    monkeypatch.setitem(sys.modules, "transformers.utils",
                        SimpleNamespace(cached_file=lambda repo, name: str(model_file)))
    monkeypatch.setattr(torch.cuda, "is_available", lambda: cuda)
    monkeypatch.setattr(t, "_float32_is_faster", lambda: faster)
    monkeypatch.setattr(t, "_free_memory", lambda: free)
    t._load_cohere_torch.cache_clear()
    try:
        t._load_cohere_torch("some/repo")
    finally:
        t._load_cohere_torch.cache_clear()
    assert asked == [expected, "cuda" if cuda else "cpu"]


def test_free_memory_is_a_real_number():
    if sys.platform == "darwin":
        assert t._free_memory() == 0  # Macs don't take this route
    else:
        assert 50 * 1024 ** 2 < t._free_memory() < 4096 * GB


def test_a_downloaded_model_is_loaded_from_its_folder(monkeypatch):
    """Asking Hugging Face again takes a minute when it limits or blocks us."""
    loaded = []
    monkeypatch.setattr(t, "_is_intel_mac", lambda: False)
    monkeypatch.setattr(t, "_is_apple_silicon", lambda: False)
    monkeypatch.setattr(t, "_load_audio_16k", lambda path: [])
    monkeypatch.setattr(t, "_verified_folder", lambda engine: "/models/nano")
    monkeypatch.setattr(t, "_cohere_words_torch", lambda repo, audio, on_progress=None:
                        loaded.append(repo) or [{"word": "hi", "start": 0, "end": 1}])
    result = t._transcribe_cohere("v.mp4", "cohere-nano")
    assert loaded == ["/models/nano"]
    assert result["backend"] == "cohere:cohere-transcribe-2.0-nano:torch"


def test_a_containers_own_memory_limit_counts(monkeypatch, tmp_path):
    assert t._container_memory(tmp_path) == float("inf")
    (tmp_path / "memory.stat").write_text(f"anon 5\ninactive_file {GB}\n")
    (tmp_path / "memory.current").write_text(f"{2 * GB}\n")
    (tmp_path / "memory.max").write_text("max\n")
    assert t._container_memory(tmp_path) == float("inf")
    (tmp_path / "memory.max").write_text(f"{4 * GB}\n")
    assert t._container_memory(tmp_path) == 3 * GB
    if sys.platform == "linux":
        monkeypatch.setattr(t, "_container_memory", lambda: 5)
        assert t._free_memory() == 5


def test_older_containers_too(tmp_path):
    folder = tmp_path / "memory"
    folder.mkdir()
    (folder / "memory.stat").write_text(f"total_inactive_file {GB}\n")
    (folder / "memory.usage_in_bytes").write_text(f"{2 * GB}\n")
    (folder / "memory.limit_in_bytes").write_text(f"{4 * GB}\n")
    assert t._container_memory(tmp_path) == 3 * GB
