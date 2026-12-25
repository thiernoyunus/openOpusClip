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


def test_prompts_send_arabic_verbatim_and_same_data(monkeypatch):
    sentences = main._build_sentence_transcript(TRANSCRIPT)
    words = [[w["word"], round(w["start"], 2), round(w["end"], 2)] for w in WORDS]
    cases = [
        (main.get_viral_clips, [TEXT, words]),
        (main.get_trailer_moments, [sentences]),
    ]
    for call, payloads in cases:
        prompt = _capture_prompt(monkeypatch, call)
        assert "\\u06" not in prompt
        sent = _json_values(prompt)
        for payload in payloads:
            # What the model reads parses to exactly what the old escaped form did.
            assert json.loads(json.dumps(payload)) in sent
        for word in TEXT.split():
            assert word in prompt
