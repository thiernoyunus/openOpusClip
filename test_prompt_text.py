"""AI prompts carry the transcript as readable text, not \\uXXXX escapes."""
import json
from types import SimpleNamespace

import pytest

import main

TEXT = "السلام عليكم ورحمة الله. كيف حالكم اليوم؟"
WORDS = [{"word": w, "start": i * 0.5, "end": i * 0.5 + 0.4} for i, w in enumerate(TEXT.split())]
TRANSCRIPT = {"text": TEXT, "segments": [{"words": WORDS}]}


class _Captured(Exception):
    pass


def _capture_prompt(monkeypatch, call):
    prompts = []

    def generate_content(model, contents, config=None):
        prompts.append(contents)
        raise _Captured("stop after the prompt")

    client = SimpleNamespace(models=SimpleNamespace(generate_content=generate_content))
    monkeypatch.setenv("LLM_PROVIDER", "gemini")
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    monkeypatch.setattr(main.llm, "make_client", lambda _ai: client)
    with pytest.raises(main.ClipAnalysisError):
        call(TRANSCRIPT, 60, max_retries=1)
    return prompts[0]


def _json_values(prompt):
    """Every JSON string/array that starts somewhere in the prompt."""
    decoder = json.JSONDecoder()
    values = []
    for i, ch in enumerate(prompt):
        if ch in '["':
            try:
                values.append(decoder.raw_decode(prompt, i)[0])
            except json.JSONDecodeError:
                pass
    return values


def test_trailer_prompt_sends_arabic_verbatim_and_same_data(monkeypatch):
    prompt = _capture_prompt(monkeypatch, main.get_trailer_moments)
    assert "\\u06" not in prompt
    # What the model reads parses to exactly what the old escaped form did.
    assert json.loads(json.dumps(main._build_sentence_transcript(TRANSCRIPT))) in _json_values(prompt)


def test_clip_prompt_sends_arabic_as_plain_timed_lines(monkeypatch):
    monkeypatch.delenv("OPENSHORTS_WORD_PROMPT", raising=False)
    prompt = _capture_prompt(monkeypatch, main.get_viral_clips)
    assert "\\u06" not in prompt
    assert "\n[0.00-1.90] السلام عليكم ورحمة الله.\n[2.00-3.40] كيف حالكم اليوم؟\n" in prompt
    assert "WORDS_JSON" not in prompt and "word-level" not in prompt


def test_old_clip_prompt_can_be_switched_back_on(monkeypatch):
    monkeypatch.setenv("OPENSHORTS_WORD_PROMPT", "1")
    prompt = _capture_prompt(monkeypatch, main.get_viral_clips)
    assert "\\u06" not in prompt
    sent = _json_values(prompt)
    assert TEXT in sent
    assert [[w["word"], round(w["start"], 2), round(w["end"], 2)] for w in WORDS] in sent
