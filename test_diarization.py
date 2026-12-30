"""Self-checks for speaker diarization plumbing (Soniox -> trailer prompt).

Run: .venv/bin/python -m pytest test_diarization.py
Covers: speaker labels surviving the token->word merge, and segments/sentences
never spanning two voices.
"""
from transcription import _soniox_tokens_to_transcript
from trailer_story import build_sentences


def tok(text, start_ms, end_ms, speaker=None):
    t = {"text": text, "start_ms": start_ms, "end_ms": end_ms,
         "confidence": 0.95, "language": "en"}
    if speaker is not None:
        t["speaker"] = speaker
    return t


def test_soniox_speaker_carried_and_segments_split():
    tokens = [
        tok("How", 0, 200, "1"), tok(" are", 250, 400, "1"),
        tok(" you", 450, 600, "1"),
        tok(" Great", 700, 950, "2"), tok(" thanks", 1000, 1300, "2"),
    ]
    out = _soniox_tokens_to_transcript(tokens)
    words = [w for seg in out["segments"] for w in seg["words"]]
    assert [w["speaker"] for w in words] == ["1", "1", "1", "2", "2"]
    # no terminal punctuation and no big pause — ONLY the speaker change splits
    assert len(out["segments"]) == 2
    assert out["segments"][0]["speaker"] == "1"
    assert out["segments"][1]["speaker"] == "2"


def test_soniox_no_speaker_means_no_field():
    out = _soniox_tokens_to_transcript([tok("Hello", 0, 300), tok(" world", 350, 600)])
    words = out["segments"][0]["words"]
    assert all("speaker" not in w for w in words)
    assert all("speaker" not in seg for seg in out["segments"])


def test_sentences_split_on_speaker_change_and_carry_sp():
    transcript = {"segments": [{
        "words": [
            {"word": "Why", "start": 0.0, "end": 0.3, "speaker": "1"},
            {"word": "Dubai", "start": 0.35, "end": 0.7, "speaker": "1"},
            {"word": "Because", "start": 0.9, "end": 1.2, "speaker": "2"},
            {"word": "taxes.", "start": 1.25, "end": 1.6, "speaker": "2"},
        ],
    }]}
    sentences = build_sentences(transcript["segments"][0]["words"])
    assert len(sentences) == 2
    assert sentences[0]["sp"] == "1" and sentences[0]["text"] == "Why Dubai"
    assert sentences[1]["sp"] == "2" and sentences[1]["text"] == "Because taxes."
