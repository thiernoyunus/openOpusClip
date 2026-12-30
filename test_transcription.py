"""Checks for picking a speech engine and for the local Cohere engine's pure parts."""
import builtins
import sys
import transcription as tr


def test_engine_names_resolve(monkeypatch):
    monkeypatch.delenv("SONIOX_API_KEY", raising=False)
    assert tr.resolve_backend("faster") == "faster-whisper"
    assert tr.resolve_backend("mlx") == "mlx-whisper"
    assert tr.resolve_backend("cohere") == "cohere"
    assert tr.resolve_backend("cohere-nano") == "cohere-nano"
    # Without its key in this process Soniox falls back, so a global
    # WHISPER_BACKEND=soniox can't crash callers that have no key.
    assert tr.resolve_backend("soniox") != "soniox"
    monkeypatch.setenv("SONIOX_API_KEY", "test-key")
    assert tr.resolve_backend("soniox") == "soniox"


def test_cohere_words_become_sentence_segments():
    out = tr._cohere_words_to_transcript([
        {"word": "I", "start": 0.32, "end": 0.4},
        {"word": "speak.", "start": 0.4, "end": 0.72},
        {"word": "Hello", "start": 600.1, "end": 600.5},
        {"word": " ", "start": 600.5, "end": 600.6},
        {"word": "there", "start": 600.6, "end": 600.9},
    ], "cohere:cohere-transcribe-2.0:torch")
    words = [w for seg in out["segments"] for w in seg["words"]]
    assert [w["word"] for w in words] == ["I", "speak.", "Hello", "there"]
    assert (words[2]["start"], words[3]["end"]) == (600.1, 600.9)
    assert len(out["segments"]) == 2 and out["language"] is None


def test_crispasr_times_prefer_ms_offsets_over_centiseconds():
    assert tr._crispasr_json_words({"transcription": [{"words": [
        {"text": "And", "t0": 24, "t1": 52, "offsets": {"from": 240, "to": 520}},
        {"text": "so,", "t0": 60, "t1": 80},
        {"text": "x"},
    ]}]}) == [{"word": "And", "start": 0.24, "end": 0.52}, {"word": "so,", "start": 0.6, "end": 0.8}]


def test_cohere_windows_are_cut_in_a_pause():
    assert tr._cohere_cut_points(200.0, [], 300) == [0.0, 200.0]
    assert tr._cohere_cut_points(700.0, [(280.0, 281.0), (570.0, 572.0)], 300) == [0.0, 280.5, 571.0, 700.0]
    assert tr._cohere_cut_points(400.0, [], 300) == [0.0, 300.0, 400.0]


def test_offline_model_check_does_not_need_the_optional_file(tmp_path):
    for name in ("config.json", "model.bin", "tokenizer.json", "vocabulary.txt"):
        (tmp_path / name).write_text("x")
    assert tr._snapshot_complete(str(tmp_path), tr._FASTER_WHISPER_FILES)
    (tmp_path / "model.bin").unlink()
    assert not tr._snapshot_complete(str(tmp_path), tr._FASTER_WHISPER_FILES)


def test_whisper_does_not_load_torch_on_a_mac(monkeypatch):
    """Two copies of OpenMP in one process crash Whisper on Intel Macs."""
    monkeypatch.delenv("WHISPER_DEVICE", raising=False)
    monkeypatch.delenv("WHISPER_COMPUTE_TYPE", raising=False)
    monkeypatch.setattr(tr.platform, "system", lambda: "Darwin")
    monkeypatch.setitem(sys.modules, "torch", None)
    real, loaded = builtins.__import__, []
    monkeypatch.setattr(builtins, "__import__", lambda name, *a, **k: loaded.append(name) or real(name, *a, **k))
    assert tr._faster_whisper_device() == ("cpu", "int8")
    assert "torch" not in loaded
